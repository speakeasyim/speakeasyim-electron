'use strict';

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const DEPLOY_ENV_FILE = '.env.deploy.local';
const DEPLOY_ENV_FILE_ENV_KEY = 'SPEAKEASY_DEPLOY_ENV_FILE';

function loadDeployEnvFile(projectRoot = path.resolve(__dirname, '..', '..')) {
  const configuredPath = process.env[DEPLOY_ENV_FILE_ENV_KEY];
  const envPath = configuredPath
    ? path.resolve(projectRoot, configuredPath)
    : path.join(projectRoot, DEPLOY_ENV_FILE);
  if (!fs.existsSync(envPath)) {
    return {
      loaded: false,
      path: envPath
    };
  }

  const result = dotenv.config({
    path: envPath,
    override: false
  });

  if (result.error) {
    throw result.error;
  }

  return {
    loaded: true,
    path: envPath,
    parsed: result.parsed || {}
  };
}

module.exports = {
  DEPLOY_ENV_FILE,
  DEPLOY_ENV_FILE_ENV_KEY,
  loadDeployEnvFile
};
