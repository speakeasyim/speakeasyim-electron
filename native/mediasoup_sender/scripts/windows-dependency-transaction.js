'use strict';

const fs = require('fs');
const path = require('path');

function validateOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Windows dependency transaction options are required');
  }
  for (const name of ['projectDir', 'depsDir', 'manifestPath']) {
    if (typeof options[name] !== 'string' || options[name].length === 0) {
      throw new TypeError(`${name} is required`);
    }
  }
  for (const name of ['populate', 'updateManifest']) {
    if (typeof options[name] !== 'function') {
      throw new TypeError(`${name} must be a function`);
    }
  }
}

function replaceWindowsDependencyBundle(options) {
  validateOptions(options);
  const fsOps = options.fsOps || fs;
  const residues = fsOps.readdirSync(options.projectDir)
    .filter((name) => name.startsWith('.deps-windows-transaction-'));
  if (residues.length > 0) {
    throw new Error(`Unresolved Windows dependency transaction: ${path.join(options.projectDir, residues[0])}`);
  }

  const manifestText = fsOps.readFileSync(options.manifestPath);
  const transactionDir = fsOps.mkdtempSync(path.join(options.projectDir, '.deps-windows-transaction-'));
  const stageDir = path.join(transactionDir, 'stage');
  const backupDir = path.join(transactionDir, 'backup');
  const rejectedDir = path.join(transactionDir, 'rejected');
  let originalMoved = false;
  let stagePromoted = false;

  try {
    fsOps.mkdirSync(stageDir);
    options.populate(stageDir);
    if (fsOps.existsSync(options.depsDir)) {
      fsOps.renameSync(options.depsDir, backupDir);
      originalMoved = true;
    }
    fsOps.renameSync(stageDir, options.depsDir);
    stagePromoted = true;
    options.updateManifest();
  } catch (error) {
    const rollbackErrors = [];
    try {
      if (stagePromoted) {
        fsOps.renameSync(options.depsDir, rejectedDir);
        stagePromoted = false;
      }
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      if (originalMoved) {
        fsOps.renameSync(backupDir, options.depsDir);
        originalMoved = false;
      }
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      fsOps.writeFileSync(options.manifestPath, manifestText);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (rollbackErrors.length > 0) {
      const aggregate = new AggregateError(
        [error, ...rollbackErrors],
        'Windows dependency update and rollback failed'
      );
      aggregate.recoveryDirectory = transactionDir;
      throw aggregate;
    }
    try {
      fsOps.rmSync(transactionDir, { recursive: true, force: false });
    } catch (cleanupError) {
      const aggregate = new AggregateError(
        [error, cleanupError],
        'Windows dependency update failed and transaction cleanup failed'
      );
      aggregate.recoveryDirectory = transactionDir;
      throw aggregate;
    }
    throw error;
  }

  try {
    fsOps.rmSync(transactionDir, { recursive: true, force: false });
  } catch (error) {
    error.recoveryDirectory = transactionDir;
    throw error;
  }
}

module.exports = {
  replaceWindowsDependencyBundle
};
