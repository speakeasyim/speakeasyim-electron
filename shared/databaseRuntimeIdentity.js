'use strict';

const path = require('path');

function resolveDatabaseRuntimeIdentity(env) {
    const type = String(env.DB_TYPE || 'postgres').trim().toLowerCase();
    if (type === 'sqlite') {
        const sqlitePath = String(env.SQLITE_PATH || '').trim();
        if (!sqlitePath) {
            throw new Error('SQLITE_PATH is required when DB_TYPE=sqlite');
        }
        return Object.freeze({ type, name: path.basename(sqlitePath) });
    }
    if (type !== 'postgres') {
        throw new Error(`Unsupported DB_TYPE: ${type}`);
    }
    let databaseUrl;
    try {
        databaseUrl = new URL(String(env.DATABASE_URL || ''));
    } catch {
        throw new Error('DATABASE_URL must be an absolute PostgreSQL URL');
    }
    if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
        throw new Error('DATABASE_URL must use the PostgreSQL protocol');
    }
    const name = decodeURIComponent(databaseUrl.pathname).replace(/^\//u, '');
    if (!name) {
        throw new Error('DATABASE_URL must include a database name');
    }
    return Object.freeze({ type, name });
}

module.exports = { resolveDatabaseRuntimeIdentity };
