import { db } from '../kyselyDb.js';

export async function insertMessageReferences(trx, messageId, references) {
  if (!references.length) return;
  await trx.insertInto('link_preview_references').values(references.map(({ position, url, cacheKey }) => ({
    message_id: messageId, position, url, cache_key: cacheKey
  }))).execute();
}

export async function deleteMessageReferences(trx, messageId) {
  await trx.deleteFrom('link_preview_references').where('message_id', '=', messageId).execute();
}

export async function loadMessageReferences(messageIds) {
  if (!messageIds.length) return [];
  return db().selectFrom('link_preview_references as r')
    .innerJoin('chat_messages as m', 'm.id', 'r.message_id')
    .leftJoin('link_previews as p', 'p.url', 'r.cache_key')
    .select(['r.message_id', 'r.position', 'r.url as posted_url', 'r.cache_key', 'r.created_at as requested_at'])
    .selectAll('p').where('r.message_id', 'in', messageIds)
    .where('m.deleted_at', 'is', null).orderBy('r.position').execute();
}

export async function requestRefresh(cacheKeys, now) {
  if (!cacheKeys.length) return;
  await db().updateTable('link_previews').set({ refresh_requested_at: now })
    .where('url', 'in', cacheKeys).where('refresh_requested_at', 'is', null).execute();
}

export async function selectDueCacheKeys({ now, limit }) {
  const rows = await db().selectFrom('link_preview_references as r')
    .innerJoin('chat_messages as m', 'm.id', 'r.message_id')
    .leftJoin('link_previews as p', 'p.url', 'r.cache_key')
    .select('r.cache_key').distinct().where('m.deleted_at', 'is', null)
    .where(eb => eb.or([
      eb('p.url', 'is', null),
      eb.and([eb('p.refresh_requested_at', 'is not', null), eb('p.expires_at', '<=', now)])
    ])).orderBy('r.cache_key').limit(limit).execute();
  return rows.map(row => row.cache_key);
}

export async function listLivePublishTargets(cacheKey) {
  return db().selectFrom('link_preview_references as r')
    .innerJoin('chat_messages as m', 'm.id', 'r.message_id')
    .select(['r.message_id', 'r.position', 'r.url', 'r.created_at', 'm.room_id'])
    .where('r.cache_key', '=', cacheKey).where('m.deleted_at', 'is', null).execute();
}

export async function pruneUnreferencedPreviews({ limit }) {
  const rows = await db().selectFrom('link_previews as p').select('p.url')
    .where(eb => eb.not(eb.exists(eb.selectFrom('link_preview_references as r')
      .select('r.message_id').whereRef('r.cache_key', '=', 'p.url'))))
    .limit(limit).execute();
  if (rows.length) {
    await db().deleteFrom('link_previews').where('url', 'in', rows.map(row => row.url))
      .where(eb => eb.not(eb.exists(eb.selectFrom('link_preview_references as r')
        .select('r.message_id').whereRef('r.cache_key', '=', 'link_previews.url')))).execute();
  }
  return { deletedRows: rows.length, hasMore: rows.length === limit };
}
