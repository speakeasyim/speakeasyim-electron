import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import { db } from '../../kyselyDb.js';
import { sendError } from '../../socketMessageUtils.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { applyAvatarMetadata, avatarMetadataFromRow, joinUserAvatarColumns } from '../../userAvatarService.js';
import { normalizeUserAvatarAssetPath } from '../../authenticatedAssetPaths.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertOnlineUsersDTO } from './chatResponseValidation.js';

const logger = new Logger();
const MAX_LIMIT = 200;

function normalizeOptionalText(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed || null;
}

function requireUserName(userLike, context) {
  const name = normalizeOptionalText(userLike?.name);
  if (!name) {
    throw new Error(`${context} name is required for online user results`);
  }
  return name;
}

function resolvePreferredUserLabel(userLike, context) {
  const name = requireUserName(userLike, context);
  const displayName = normalizeOptionalText(userLike?.displayName);
  if (displayName) {
    return displayName;
  }
  return name;
}

export class GetOnlineUsersHandler extends BaseHandler {
  constructor() {
    super();
    this.requiredPermissions = [];
    this.auditLog = false;
    this.handlerName = 'GetOnlineUsersHandler';
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ;
  }

  async validateMessage(message) {
    await super.validateMessage(message, {});
    const data = assertExactSocketData(message, 'getOnlineUsers', ['onlineOnly', 'limit', 'offset']);
    if (typeof data.onlineOnly !== 'boolean') {
      throw new Error('getOnlineUsers onlineOnly must be boolean');
    }
    if (!Number.isFinite(Number(data.limit))) {
      throw new Error('getOnlineUsers limit must be numeric');
    }
    if (!Number.isFinite(Number(data.offset))) {
      throw new Error('getOnlineUsers offset must be numeric');
    }
  }

  async execute(socket, message, context) {
    const user = context.user;
    const { onlineOnly, limit, offset } = message.data;

    try {
      if (onlineOnly) {
        // Fast path: build user list from peerConnections only — zero DB queries
        const users = [];
        for (const [, peer] of peerConnections) {
          if (peer.user && String(peer.user.id) !== String(user.id)) {
            const name = requireUserName(peer.user, 'Peer user');
            users.push({
              id: peer.user.id,
              name,
              displayName: normalizeOptionalText(peer.user.displayName),
              avatarUrl: normalizeUserAvatarAssetPath(peer.user.avatarUrl ?? null),
              online: true
            });
          }
        }

        // Deduplicate by user ID (user may have multiple connections)
        const seen = new Set();
        const deduped = users.filter(u => {
          if (seen.has(String(u.id))) return false;
          seen.add(String(u.id));
          return true;
        });

        deduped.sort((a, b) => {
          const leftLabel = resolvePreferredUserLabel(a, 'Online user sort row');
          const rightLabel = resolvePreferredUserLabel(b, 'Online user sort row');
          return leftLabel.localeCompare(rightLabel);
        });

        await this.sendSuccess(socket, {
          event: 'onlineUsers',
          data: assertOnlineUsersDTO({ users: deduped, onlineOnly: true }),
          id: message.id
        });

        return { count: deduped.length };
      }

      // Full path: DB query with pagination
      const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), MAX_LIMIT);
      const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

      const rows = await joinUserAvatarColumns(
        db()
          .selectFrom('user as u')
          .leftJoin('user_profiles as up', 'up.user_id', 'u.id'),
        { userIdColumn: 'u.id' }
      )
        .select([
          'u.id as id',
          'u.name as name',
          'up.display_name as displayName',
          'up.status as status'
        ])
        .where(eb => eb.or([
          eb('up.status', '=', 'ACTIVE'),
          eb('up.status', 'is', null)
        ]))
        .orderBy('u.name', 'asc')
        .limit(safeLimit)
        .offset(safeOffset)
        .execute();

      // Build set of online user IDs from peerConnections
      const onlineUserIds = new Set();
      for (const [, peer] of peerConnections) {
        if (peer.user?.id) {
          onlineUserIds.add(peer.user.id);
        }
      }

      const users = rows
        .filter(row => String(row.id) !== String(user.id))
        .map(row => {
          const enriched = applyAvatarMetadata(row, avatarMetadataFromRow(row, row.id));
          const name = requireUserName(enriched, 'User directory row');
          return {
            id: enriched.id,
            name,
            displayName: normalizeOptionalText(enriched.displayName),
            avatarUrl: enriched.avatarUrl ?? null,
            online: onlineUserIds.has(row.id)
          };
        });

      await this.sendSuccess(socket, {
        event: 'onlineUsers',
        data: assertOnlineUsersDTO({ users, onlineOnly: false }),
        id: message.id
      });

      return { count: users.length };
    } catch (err) {
      logger.error('GetOnlineUsersHandler error:', err);
      await sendError(socket, { code: 'INTERNAL_ERROR', message: 'Failed to get users', id: message.id });
      throw err;
    }
  }
}

export default GetOnlineUsersHandler;
