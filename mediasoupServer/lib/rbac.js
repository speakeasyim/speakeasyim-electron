// lib/rbac.js
import Logger from './Logger.js';
import { db } from './kyselyDb.js';

const logger = new Logger();

// Global cache shared across all permission checkers
// Each entry stores { value, expiresAt } for TTL-based expiration
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const PERMISSION_CACHE_SWEEP_INTERVAL_MS = 30_000;
const globalCache = new Map(); // key: userId|roomId|perm → { value, expiresAt }
const userCacheIndex = new Map(); // userId -> Set<cacheKey>
let permissionCacheInvalidationEpoch = 0;
let permissionCacheSweepTimer = null;

function normalizeUserId(userId) {
  if (typeof userId !== 'string' || userId.length === 0 || userId.trim() !== userId) {
    throw new Error('RBAC userId must be a canonical non-empty string');
  }
  return userId;
}

function normalizeExcludedRoleScopeId(value) {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new Error('excludedRoleScopeId must be a canonical non-empty string or null');
  }
  return value;
}

function indexCacheKey(indexMap, indexKey, cacheKey) {
  if (indexKey == null) {
    return;
  }

  let keySet = indexMap.get(indexKey);
  if (!keySet) {
    keySet = new Set();
    indexMap.set(indexKey, keySet);
  }
  keySet.add(cacheKey);
}

function unindexCacheKey(indexMap, indexKey, cacheKey) {
  if (indexKey == null) {
    return;
  }

  const keySet = indexMap.get(indexKey);
  if (!keySet) {
    return;
  }

  keySet.delete(cacheKey);
  if (keySet.size === 0) {
    indexMap.delete(indexKey);
  }
}

function cacheDelete(key) {
  const entry = globalCache.get(key);
  if (!entry) {
    return;
  }

  globalCache.delete(key);
  unindexCacheKey(userCacheIndex, entry.userId, key);
  stopPermissionCacheSweeperIfIdle();
}

function stopPermissionCacheSweeperIfIdle() {
  if (globalCache.size === 0 && permissionCacheSweepTimer !== null) {
    clearInterval(permissionCacheSweepTimer);
    permissionCacheSweepTimer = null;
  }
}

function ensurePermissionCacheSweeper() {
  if (permissionCacheSweepTimer !== null) {
    return;
  }
  permissionCacheSweepTimer = setInterval(
    () => sweepExpiredPermissionCacheEntries(),
    PERMISSION_CACHE_SWEEP_INTERVAL_MS
  );
  permissionCacheSweepTimer.unref();
}

export function sweepExpiredPermissionCacheEntries(referenceMs = Date.now()) {
  let expiredEntryCount = 0;
  for (const [key, entry] of globalCache) {
    if (entry.expiresAt <= referenceMs) {
      cacheDelete(key);
      expiredEntryCount += 1;
    }
  }
  return { expiredEntryCount, remainingEntryCount: globalCache.size };
}

// TTL-aware cache helpers
function cacheGet(key) {
  const entry = globalCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cacheDelete(key);
    return undefined;
  }
  return entry.value;
}

function cacheSet(key, value, { userId, invalidationEpoch }) {
  if (invalidationEpoch !== permissionCacheInvalidationEpoch) {
    return;
  }
  if (globalCache.has(key)) {
    cacheDelete(key);
  }

  globalCache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS,
    userId
  });
  indexCacheKey(userCacheIndex, userId, key);
  ensurePermissionCacheSweeper();
}

