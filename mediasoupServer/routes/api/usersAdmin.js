import { requireExpectedImpactDigest } from '../../lib/roomAccessMutationService.js';
import { httpIdValidation } from './shared/httpValidation.js';
import { arrayOfIds, parseBetterAuthId, parseUuidId } from '../../../shared/idFamilyContract.mjs';
// Users-admin routes: manual-approval user CRUD (get/update/list/status
// moderation), admin user deletion (single, bulk, socket sweeps), and the
// audit log viewer. Registered by the parent apiRoutes plugin with no prefix
// (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { hasElevatedAdminAccess } from '../../lib/middleware/adminAuth.js';
import { logEvent } from '../../lib/auditDb.js';
import auditDb from '../../lib/auditDb.js';
import usersDb from '../../lib/usersDb.js';
import userProfilesDb from '../../lib/userProfilesDb.js';
import { closeZombiePeerSockets } from '../../lib/usersPurgeDb.js';
import { closeSocketsWithRevokedSessions } from '../../lib/socketSessionRevalidation.js';
import { sendRoomMlsAccessMutationBlocked } from './shared/roomAccess.js';
import { normalizePositiveInteger, normalizeOffsetInteger } from './shared/pagination.js';
import { assertExactHttpBody, assertExactHttpQuery } from './shared/httpValidation.js';
import {
    createMissingUserProfile,
    issuePasswordResetLink,
    updateUserAccountAndProfile
} from '../../lib/userAdminService.js';
import {
    getAccountDeletionJob,
    overrideAccountDeletionRoom
} from '../../lib/accountDeletionService.js';

const USER_UPDATE_BODY_FIELDS = Object.freeze(['email', 'name', 'displayName', 'emailVerified']);
const USER_STATUS_BODY_FIELDS = Object.freeze(['status', 'expectedImpactDigest']);
const USER_PROFILE_CREATE_BODY_FIELDS = Object.freeze(['displayName', 'status']);
const USER_LIST_QUERY_FIELDS = Object.freeze(['status', 'search', 'limit', 'page', 'offset']);
const USER_LIST_STATUSES = new Set([
    'ACTIVE',
    'PENDING_EMAIL_VERIFICATION',
    'PENDING_MANUAL_APPROVAL',
    'PENDING_DELETION',
    'SUSPENDED',
    'NO_PROFILE'
]);

