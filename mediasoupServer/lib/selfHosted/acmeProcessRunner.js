import { EventEmitter } from 'node:events';

function requirePositiveInteger(value, fieldName) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${fieldName} must be a positive integer.`);
  }
  return value;
}

function attachProcessStreams(childProcess) {
  if (!childProcess.stdout) {
    childProcess.stdout = new EventEmitter();
  }
  if (!childProcess.stderr) {
    childProcess.stderr = new EventEmitter();
  }
  return childProcess;
}

function createCappedCapture(limitBytes) {
  const chunks = [];
  let capturedBytes = 0;

  return {
    append(chunk) {
      const remainingBytes = limitBytes - capturedBytes;
      if (remainingBytes <= 0) {
        return;
      }

      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
      const acceptedBytes = Math.min(remainingBytes, buffer.byteLength);
      chunks.push(acceptedBytes === buffer.byteLength ? buffer : buffer.subarray(0, acceptedBytes));
      capturedBytes += acceptedBytes;
    },
    toText() {
      return Buffer.concat(chunks).toString('utf8');
    }
  };
}

export function createAcmeProcessRunner(config = {}) {
  const commandTimeoutMs = requirePositiveInteger(config.commandTimeoutMs, 'commandTimeoutMs');
  const outputCaptureLimitBytes = requirePositiveInteger(
    config.outputCaptureLimitBytes,
    'outputCaptureLimitBytes'
  );
  const killGraceMs = requirePositiveInteger(config.killGraceMs, 'killGraceMs');
  const timeoutError = String(config.timeoutError);
  const cancelledError = String(config.cancelledError);
  const resolveExitError = config.resolveExitError;

  if (typeof resolveExitError !== 'function') {
    throw new TypeError('resolveExitError is required.');
  }

  return async function runAcmeProcess(commandSpec, options = {}) {
    if (!commandSpec || typeof commandSpec.command !== 'string') {
      throw new TypeError('commandSpec.command is required.');
    }

    const spawn = options.spawn;
    if (typeof spawn !== 'function') {
      throw new TypeError('spawn is required.');
    }

    const abortSignal = options.signal || null;
    if (abortSignal?.aborted) {
      return { ...commandSpec, stdout: '', stderr: '', durationMs: 0, ok: false, exitCode: null, signal: null, error: cancelledError };
    }
    const startedAt = Date.now();
    const spawnOptions = {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options.spawnOptions
    };

    return await new Promise((resolve) => {
      const stdout = createCappedCapture(outputCaptureLimitBytes);
      const stderr = createCappedCapture(outputCaptureLimitBytes);
      let terminationError = null;
      let deadlineTimer = null;
      let killTimer = null;
      let abortListener = null;
      let settled = false;

      const clearOwnedResources = () => {
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (abortListener && abortSignal) {
          abortSignal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
      };

      const settle = (fields) => {
        if (settled) {
          return;
        }
        settled = true;
        clearOwnedResources();
        resolve({
          ...commandSpec,
          stdout: stdout.toText(),
          stderr: stderr.toText(),
          durationMs: Date.now() - startedAt,
          ...fields
        });
      };

      try {
        const childProcess = attachProcessStreams(
          spawn(commandSpec.command, Array.isArray(commandSpec.args) ? commandSpec.args : [], spawnOptions)
        );

        const terminate = (errorMessage) => {
          if (terminationError !== null) {
            return;
          }
          terminationError = errorMessage;
          childProcess.kill('SIGTERM');
          killTimer = setTimeout(() => {
            childProcess.kill('SIGKILL');
          }, killGraceMs);
        };

        deadlineTimer = setTimeout(() => {
          terminate(timeoutError);
        }, commandTimeoutMs);

        if (abortSignal) {
          if (abortSignal.aborted) {
            terminate(cancelledError);
          } else {
            abortListener = () => terminate(cancelledError);
            abortSignal.addEventListener('abort', abortListener, { once: true });
          }
        }

        childProcess.stdout.on('data', (chunk) => {
          stdout.append(chunk);
        });

        childProcess.stderr.on('data', (chunk) => {
          stderr.append(chunk);
        });

        childProcess.on('error', (error) => {
          settle({
            ok: false,
            exitCode: null,
            signal: null,
            error: terminationError === null ? String(error?.message || error) : terminationError
          });
        });

        childProcess.on('close', (exitCode, signal) => {
          settle({
            ok: terminationError === null && exitCode === 0,
            exitCode,
            signal: signal || null,
            error: terminationError === null ? resolveExitError(exitCode) : terminationError
          });
        });
      } catch (error) {
        settle({
          ok: false,
          exitCode: null,
          signal: null,
          error: String(error?.message || error)
        });
      }
    });
  };
}
