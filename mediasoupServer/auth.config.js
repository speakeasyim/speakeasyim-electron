// auth.config.js - Better Auth configuration for CLI usage
import { betterAuth } from 'better-auth';
import { bearer } from 'better-auth/plugins/bearer';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { Pool } from 'pg';
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
import { getPostgresConnectionOptions } from './lib/kyselyDb.js';
import { ensureEnvironmentLoaded } from './lib/envBootstrap.js';
import { requireSecureBetterAuthSecret } from './lib/deploymentSecrets.js';

ensureEnvironmentLoaded();

// Determine database configuration
function getDatabase() {
  const dbType = String(process.env.DB_TYPE || 'postgres').trim().toLowerCase();
  if (dbType !== 'postgres' && dbType !== 'sqlite') {
    throw new Error('DB_TYPE must be postgres or sqlite');
  }

  if (dbType === 'sqlite') {
    const sqlitePath = process.env.SQLITE_PATH || './data/database.sqlite';
    // Ensure directory exists
    const dir = path.dirname(sqlitePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
      // Lazy-load better-sqlite3 only when SQLite is needed
    const require = createRequire(import.meta.url);
    const BetterSqlite3 = require('better-sqlite3');
    return new BetterSqlite3(sqlitePath);
  }

  const databaseUrl = String(process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL not configured. Set DATABASE_URL for PostgreSQL, or set DB_TYPE=sqlite for SQLite.');
  }
  return new Pool(getPostgresConnectionOptions(databaseUrl));
}

let authInstance = null;

function getAuthInstance() {
  if (authInstance) {
    return authInstance;
  }
  const betterAuthSecret = requireSecureBetterAuthSecret(process.env);

  authInstance = betterAuth({
    secret: betterAuthSecret,
    database: getDatabase(),
    baseURL: process.env.BETTER_AUTH_URL,
    basePath: '/api/auth',
    plugins: [
      twoFactor(),
      bearer()
    ],
    session: {
      cookieOptions: {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        domain: process.env.NODE_ENV === 'production' ? process.env.DOMAIN?.replace('https://', '') : undefined,
        maxAge: 60 * 60 * 24 * 7 // 7 days
      }
    },
    emailAndPassword: {
      enabled: true
    }
  });

  return authInstance;
}

const authProxyHandler = {
  get(_target, prop) {
    const auth = getAuthInstance();
    const value = Reflect.get(auth, prop, auth);
    return typeof value === 'function' ? value.bind(auth) : value;
  },
  has(_target, prop) {
    return prop in getAuthInstance();
  },
  ownKeys() {
    return Reflect.ownKeys(getAuthInstance());
  },
  getOwnPropertyDescriptor(_target, prop) {
    const descriptor = Object.getOwnPropertyDescriptor(getAuthInstance(), prop);
    if (!descriptor) {
      return undefined;
    }
    return {
      ...descriptor,
      configurable: true
    };
  },
  getPrototypeOf() {
    return Object.getPrototypeOf(getAuthInstance());
  }
};

// Export auth configuration for CLI
export const auth = new Proxy({}, authProxyHandler);

export default auth;
