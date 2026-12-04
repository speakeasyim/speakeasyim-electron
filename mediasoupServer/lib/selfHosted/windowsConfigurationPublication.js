import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const backoff = new Int32Array(new SharedArrayBuffer(4));
function renameWithRetry(from, to) {
  for (let delay = 25; ; delay *= 2) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (delay > 400 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(backoff, 0, 0, delay);
    }
  }
}

function flushReplacement(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) flushReplacement(path.join(target, name));
  } else if (stat.isFile()) {
    const file = fs.openSync(target, 'r+');
    try { fs.fsyncSync(file); } finally { fs.closeSync(file); }
  }
}

export const windowsConfigurationJournal = root => path.join(root, '.bootstrap-publication.sqlite');

function openJournal(root) {
  const db = new DatabaseSync(windowsConfigurationJournal(root), { timeout: 5000 });
  try {
    db.exec(`PRAGMA locking_mode = EXCLUSIVE;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS publication (id INTEGER PRIMARY KEY CHECK(id = 1), phase TEXT NOT NULL, upgrade INTEGER NOT NULL, files TEXT NOT NULL);
      COMMIT`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function needsOriginals(record) {
  return record.phase === 'publishing' || (record.upgrade && record.phase === 'published');
}

function finish(db, disposition) {
  const record = db.prepare('SELECT phase, upgrade, files FROM publication').get();
  if (!record || (disposition === 'startup' && record.upgrade && record.phase === 'published')) return false;
  if (disposition === 'cleanup' && needsOriginals(record)) return false;
  if (disposition === 'recover-bootstrap' && record.upgrade) {
    throw new Error('An interrupted upgrade owns the saved configuration. Run the installer again to finish recovery.');
  }
  const entries = JSON.parse(record.files);
  if (disposition !== 'commit' && needsOriginals(record)) {
    for (const { target, staging, existed, directory } of entries) {
      const original = path.join(staging, 'original');
      if (!existed) {
        fs.rmSync(target, { recursive: directory, force: true });
      } else if (fs.existsSync(original)) {
        if (directory) {
          fs.rmSync(target, { recursive: true, force: true });
        } else {
          const current = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
          if (current && current.ino === fs.statSync(original, { bigint: true }).ino) continue;
        }
        renameWithRetry(original, target);
      }
    }
  }
  db.exec("UPDATE publication SET phase = 'cleanup'");
  for (const entry of entries) fs.rmSync(entry.staging, { recursive: true, force: true });
  db.exec('DELETE FROM publication');
  return true;
}

export function windowsConfigurationNeedsRestore(root) {
  if (!fs.existsSync(windowsConfigurationJournal(root))) return false;
  const db = new DatabaseSync(windowsConfigurationJournal(root), { readOnly: true, timeout: 5000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'publication'").get()) return false;
    const record = db.prepare('SELECT phase, upgrade FROM publication').get();
    return Boolean(record && needsOriginals(record));
  } finally { db.close(); }
}

export function finishWindowsConfigurationPublication(root, disposition) {
  if (!fs.existsSync(windowsConfigurationJournal(root))) return false;
  const db = openJournal(root);
  try { return finish(db, disposition); } finally { db.close(); }
}

export async function publishWindowsConfiguration(root, prepare, retainOriginals) {
  const db = openJournal(root);
  try {
    db.prepare("INSERT INTO publication VALUES (1, 'preparing', ?, '[]')").run(Number(retainOriginals));
    const entries = [];
    const stage = (target, directory = false) => {
      if (entries.some(entry => entry.target === target)) throw new Error('Duplicate configuration destination: ' + target);
      const staging = path.join(path.dirname(target), '.bootstrap-' + randomUUID());
      entries.push({ target, staging, directory, existed: fs.existsSync(target) });
      db.prepare('UPDATE publication SET files = ?').run(JSON.stringify(entries));
      fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
      return path.join(staging, 'replacement');
    };
    try {
      const result = await prepare(stage);
      for (const { target, staging, existed, directory } of entries) {
        flushReplacement(path.join(staging, 'replacement'));
        if (existed && !directory) fs.linkSync(target, path.join(staging, 'original'));
      }
      db.exec("UPDATE publication SET phase = 'publishing'");
      for (const { target, staging, directory, existed } of entries) {
        const replacement = path.join(staging, 'replacement');
        if (existed && directory) renameWithRetry(target, path.join(staging, 'original'));
        if (fs.existsSync(replacement)) renameWithRetry(replacement, target);
        else fs.rmSync(target, { force: true });
      }
      db.exec("UPDATE publication SET phase = 'published'");
      if (!retainOriginals) finish(db, 'commit');
      return result;
    } catch (error) {
      try {
        finish(db, 'restore');
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `Configuration publication failed (${error.message}). Recovery is pending (${restoreError.message}).`);
      }
      throw error;
    }
  } finally { db.close(); }
}
