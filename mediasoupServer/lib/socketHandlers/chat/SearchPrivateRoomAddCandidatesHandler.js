import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { applyAvatarMetadata, avatarMetadataFromRow } from '../../userAvatarService.js';
import { searchPrivateRoomAddCandidates } from '../../privateRoomMembershipReadService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertPrivateRoomAddCandidatesDTO } from '../../../../shared/chatDtoContract.mjs';

const logger = new Logger();

function normalizeRequiredText(value, label) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must be a non-empty string`);
    }
    return value;
}

function normalizeOptionalText(value) {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    return trimmed || null;
}

function normalizeLimit(value) {
    const limit = Number(value ?? 10);
    if (!Number.isFinite(limit)) {
        throw new Error('searchPrivateRoomAddCandidates limit must be numeric');
    }
    return Math.max(1, Math.min(50, limit));
}

function requireUserName(userLike) {
    const name = normalizeOptionalText(userLike?.name);
    if (!name) {
        throw new Error('Private room add candidate row name is required');
    }
    return name;
}

function mapCandidateRow(row) {
    const enriched = applyAvatarMetadata(row, avatarMetadataFromRow(row, row.id));
    return {
        id: enriched.id,
        name: requireUserName(enriched),
        displayName: normalizeOptionalText(enriched.displayName),
        status: enriched.status,
        avatarUrl: enriched.avatarUrl ?? null,
        avatarVersion: enriched.avatarVersion ?? null,
        avatarHash: enriched.avatarHash ?? null,
        avatarMimeType: enriched.avatarMimeType ?? null,
        avatarFileSize: enriched.avatarFileSize ?? null,
        avatarUpdatedAt: enriched.avatarUpdatedAt ?? null
    };
}

export class SearchPrivateRoomAddCandidatesHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'SearchPrivateRoomAddCandidatesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ;
    }

    getMetadata() {
        return {
            event: 'searchPrivateRoomAddCandidates',
            category: 'chat',
            description: 'Search owner-authorized private-room add candidates using canonical roomId',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        const data = assertExactSocketData(
            message,
            'searchPrivateRoomAddCandidates',
            ['roomId', 'query', 'limit'],
            { requiredFields: ['roomId', 'query'] }
        );
        normalizeRequiredText(data.roomId, 'searchPrivateRoomAddCandidates data.roomId');
        if (typeof data.query !== 'string') {
            throw new Error('searchPrivateRoomAddCandidates data.query must be a string');
        }
        if (data.limit !== undefined) {
            normalizeLimit(data.limit);
        }
    }

    async execute(socket, message, context) {
        const actorUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'searchPrivateRoomAddCandidates data.roomId');
        const searchTerm = String(message.data.query ?? '').trim().replace(/[%_]/g, '').trim();
        const limit = normalizeLimit(message.data.limit);

        await requireRoomAccess({
            userId: actorUserId,
            roomId,
            action: 'manage_private_members',
            surface: 'searchPrivateRoomAddCandidates'
        });

        if (searchTerm.length < 2) {
            await sendSocketMessage(socket, {
                event: 'privateRoomAddCandidates',
                data: assertPrivateRoomAddCandidatesDTO({ roomId, candidates: [] }),
                id: message.id
            });
            return { roomId, count: 0 };
        }

        try {
            const rows = await searchPrivateRoomAddCandidates({
                actorUserId,
                roomId,
                query: searchTerm,
                limit
            });
            const data = assertPrivateRoomAddCandidatesDTO({
                roomId,
                candidates: rows.map(mapCandidateRow)
            });
            await sendSocketMessage(socket, {
                event: 'privateRoomAddCandidates',
                data,
                id: message.id
            });
            return { roomId, count: data.candidates.length };
        } catch (cause) {
            logger.error('SearchPrivateRoomAddCandidatesHandler error:', cause);
            const error = new Error('Private room add candidate search failed', { cause });
            error.code = 'INTERNAL_ERROR';
            throw error;
        }
    }
}

export default SearchPrivateRoomAddCandidatesHandler;
