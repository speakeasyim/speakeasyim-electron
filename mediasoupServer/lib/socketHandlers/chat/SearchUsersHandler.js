import { matchesUserSearch, orderByUserSearchLabel } from '../../userSearchQuery.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { db } from '../../kyselyDb.js';
import { sendError } from '../../socketMessageUtils.js';
import { applyAvatarMetadata, avatarMetadataFromRow, joinUserAvatarColumns } from '../../userAvatarService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertSearchResultsDTO } from '../../../../shared/chatDtoContract.mjs';

const logger = new Logger();

function normalizeOptionalText(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed || null;
}

function requireUserName(userLike) {
  const name = normalizeOptionalText(userLike?.name);
  if (!name) {
    throw new Error('User search row name is required');
  }
  return name;
}

export class SearchUsersHandler extends BaseHandler {
  constructor() {
    super();
    this.requiredPermissions = []; // any authenticated user
    this.auditLog = false; // avoid noisy audit on keystrokes
    this.handlerName = 'SearchUsersHandler';
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ;
  }

  async validateMessage(message) {
    await super.validateMessage(message, {});
    const data = assertExactSocketData(message, 'searchUsers', ['query', 'limit'], {
      requiredFields: ['query']
    });
    if (!data || typeof data.query !== 'string') {
      throw new Error('Query is required');
    }
    if (data.limit !== undefined && !Number.isFinite(Number(data.limit))) {
      throw new Error('searchUsers limit must be numeric');
    }
  }

  async execute(socket, message, context) {
    const user = context.user;
    const { query, limit = 10 } = message.data;

    const searchTerm = String(query ?? '').trim().replace(/[%_]/g, '').trim();
    if (searchTerm.length < 2) {
      await this.sendSuccess(socket, {
        event: 'searchResults',
        data: assertSearchResultsDTO({ users: [] }),
        id: message.id
      });
      return { count: 0 };
    }

    try {
      const filtered = joinUserAvatarColumns(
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
        .where((eb) => matchesUserSearch(eb, ['up.display_name', 'u.name', 'u.email'], searchTerm))
        .where('u.id', '!=', user.id)
        .where(eb => eb.or([
          eb('up.status', '=', 'ACTIVE'),
          eb('up.status', 'is', null)
        ]));
      const rows = await orderByUserSearchLabel(filtered, { displayName: 'up.display_name', name: 'u.name', id: 'u.id' })
        .limit(Math.max(1, Math.min(50, Number(limit) || 10)))
        .execute();

      const users = rows.map((row) => {
        const enriched = applyAvatarMetadata(row, avatarMetadataFromRow(row, row.id));
        const name = requireUserName(enriched);
        return {
          id: enriched.id,
          name,
          displayName: normalizeOptionalText(enriched.displayName),
          status: enriched.status,
          avatarUrl: enriched.avatarUrl ?? null,
          avatarVersion: enriched.avatarVersion ?? null,
          avatarHash: enriched.avatarHash ?? null,
          avatarMimeType: enriched.avatarMimeType ?? null,
          avatarFileSize: enriched.avatarFileSize ?? null,
          avatarUpdatedAt: enriched.avatarUpdatedAt ?? null
        };
      });
      await this.sendSuccess(socket, {
        event: 'searchResults',
        data: assertSearchResultsDTO({ users }),
        id: message.id
      });
      return { count: users.length };
    } catch (err) {
      logger.error('SearchUsersHandler error:', err);
      await sendError(socket, { code: 'INTERNAL_ERROR', message: 'Search failed', id: message.id });
      throw err;
    }
  }
}

export default SearchUsersHandler;
