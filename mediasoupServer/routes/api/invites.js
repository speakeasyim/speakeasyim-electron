import { httpIdValidation } from './shared/httpValidation.js';
import { parseUuidId, parseOpaqueId, nullableId } from '../../../shared/idFamilyContract.mjs';
// Invite code management routes: list/create/revoke (invite.manage gated)
// and authenticated redemption. Registered by the parent apiRoutes plugin
// with no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import inviteDb, { InviteRedemptionError } from '../../lib/inviteDb.js';
import { logEvent } from '../../lib/auditDb.js';
import { isoTimestamp } from '../../lib/serverDateTime.js';
import { assertExactHttpBody, assertExactHttpQuery, assertExactObjectFields } from './shared/httpValidation.js';

const INVITE_CREATE_BODY_FIELDS = Object.freeze(['usageLimit', 'expiresAt', 'restrictedEmail', 'code']);
const INVITE_REDEEM_BODY_FIELDS = Object.freeze(['code']);
const INVITE_DTO_FIELDS = Object.freeze([
    'id',
    'code',
    'status',
    'created_by_id',
    'expires_at',
    'usage_limit',
    'usage_count',
    'restricted_email',
    'created_at'
]);

function serializeInviteDTO(invite) {
    const row = assertExactObjectFields(invite, 'InviteDTO', INVITE_DTO_FIELDS);
    return {
        ...row,
        expires_at: row.expires_at === null ? null : isoTimestamp(row.expires_at, 'invite.expires_at'),
        created_at: isoTimestamp(row.created_at, 'invite.created_at')
    };
}

export function buildInvitesRoutes({
    requireAuthHandler = requireAuth,
    permissionChecker = createPermissionChecker({ cacheMode: 'shared' }),
    inviteDbHandler = inviteDb,
    logEventHandler = logEvent
} = {}) {
  return async function invitesRoutes(fastify) {
    // List invite codes
    fastify.get('/invites', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permissionChecker.can(req.user.id, 'invite.manage');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/invites', []);
            const invites = await inviteDbHandler.listInvites();
            reply.send({ invites: invites.map(serializeInviteDTO) });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to list invites');
            reply.code(500).send({ error: 'Failed to list invites' });
        }
    });

    // Create invite code
    fastify.post('/invites', {
        preValidation: httpIdValidation({ 'body.code': nullableId(parseOpaqueId) }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permissionChecker.can(req.user.id, 'invite.manage');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/invites', []);
            const {
                usageLimit,
                expiresAt,
                restrictedEmail,
                code
            } = assertExactHttpBody(request, '/invites', INVITE_CREATE_BODY_FIELDS);
            const inviteCode = code === undefined || code === null ? null : parseOpaqueId(code, 'invite.code');
            if (inviteCode !== null) {
                const existingInvite = await inviteDbHandler.getInviteByCode(inviteCode);
                if (existingInvite) {
                    reply.code(409).send({ error: 'Invite code already exists' });
                    return;
                }
            }
            const invite = await inviteDbHandler.createInvite({
                createdById: request.user.id,
                code: inviteCode,
                usageLimit,
                expiresAt,
                restrictedEmail
            });

            // Audit: Invite code creation
            await logEventHandler({
                actorId: request.user.id,
                action: 'INVITE_CREATE',
                targetType: 'invite_code',
                targetId: invite.id,
                data: {
                    usageLimit,
                    expiresAt,
                    restrictedEmail,
                    createdBy: request.user.id
                }
            });

            reply.code(201).send({ invite: serializeInviteDTO(invite) });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to create invite');
            reply.code(500).send({ error: 'Failed to create invite' });
        }
    });

    // Revoke invite code
    fastify.delete('/invites/:inviteId', {
        preValidation: httpIdValidation({ 'params.inviteId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permissionChecker.can(req.user.id, 'invite.manage');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { inviteId } = request.params;
        try {
            assertExactHttpQuery(request, '/invites/:inviteId', []);
            const revoked = await inviteDbHandler.revokeInvite(inviteId);
            if (!revoked) {
                reply.code(404).send({ error: 'Invite not found' });
                return;
            }

            // Audit: Invite code revocation
            await logEventHandler({
                actorId: request.user.id,
                action: 'INVITE_REVOKE',
                targetType: 'invite_code',
                targetId: inviteId,
                data: {
                    revokedBy: request.user.id
                }
            });

            reply.code(204).send();
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to revoke invite');
            reply.code(500).send({ error: 'Failed to revoke invite' });
        }
    });

    // Redeem invite code (authenticated user)
    fastify.post('/invites/redeem', {
        preValidation: httpIdValidation({ 'body.code': parseOpaqueId }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/invites/redeem', []);
            const { code } = assertExactHttpBody(request, '/invites/redeem', INVITE_REDEEM_BODY_FIELDS);
            if (typeof code !== 'string' || !code.trim()) {
                reply.code(400).send({ error: 'code is required' });
                return;
            }
            const redeemed = await inviteDbHandler.redeemInvite({
                code,
                userId: request.user.id,
                email: request.user.email
            });

            // Audit: Invite code redemption
            await logEventHandler({
                actorId: request.user.id,
                action: 'INVITE_REDEEM',
                targetType: 'invite_code',
                targetId: redeemed.id,
                data: {
                    redeemedBy: request.user.id,
                    userEmail: request.user.email
                }
            });

            reply.send({ success: true });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            // only a typed redemption refusal is a client error; anything
            // else is a genuine server fault and must not be masked as a 400.
            if (err instanceof InviteRedemptionError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to redeem invite');
            reply.code(500).send({ error: 'Failed to redeem invite' });
        }
    });
  };
}
