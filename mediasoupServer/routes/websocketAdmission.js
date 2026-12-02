import { PASSWORD_CHANGE_REFUSAL } from '../../shared/websocketAdmissionContract.mjs';
import { resolveAccountAccess } from '../lib/accountAccess.js';
import { db } from '../lib/kyselyDb.js';
import { shapeAuthenticatedUser } from '../lib/userAvatarService.js';
import { consumeWebSocketAdmissionTicket, issueWebSocketAdmissionTicket, parseWebSocketAdmissionProtocol } from '../lib/websocketAdmissionTickets.js';

async function resolveAdmissionRefusal(userId) {
    const access = await resolveAccountAccess(userId);
    if (access.mode === 'password_change_required') return PASSWORD_CHANGE_REFUSAL;
    if (access.mode === 'denied') return { error: 'Account is not eligible for WebSocket admission' };
    return null;
}

export async function registerWebSocketAdmissionRoutes(fastify, {
    authFlowRateLimitPreHandler, websocketAdmissionRateLimitPreHandler, websocketHandshakeRateLimitPreHandler, handleWsConnection
}) {
    fastify.post('/api/ws-admission-ticket', {
        preHandler: [authFlowRateLimitPreHandler, async (request, reply) => {
            if (!request.user?.id || !request.session?.id) {
                return reply.code(401).send({ error: 'Not authenticated' });
            }
        }, websocketAdmissionRateLimitPreHandler]
    }, async (request, reply) => {
        if (request.body !== undefined && (typeof request.body !== 'object' || request.body === null || Object.keys(request.body).length !== 0)) {
            return reply.code(400).send({ error: 'WebSocket admission request body must be empty' });
        }
        const refusal = await resolveAdmissionRefusal(request.user.id);
        if (refusal) return reply.code(403).send(refusal);
        return reply.send(await issueWebSocketAdmissionTicket({
            sessionId: request.session.id,
            userId: request.user.id
        }));
    });

    fastify.get('/ws', {
        websocket: true,
        preHandler: [websocketHandshakeRateLimitPreHandler, async (request, reply) => {
            const ticket = parseWebSocketAdmissionProtocol(request.headers['sec-websocket-protocol']);
            const admission = await consumeWebSocketAdmissionTicket(ticket);
            const refusal = await resolveAdmissionRefusal(admission.userId);
            if (refusal) return reply.code(403).send(refusal);
            const userRow = await db().selectFrom('user').selectAll().where('id', '=', admission.userId).executeTakeFirstOrThrow();
            request.wsAdmissionContext = Object.freeze({
                sessionId: admission.sessionId,
                user: shapeAuthenticatedUser(userRow)
            });
        }]
    }, handleWsConnection);
}
