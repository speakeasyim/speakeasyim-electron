import { requireAuth } from '../lib/authMiddleware.js';
import { RATE_LIMIT_POLICY_IDS } from '../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../lib/rateLimitService.js';
import { db } from '../lib/kyselyDb.js';
import linkPreviewService from '../lib/linkPreviewService.js';
import { parseSequenceIdText } from '../../shared/idFamilyContract.mjs';
import { assertExactHttpQuery, httpIdValidation } from './api/shared/httpValidation.js';
import { requireApiRoomAccess } from './api/shared/roomAccess.js';

export function buildLinkPreviewAssetRoutes({
  requireAuthHandler = requireAuth,
  requireRoomAccessHandler = requireApiRoomAccess
} = {}) {
  return async function linkPreviewAssetRoutes(fastify) {
    const assetReadRateLimitPreHandler = createHttpRateLimitPreHandler(RATE_LIMIT_POLICY_IDS.HTTP_ASSET_READ);
    fastify.get('/link-previews/assets/:kind', {
      preValidation: httpIdValidation({ 'query.messageId': parseSequenceIdText }),
      preHandler: [requireAuthHandler, assetReadRateLimitPreHandler]
    }, async (request, reply) => {
      let query;
      try {
        query = assertExactHttpQuery(request, 'Link preview asset', ['messageId', 'position', 'hash']);
        if (!/^[0-9]+$/.test(query.position) || !Number.isSafeInteger(Number(query.position)) || !/^[0-9a-f]{64}$/.test(query.hash) ||
            !['image', 'favicon', 'thumbnail'].includes(request.params.kind)) throw new TypeError('Invalid link preview asset capability');
      } catch (error) {
        return reply.code(400).send({ error: error.message });
      }
      const reference = await db().selectFrom('link_preview_references as r')
        .innerJoin('chat_messages as m', 'm.id', 'r.message_id')
        .select(['r.cache_key', 'm.room_id']).where('r.message_id', '=', query.messageId)
        .where('r.position', '=', Number(query.position)).where('m.deleted_at', 'is', null)
        .where('m.forum_thread_id', 'is not', null).executeTakeFirst();
      const notFound = () => reply.code(404).send({ code: 'LINK_PREVIEW_ASSET_NOT_FOUND' });
      if (!reference) return notFound();
      if (!await requireRoomAccessHandler(reply, { userId: request.user.id, roomId: reference.room_id, action: 'read', surface: 'forum' })) return;
      const asset = await linkPreviewService.assets.getStoredAssetForReference({ cacheKey: reference.cache_key,
        kind: request.params.kind, contentHash: query.hash });
      if (!asset) return notFound();
      return reply.header('Content-Type', 'image/webp')
        .header('Cache-Control', 'private, max-age=86400, immutable')
        .header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'")
        .send(asset.bodyBuffer);
    });
  };
}

export default buildLinkPreviewAssetRoutes();