// Simple per-request cache; allows injecting a custom database for testing
export function createPermissionChecker(options = {}) {
  const { cacheMode, queryDb = null } = options;
  if (cacheMode !== 'shared' && cacheMode !== 'isolated') {
    throw new Error('createPermissionChecker requires cacheMode shared or isolated');
  }
  if (cacheMode === 'shared' && queryDb !== null) {
    throw new Error('shared permission checker must own the default database');
  }
  if (cacheMode === 'isolated' && !queryDb) {
    throw new Error('isolated permission checker requires queryDb');
  }
  const getDb = () => cacheMode === 'shared' ? db() : queryDb;

  async function can(userId, permName, roomId = null, { excludedRoleScopeId = null } = {}) {
    const normalizedUserId = normalizeUserId(userId);
    const excludedScopeId = normalizeExcludedRoleScopeId(excludedRoleScopeId);
    if (cacheMode === 'shared' && excludedScopeId !== null) {
      throw new Error('shared permission checker cannot exclude a role scope');
    }
    const key = `${normalizedUserId}|${roomId || 'global'}|${permName}`;
    if (cacheMode === 'shared') {
      const cached = cacheGet(key);
      if (cached !== undefined) {
        return cached;
      }
    }
    const invalidationEpoch = permissionCacheInvalidationEpoch;
    
    let query = getDb()
      .selectFrom('user_role_scopes as urs')
      .innerJoin('role_permissions as rp', 'rp.role_id', 'urs.role_id')
      .innerJoin('permissions as p', 'p.id', 'rp.permission_id')
      .select('urs.user_id')
      .where('urs.user_id', '=', normalizedUserId)
      .where('p.name', '=', permName)
      .limit(1);
    
    if (roomId === null) {
      // Global permission check
      query = query.where('urs.room_id', 'is', null);
    } else {
      // Room-scoped permission check
      query = query.where((eb) =>
        eb.or([
          eb('urs.room_id', 'is', null),
          eb('urs.room_id', '=', roomId)
        ])
      );
    }
    if (excludedScopeId !== null) {
      query = query.where('urs.id', '!=', excludedScopeId);
    }
    
    const result = await query.executeTakeFirst();
    const allowed = result !== undefined;
    if (cacheMode === 'shared') {
      cacheSet(key, allowed, { userId: normalizedUserId, invalidationEpoch });
    }
    return allowed;
  }

  async function hasRole(userId, roleId, roomId = null, { excludedRoleScopeId = null } = {}) {
    const normalizedUserId = normalizeUserId(userId);
    const excludedScopeId = normalizeExcludedRoleScopeId(excludedRoleScopeId);
    if (cacheMode === 'shared' && excludedScopeId !== null) {
      throw new Error('shared permission checker cannot exclude a role scope');
    }
    const scopeKey = roomId === null ? 'global' : roomId;
    const key = `${normalizedUserId}|role|${roleId}|${scopeKey}`;
    if (cacheMode === 'shared') {
      const cached = cacheGet(key);
      if (cached !== undefined) {
        return cached;
      }
    }
    const invalidationEpoch = permissionCacheInvalidationEpoch;

    let query = getDb()
      .selectFrom('user_role_scopes')
      .select('user_id')
      .where('user_id', '=', normalizedUserId)
      .where('role_id', '=', roleId)
      .limit(1);

    if (roomId === null) {
      query = query.where('room_id', 'is', null);
    } else {
      query = query.where((eb) =>
        eb.or([
          eb('room_id', 'is', null),
          eb('room_id', '=', roomId)
        ])
      );
    }
    if (excludedScopeId !== null) {
      query = query.where('id', '!=', excludedScopeId);
    }

    const result = await query.executeTakeFirst();
    const allowed = result !== undefined;
    if (cacheMode === 'shared') {
      cacheSet(key, allowed, { userId: normalizedUserId, invalidationEpoch });
    }
    return allowed;
  }

  return { can, hasRole };
}

// Cache invalidation functions
export function clearPermissionCache() {
  permissionCacheInvalidationEpoch += 1;
  globalCache.clear();
  userCacheIndex.clear();
  stopPermissionCacheSweeperIfIdle();
  if (logger.debug.enabled) {
    logger.debug('Cleared entire permission cache');
  }
}

export function clearUserPermissionCache(userId) {
  const normalizedUserId = normalizeUserId(userId);
  permissionCacheInvalidationEpoch += 1;
  const userKeys = userCacheIndex.get(normalizedUserId);

  if (userKeys) {
    for (const key of Array.from(userKeys)) {
      cacheDelete(key);
    }
  }

  if (logger.debug.enabled) {
    logger.debug(`Cleared permission cache for user: ${normalizedUserId}`);
  }
}

export function clearRolePermissionCache() {
  clearPermissionCache();
  if (logger.debug.enabled) {
    logger.debug('Cleared permission cache after role or permission change');
  }
}

// Fastify plugin
export async function rbacPlugin(fastify) {
  const checker = createPermissionChecker({ cacheMode: 'shared' });

  fastify.decorate('can', checker.can);
  fastify.decorate('hasRole', checker.hasRole);

  fastify.decorate('requirePerm', (permissionName, roomScoped = false) => {
    return async function (request, reply) {
      const user = request.user;
      if (!user) {
        reply.code(401).send({ error: 'Unauthorized' });
        return;
      }
      const roomId = roomScoped ? request.params.roomId : null;
      const allowed = await checker.can(user.id, permissionName, roomId);
      if (!allowed) {
        reply.code(403).send({ error: 'Forbidden' });
      }
    };
  });
  
}
