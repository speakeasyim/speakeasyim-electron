'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { verifyManifestGroup, verifyManifestGroupSync } = require('../../../scripts/native/verify-native-dependency-manifest');

const productionProjectRoot = path.resolve(__dirname, '..');
const productionBundleRoot = path.join(productionProjectRoot, 'deps-linux');

function defaultProcessLiveness(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function createLinuxDependencyBundleOwner(options) {
  const fsOps = options.fsOps || fs;
  const projectRoot = path.resolve(options.projectRoot);
  const bundleRoot = path.resolve(options.bundleRoot || path.join(projectRoot, 'deps-linux'));
  const lockPath = path.join(projectRoot, '.deps-linux.lock');
  const transactionPrefix = '.deps-linux-transaction-';
  const verifyBundle = options.verifyBundle || ((root) => verifyManifestGroup({ groupName: 'mediasoupSenderLinux', bundleRoot: root }));
  const verifyBundleSync = options.verifyBundleSync || ((root) => verifyManifestGroupSync({ groupName: 'mediasoupSenderLinux', bundleRoot: root }));
  const isProcessAlive = options.isProcessAlive || defaultProcessLiveness;

  function transactionResidues() {
    const residues = fsOps.readdirSync(projectRoot).filter((name) => name.startsWith(transactionPrefix)).sort();
    for (const name of residues) {
      const residuePath = path.join(projectRoot, name);
      const stat = fsOps.lstatSync(residuePath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Linux dependency transaction residue is not a direct directory: ${name}`);
      }
    }
    return residues;
  }

  function requireDirectDirectory(candidatePath, label) {
    const relative = path.relative(projectRoot, candidatePath);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`${label} escapes the Linux dependency project root`);
    }
    const stat = fsOps.lstatSync(candidatePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`${label} must be a real directory`);
    }
  }

  function readLockInspection() {
    const lockStat = fsOps.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!lockStat) return null;
    if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
      throw new Error('Linux dependency lock must be a direct regular file');
    }
    const raw = fsOps.readFileSync(lockPath);
    try {
      const lock = JSON.parse(raw.toString('utf8'));
      if (!lock || typeof lock !== 'object' || Array.isArray(lock)
        || typeof lock.lockId !== 'string' || !lock.lockId
        || !Number.isInteger(lock.pid) || lock.pid <= 0
        || typeof lock.operation !== 'string' || !lock.operation
        || typeof lock.startedAt !== 'string' || !lock.startedAt) {
        throw new Error('invalid lock metadata shape');
      }
      return Object.freeze({ ...lock, corrupt: false });
    } catch (error) {
      return Object.freeze({
        lockId: `corrupt-${crypto.createHash('sha256').update(raw).digest('hex')}`,
        corrupt: true,
        byteLength: raw.length,
        parseError: error.message
      });
    }
  }

  function acquireLinuxBundleLock(operation) {
    const descriptor = fsOps.openSync(lockPath, 'wx');
    let residueError = null;
    try {
      const residues = transactionResidues();
      if (residues.length > 0) {
        residueError = new Error(`Unresolved Linux dependency transaction residue: ${residues.join(', ')}`);
      }
    } catch (error) {
      residueError = error;
    }
    if (residueError) {
      const cleanupErrors = [];
      try { fsOps.closeSync(descriptor); } catch (error) { cleanupErrors.push(error); }
      try { fsOps.unlinkSync(lockPath); } catch (error) { cleanupErrors.push(error); }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([residueError, ...cleanupErrors], 'Linux dependency residue check and lock cleanup failed');
      }
      throw residueError;
    }
    const metadata = Object.freeze({
      lockId: crypto.randomUUID(),
      pid: process.pid,
      operation,
      startedAt: new Date().toISOString()
    });
    try {
      fsOps.writeFileSync(descriptor, JSON.stringify(metadata));
    } catch (writeError) {
      const cleanupErrors = [];
      try { fsOps.closeSync(descriptor); } catch (error) { cleanupErrors.push(error); }
      try { fsOps.unlinkSync(lockPath); } catch (error) { cleanupErrors.push(error); }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([writeError, ...cleanupErrors], 'Linux dependency lock creation and cleanup failed');
      }
      throw writeError;
    }
    return {
      metadata,
      release() {
        const errors = [];
        try { fsOps.closeSync(descriptor); } catch (error) { errors.push(error); }
        try { fsOps.unlinkSync(lockPath); } catch (error) { errors.push(error); }
        if (errors.length > 0) {
          throw new AggregateError(errors, 'Linux dependency lock cleanup failed');
        }
      }
    };
  }

  async function withLinuxBundleLock(operation, work) {
    let lock;
    try {
      lock = acquireLinuxBundleLock(operation);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`Linux dependency bundle is locked: ${lockPath}`);
      throw error;
    }
    let workError = null;
    try {
      return await work(lock.metadata);
    } catch (error) {
      workError = error;
      throw error;
    } finally {
      try {
        lock.release();
      } catch (releaseError) {
        if (workError) {
          throw new AggregateError([workError, releaseError], 'Linux dependency operation and lock cleanup both failed');
        }
        throw releaseError;
      }
    }
  }

  function withLinuxBundleLockSync(operation, work) {
    let lock;
    try {
      lock = acquireLinuxBundleLock(operation);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`Linux dependency bundle is locked: ${lockPath}`);
      throw error;
    }
    let workError = null;
    try {
      return work(lock.metadata);
    } catch (error) {
      workError = error;
      throw error;
    } finally {
      try {
        lock.release();
      } catch (releaseError) {
        if (workError) {
          throw new AggregateError([workError, releaseError], 'Linux dependency operation and lock cleanup both failed');
        }
        throw releaseError;
      }
    }
  }

  async function replaceLinuxBundle(operation, populate) {
    return withLinuxBundleLock(operation, async () => {
      const transactionDir = fsOps.mkdtempSync(path.join(projectRoot, transactionPrefix));
      const stageDir = path.join(transactionDir, 'stage');
      const backupDir = path.join(transactionDir, 'backup');
      fsOps.mkdirSync(stageDir);
      let primaryError = null;
      let preserveTransaction = false;
      try {
        await populate(stageDir);
        const verification = await verifyBundle(stageDir);
        const hadLiveBundle = fsOps.existsSync(bundleRoot);
        if (hadLiveBundle) fsOps.renameSync(bundleRoot, backupDir);
        try {
          fsOps.renameSync(stageDir, bundleRoot);
        } catch (promotionError) {
          if (hadLiveBundle) {
            try {
              fsOps.renameSync(backupDir, bundleRoot);
            } catch (rollbackError) {
              preserveTransaction = true;
              const aggregate = new AggregateError([promotionError, rollbackError], 'Linux dependency promotion and rollback failed');
              aggregate.recoveryDirectory = transactionDir;
              aggregate.backupDirectory = backupDir;
              throw aggregate;
            }
          }
          throw promotionError;
        }
        return verification;
      } catch (error) {
        primaryError = error;
        throw error;
      } finally {
        if (!preserveTransaction) {
          try {
            fsOps.rmSync(transactionDir, { recursive: true, force: true });
          } catch (cleanupError) {
            if (primaryError) {
              throw new AggregateError([primaryError, cleanupError], 'Linux dependency operation and transaction cleanup both failed');
            }
            const error = new Error(`Verified Linux dependency generation is live; cleanup residue: ${transactionDir}`, { cause: cleanupError });
            error.recoveryDirectory = transactionDir;
            throw error;
          }
        }
      }
    });
  }

  function inspectLinuxBundleRecovery() {
    const lock = readLockInspection();
    return Object.freeze({
      lock,
      lockOwnerAlive: lock && !lock.corrupt ? isProcessAlive(Number(lock.pid)) : null,
      transactions: transactionResidues()
    });
  }

  function recoverLinuxBundle({ expectedLockId = null, expectedTransaction = null, confirmOwnerStopped = false }) {
    if (confirmOwnerStopped !== true) {
      throw new Error('Linux dependency recovery requires explicit owner-stopped confirmation');
    }
    const inspection = inspectLinuxBundleRecovery();
    if (inspection.lockOwnerAlive) throw new Error('Linux dependency recovery refuses a live lock owner');
    if (inspection.lock && inspection.lock.lockId !== expectedLockId) {
      throw new Error('Linux dependency recovery lock ID does not match');
    }
    if (inspection.transactions.length > 1) {
      throw new Error(`Linux dependency recovery is ambiguous: ${inspection.transactions.join(', ')}`);
    }
    if (inspection.transactions.length === 0) {
      if (!inspection.lock) throw new Error('Linux dependency recovery found no lock or transaction residue');
      fsOps.unlinkSync(lockPath);
      return Object.freeze({ action: 'removed-stale-lock', bundleRoot });
    }
    const transactionName = inspection.transactions[0];
    if (transactionName !== expectedTransaction) {
      throw new Error('Linux dependency recovery transaction name does not match');
    }
    const transactionDir = path.join(projectRoot, transactionName);
    requireDirectDirectory(transactionDir, 'Linux dependency transaction directory');
    const stageDir = path.join(transactionDir, 'stage');
    const backupDir = path.join(transactionDir, 'backup');
    const candidates = [['live', bundleRoot], ['backup', backupDir], ['stage', stageDir]];
    const failures = [];
    const verified = [];
    for (const [name, candidatePath] of candidates) {
      if (!fsOps.existsSync(candidatePath)) continue;
      try {
        requireDirectDirectory(candidatePath, `Linux dependency ${name} generation`);
        verified.push({ name, candidatePath, verification: verifyBundleSync(candidatePath) });
      } catch (error) {
        failures.push(error);
      }
    }
    const [authority] = verified;
    if (!authority) {
      throw new AggregateError(failures, 'Linux dependency recovery found no verified generation');
    }
    if (authority.name !== 'live') {
      if (fsOps.existsSync(bundleRoot)) {
        requireDirectDirectory(bundleRoot, 'Linux dependency live generation');
        const rejectedLive = path.join(transactionDir, 'rejected-live');
        if (fsOps.existsSync(rejectedLive)) {
          throw new Error('Linux dependency recovery rejected-live destination already exists');
        }
        fsOps.renameSync(bundleRoot, rejectedLive);
      }
      requireDirectDirectory(authority.candidatePath, `Linux dependency ${authority.name} generation`);
      fsOps.renameSync(authority.candidatePath, bundleRoot);
      verifyBundleSync(bundleRoot);
    }
    requireDirectDirectory(transactionDir, 'Linux dependency transaction directory');
    fsOps.rmSync(transactionDir, { recursive: true, force: true });
    if (inspection.lock) fsOps.unlinkSync(lockPath);
    return Object.freeze({
      action: authority.name === 'live' ? 'kept-verified-live-generation' : `restored-verified-${authority.name}-generation`,
      bundleRoot,
      verification: authority.verification
    });
  }

  return Object.freeze({
    bundleRoot,
    inspectLinuxBundleRecovery,
    recoverLinuxBundle,
    replaceLinuxBundle,
    verifyLinuxBundle: (root = bundleRoot) => verifyBundle(root),
    verifyLinuxBundleSync: (root = bundleRoot) => verifyBundleSync(root),
    withLinuxBundleLock,
    withLinuxBundleLockSync
  });
}

const productionOwner = createLinuxDependencyBundleOwner({
  projectRoot: productionProjectRoot,
  bundleRoot: productionBundleRoot
});

module.exports = {
  createLinuxDependencyBundleOwner,
  ...productionOwner
};
