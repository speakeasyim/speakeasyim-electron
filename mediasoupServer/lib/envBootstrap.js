import dotenv from 'dotenv';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

export const SERVER_ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '.env');

export const ENV_FILE_RELOAD_POLICY = Object.freeze({
  source: 'dotenv',
  loadTiming: 'startup',
  envFileReloadSupported: false,
  restartRequiredForEnvFileChanges: true,
  summary: '.env is loaded once during server bootstrap; editing the file later does not update process.env in the running server.'
});

let bootstrapState = null;

function cloneBootstrapState(state) {
  if (!state) {
    return {
      loaded: false,
      parsedKeys: [],
      error: null,
      reloadPolicy: { ...ENV_FILE_RELOAD_POLICY }
    };
  }

  return {
    loaded: state.loaded === true,
    parsedKeys: Array.isArray(state.parsedKeys) ? [...state.parsedKeys] : [],
    error: state.error || null,
    reloadPolicy: { ...state.reloadPolicy }
  };
}

export function ensureEnvironmentLoaded(options = {}) {
  if (bootstrapState) {
    return cloneBootstrapState(bootstrapState);
  }

  const result = dotenv.config({
    path: SERVER_ENV_FILE,
    ...options
  });
  bootstrapState = {
    loaded: true,
    parsedKeys: Object.keys(result?.parsed || {}),
    error: result?.error?.message || null,
    reloadPolicy: ENV_FILE_RELOAD_POLICY
  };

  return cloneBootstrapState(bootstrapState);
}

export function getEnvironmentBootstrapState() {
  return cloneBootstrapState(bootstrapState);
}