export function buildUsersAdminRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function usersAdminRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    const requireUserAdminAccess = async (req, rep) => {
        const [canApproveUsers, canViewAdminPanel] = await Promise.all([
            permChecker.can(req.user.id, 'user.approve'),
            hasElevatedAdminAccess(req.user.id, req.user)
        ]);
        if (!canApproveUsers && !canViewAdminPanel) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    // Deleting accounts is gated on its own permission, distinct from the
    // broader user-admin access above.
    const requireUserDeleteAccess = async (req, rep) => {
        const allowed = await permChecker.can(req.user.id, 'user.delete');
        if (!allowed) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    const requireDeletionOverrideAccess = async (req, rep) => {
        const [canDeleteUser, canDeleteRoom] = await Promise.all([
            permChecker.can(req.user.id, 'user.delete'),
            permChecker.can(req.user.id, 'room.delete')
        ]);
        if (!canDeleteUser || !canDeleteRoom) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    const requireUserUpdateAccess = async (req, rep) => {
        const allowed = await permChecker.can(req.user.id, 'user.update');
        if (!allowed) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    const requireUserApproveAccess = async (req, rep) => {
        const allowed = await permChecker.can(req.user.id, 'user.approve');
        if (!allowed) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    const sendUserDeleteGuardError = (reply, err) => {
        if (err?.code === 'GLOBAL_ADMIN_ACCOUNT_FORBIDDEN') {
            reply.code(403).send({ code: err.code, error: err.message });
            return true;
        }
        if (err?.code === 'USER_DELETE_SELF_FORBIDDEN') {
            reply.code(400).send({ error: err.message });
            return true;
        }
        if (err?.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED') {
            reply.code(409).send({ code: err.code, error: err.message });
            return true;
        }
        return false;
    };

    // ---------------- Manual Approval Workflow ----------------

    // Get a single user with all details
    fastify.get('/users/:userId', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserAdminAccess]
    }, async (request, reply) => {
        const { userId } = request.params;
        
        try {
            assertExactHttpQuery(request, 'Get user', []);
            const user = await usersDb.getUserById(userId);
            if (!user) {
                reply.code(404).send({ error: 'User not found' });
                return;
            }
            reply.send({ user });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to get user');
            reply.code(500).send({ error: 'Failed to get user' });
        }
    });

    fastify.post('/users/:userId/password-reset-link', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserUpdateAccess]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Issue password reset link', []);
            assertExactHttpBody(request, 'Issue password reset link', []);
            reply.header('Cache-Control', 'no-store');
            reply.send(await issuePasswordResetLink({ actorUserId: request.user.id, userId: request.params.userId }));
        } catch (err) {
            if (err?.code === 'GLOBAL_ADMIN_ACCOUNT_FORBIDDEN') return reply.code(403).send({ code: err.code, error: err.message });
            if (err?.code === 'USER_ADMIN_NOT_FOUND') return reply.code(404).send({ code: err.code, error: err.message });
            if (err?.code === 'USER_ADMIN_PROFILE_MISSING' || err?.code === 'ACCOUNT_DELETION_PENDING') return reply.code(409).send({ code: err.code, error: err.message });
            if (err instanceof TypeError) return reply.code(400).send({ error: err.message });
            request.log.error({ err }, 'Failed to issue password reset link');
            return reply.code(500).send({ error: 'Failed to issue password reset link' });
        }
    });

    // Update user details
    fastify.put('/users/:userId', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserUpdateAccess]
    }, async (request, reply) => {
        const { userId } = request.params;
        try {
            assertExactHttpQuery(request, 'Update user', []);
            const body = assertExactHttpBody(request, 'Update user', USER_UPDATE_BODY_FIELDS, { requiredFields: [] });
            const updatedUser = await updateUserAccountAndProfile({
                actorUserId: request.user.id,
                userId,
                ...body
            });
            reply.send({ user: updatedUser });
        } catch (err) {
            if (err?.code === 'GLOBAL_ADMIN_ACCOUNT_FORBIDDEN') return reply.code(403).send({ code: err.code, error: err.message });
            if (err?.code === 'USER_UPDATE_EMPTY') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'USER_ADMIN_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'USER_ADMIN_PROFILE_MISSING') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'ACCOUNT_DELETION_PENDING') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            if (err?.code === 'USER_DISPLAY_NAME_TAKEN') {
                reply.code(409).send({
                    code: 'USER_DISPLAY_NAME_TAKEN',
                    error: err.message
                });
                return;
            }
            if (err?.code === 'USER_DISPLAY_NAME_INVALID') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to update user');
            reply.code(500).send({ error: 'Failed to update user' });
        }
    });

    // List all users with optional status filter
    fastify.get('/users', {
        preHandler: [requireAuthHandler, requireUserAdminAccess]
    }, async (request, reply) => {
        try {
            const query = assertExactHttpQuery(request, 'List users', USER_LIST_QUERY_FIELDS);
            const { status, search } = query;
            if (status && !USER_LIST_STATUSES.has(String(status))) {
                throw new TypeError('status is invalid');
            }
            const limit = normalizePositiveInteger(query.limit, 50, 200);
            const page = normalizePositiveInteger(query.page, 1, 100000);
            const explicitOffset = query.offset === undefined
                ? null
                : normalizeOffsetInteger(query.offset);
            const offset = explicitOffset === null ? (page - 1) * limit : explicitOffset;
            const result = await usersDb.getUsersPage({
                status: status ? String(status) : null,
                search: search ? String(search) : null,
                limit,
                offset
            });

            reply.send({
                users: result.users,
                pagination: {
                    total: result.total,
                    limit: result.limit,
                    offset: result.offset,
                    page: Math.floor(result.offset / result.limit) + 1,
                    pageCount: Math.max(Math.ceil(result.total / result.limit), 1)
                },
                statusCounts: result.statusCounts
            });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to list users');
            reply.code(500).send({ error: 'Failed to list users' });
        }
    });

    fastify.post('/users/:userId/approval', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserApproveAccess]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Approve user', []);
            assertExactHttpBody(request, 'Approve user', []);
            const result = await userProfilesDb.transitionUserStatus({
                userId: request.params.userId,
                requiredStatus: 'PENDING_MANUAL_APPROVAL',
                newStatus: 'ACTIVE',
                actorUserId: request.user.id,
                expectedImpactDigest: null,
                auditAction: 'USER_APPROVE'
            });
            if (result.disposition === 'not_found') {
                reply.code(404).send({ error: 'User not found' });
                return;
            }
            reply.send({ profile: result.profile });
        } catch (err) {
            if (err?.code === 'USER_STATUS_TRANSITION_CONFLICT' || err?.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'GLOBAL_ADMIN_ACCOUNT_FORBIDDEN' || err?.code === 'USER_APPROVE_PERMISSION_REQUIRED') {
                reply.code(403).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err }, 'Failed to approve user');
            reply.code(500).send({ error: 'Failed to approve user' });
        }
    });

    fastify.patch('/users/:userId/status', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserUpdateAccess]
    }, async (request, reply) => {
        const { userId } = request.params;
        try {
            assertExactHttpQuery(request, 'Update user status', []);
            const { status, expectedImpactDigest } = assertExactHttpBody(request, 'Update user status', USER_STATUS_BODY_FIELDS);
            if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
                throw new TypeError('status must be ACTIVE or SUSPENDED');
            }
            const result = await userProfilesDb.transitionUserStatus({
                userId,
                requiredStatus: status === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED',
                newStatus: status,
                actorUserId: request.user.id,
                expectedImpactDigest: requireExpectedImpactDigest(expectedImpactDigest),
                auditAction: status === 'SUSPENDED' ? 'USER_SUSPEND' : 'USER_RESTORE'
            });
            if (result.disposition === 'not_found') {
                reply.code(404).send({ error: 'User not found' });
                return;
            }
            reply.send({ profile: result.profile });
        } catch (err) {
            if (err?.code === 'GLOBAL_ADMIN_ACCOUNT_FORBIDDEN') return reply.code(403).send({ code: err.code, error: err.message });
            if (err?.code === 'USER_STATUS_TRANSITION_CONFLICT' || err?.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to update user status');
            reply.code(500).send({ error: 'Failed to update status' });
        }
    });

    fastify.post('/users/:userId/profile', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserUpdateAccess]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Create user profile', []);
            const body = assertExactHttpBody(request, 'Create user profile', USER_PROFILE_CREATE_BODY_FIELDS);
            const user = await createMissingUserProfile({
                actorUserId: request.user.id,
                userId: request.params.userId,
                displayName: body.displayName,
                status: body.status
            });
            reply.code(201).send({ user });
        } catch (err) {
            if (err?.code === 'USER_ADMIN_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'USER_ADMIN_PROFILE_EXISTS' || err?.code === 'USER_DISPLAY_NAME_TAKEN') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'GLOBAL_ADMIN_ACCOUNT_FORBIDDEN' || err?.code === 'USER_APPROVE_PERMISSION_REQUIRED') {
                reply.code(403).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError || err?.code === 'USER_DISPLAY_NAME_INVALID') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err }, 'Failed to create user profile');
            reply.code(500).send({ error: 'Failed to create user profile' });
        }
    });

    // Delete a user (admin action)
    fastify.delete('/users/:userId', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, requireUserDeleteAccess]
    }, async (request, reply) => {
        const { userId } = request.params;
        try {
            assertExactHttpQuery(request, 'Delete user', []);
            const deletionJob = await usersDb.deleteUser({ userId, actorUserId: request.user.id });

            // Audit: User deletion
            await logEvent({
                actorId: request.user.id,
                action: 'USER_DELETE_REQUESTED',
                targetType: 'user',
                targetId: userId,
                data: {
                    requestedBy: request.user.id,
                    deletionJobId: deletionJob.jobId
                }
            });

            reply.code(202).send({ deletionJob });
        } catch (err) {
            if (sendUserDeleteGuardError(reply, err)) {
                return;
            }
            if (err?.code === 'USER_DELETE_TARGET_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err }, 'Failed to delete user');
            reply.code(500).send({ error: 'Failed to delete user' });
        }
    });

    fastify.get('/user-deletions/:jobId', {
        preValidation: httpIdValidation({ 'params.jobId': parseUuidId }),
        preHandler: [requireAuthHandler, requireUserDeleteAccess]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Get account deletion job', []);
            const deletionJob = await getAccountDeletionJob(request.params.jobId);
            reply.send({ deletionJob });
        } catch (err) {
            if (err?.code === 'ACCOUNT_DELETION_JOB_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err }, 'Failed to get account deletion job');
            reply.code(500).send({ error: 'Failed to get account deletion job' });
        }
    });

    fastify.post('/user-deletions/:jobId/room-delete-overrides', {
        preValidation: httpIdValidation({ 'params.jobId': parseUuidId, 'body.roomId': parseUuidId, 'body.confirmationRoomId': parseUuidId }),
        preHandler: [requireAuthHandler, requireDeletionOverrideAccess]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Override account deletion room', []);
            const body = assertExactHttpBody(
                request,
                'Override account deletion room',
                ['roomId', 'confirmationRoomId']
            );
            const result = await overrideAccountDeletionRoom({
                jobId: request.params.jobId,
                roomId: body.roomId,
                confirmationRoomId: body.confirmationRoomId,
                actorUserId: request.user.id
            });
            reply.send({ override: result });
        } catch (err) {
            if (err instanceof TypeError || err?.code === 'ACCOUNT_DELETION_OVERRIDE_CONFIRMATION_MISMATCH') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            if (err?.code === 'ACCOUNT_DELETION_OVERRIDE_TASK_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err }, 'Failed to override account deletion room');
            reply.code(500).send({ error: 'Failed to override account deletion room' });
        }
    });

       fastify.post('/users/zombie-peer-sweep', {
        preHandler: [requireAuthHandler, requireUserDeleteAccess]
    }, async (request, reply) => {
        try {
            const result = await closeZombiePeerSockets();
            reply.send(result);
        } catch (err) {
            request.log.error({ err }, 'Zombie peer sweep failed');
            reply.code(500).send({ error: 'Zombie peer sweep failed' });
        }
    });

    fastify.post('/users/socket-session-revalidation-sweep', {
        preHandler: [requireAuthHandler, requireUserDeleteAccess]
    }, async (request, reply) => {
        try {
            const result = await closeSocketsWithRevokedSessions();
            reply.send(result);
        } catch (err) {
            request.log.error({ err }, 'Socket session revalidation sweep failed');
            reply.code(500).send({ error: 'Socket session revalidation sweep failed' });
        }
    });

    // Bulk delete users (admin action). Body: { userIds: string[] }.
    const BULK_USER_DELETE_MAX_IDS = 200;
    fastify.delete('/users', {
        preValidation: httpIdValidation({ 'body.userIds': arrayOfIds(parseBetterAuthId) }),
        preHandler: [requireAuthHandler, requireUserDeleteAccess]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Bulk delete users', []);
            const { userIds: rawIds } = assertExactHttpBody(request, 'Bulk delete users', ['userIds']);
            if (!Array.isArray(rawIds) || rawIds.length === 0) {
                reply.code(400).send({ error: 'userIds must be a non-empty array' });
                return;
            }
            if (rawIds.length > BULK_USER_DELETE_MAX_IDS) {
                reply.code(400).send({ error: `userIds is capped at ${BULK_USER_DELETE_MAX_IDS} per request` });
                return;
            }
            const userIds = [...new Set(rawIds.map(String))];

            const { deletionJobs } = await usersDb.deleteUsers({ userIds, actorUserId: request.user.id });

            for (let index = 0; index < userIds.length; index += 1) {
                await logEvent({
                    actorId: request.user.id,
                    action: 'USER_DELETE_REQUESTED',
                    targetType: 'user',
                    targetId: userIds[index],
                    data: {
                        requestedBy: request.user.id,
                        deletionJobId: deletionJobs[index].jobId,
                        bulk: true
                    }
                });
            }

            reply.code(202).send({ deletionJobs });
        } catch (err) {
            if (sendUserDeleteGuardError(reply, err)) {
                return;
            }
            if (err?.code === 'USER_DELETE_TARGET_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            request.log.error({ err }, 'Failed to bulk delete users');
            reply.code(500).send({ error: 'Failed to bulk delete users' });
        }
    });

    // ---------------- Audit Log Viewer ----------------

    fastify.get('/audit', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const limit = normalizePositiveInteger(request.query.limit, 50, 200);
        const offset = Math.max(0, parseInt(request.query.offset, 10) || 0);
        
        try {
            const result = await auditDb.getAuditLogsWithUsers(request.user.id, limit, offset);
            reply.send(result);
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch audit logs');
            reply.code(500).send({ error: 'Failed to fetch audit logs' });
        }
    });
  };
}
