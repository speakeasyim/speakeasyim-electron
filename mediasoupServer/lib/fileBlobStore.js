import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../shared/roomUploadChunkContract.mjs';
import { randomUUID } from 'node:crypto';
import { db, isPostgres } from './kyselyDb.js';
import { normalizeDate } from './serverDateTime.js';
import { ROOM_UPLOAD_CHUNK_BYTES } from '../../shared/roomDtoContract.mjs';
import { mapStorageFailure } from './uploads/uploadStorageAdmission.js';

const liveStagingBlobIds = new Set();

export function releaseStagingBlob(blobId) {
  liveStagingBlobIds.delete(blobId);
}

function invalid(message) {
  return Object.assign(new Error(message), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
}

export async function createStagingBlob({ byteSize, chunkCount }) {
  if (!Number.isSafeInteger(byteSize) || byteSize <= 0 || chunkCount !== Math.ceil(byteSize / ROOM_UPLOAD_CHUNK_BYTES)) throw invalid('Invalid upload blob shape');
  const blobId = randomUUID();
  try {
    await db().insertInto('file_blobs').values({ blob_id: blobId, byte_size: byteSize, chunk_count: chunkCount }).execute();
    liveStagingBlobIds.add(blobId);
    return blobId;
  } catch (error) {
    throw mapStorageFailure(error);
  }
}

export async function appendChunk({ blobId, chunkIndex, bytes }) {
  try {
    await db().transaction().execute(async trx => {
      const blob = await trx.selectFrom('file_blobs').selectAll().where('blob_id', '=', blobId).$if(isPostgres(), query => query.forUpdate()).executeTakeFirstOrThrow();
      if (blob.e2ee_attachment_id !== null || blob.chat_file_id !== null) throw invalid('Upload blob is already linked');
      const tail = await trx.selectFrom('file_blob_chunks').select(eb => eb.fn.max('chunk_index').as('last')).where('blob_id', '=', blobId).executeTakeFirstOrThrow();
      const expectedIndex = tail.last === null ? 0 : Number(tail.last) + 1;
      const expectedLength = chunkIndex === Number(blob.chunk_count) - 1 ? Number(blob.byte_size) - chunkIndex * ROOM_UPLOAD_CHUNK_BYTES : ROOM_UPLOAD_CHUNK_BYTES;
      if (!Buffer.isBuffer(bytes) || chunkIndex !== expectedIndex || chunkIndex >= Number(blob.chunk_count) || bytes.length !== expectedLength) throw invalid('Upload chunk index or size does not match');
      await trx.insertInto('file_blob_chunks').values({ blob_id: blobId, chunk_index: chunkIndex, bytes }).execute();
    });
  } catch (error) {
    throw mapStorageFailure(error);
  }
}

export async function linkBlobInTransaction(trx, { blobId, e2eeAttachmentId = null, chatFileId = null }) {
  try {
    if ((e2eeAttachmentId === null) === (chatFileId === null)) throw invalid('Upload blob requires one owner');
    const blob = await trx.selectFrom('file_blobs').selectAll().where('blob_id', '=', blobId).$if(isPostgres(), query => query.forUpdate()).executeTakeFirstOrThrow();
    const chunks = await trx.selectFrom('file_blob_chunks').select(eb => [eb.fn.countAll().as('count'), eb.fn.sum(eb.fn(isPostgres() ? 'octet_length' : 'length', ['bytes'])).as('size')]).where('blob_id', '=', blobId).executeTakeFirstOrThrow();
    if (Number(chunks.count) !== Number(blob.chunk_count) || Number(chunks.size) !== Number(blob.byte_size)) throw invalid('Upload blob is incomplete');
    const linked = await trx.updateTable('file_blobs').set({ e2ee_attachment_id: e2eeAttachmentId, chat_file_id: chatFileId }).where('blob_id', '=', blobId).where('e2ee_attachment_id', 'is', null).where('chat_file_id', 'is', null).returning('blob_id').executeTakeFirst();
    if (!linked) throw invalid('Upload blob is already linked');
  } catch (error) {
    throw mapStorageFailure(error);
  }
}

export async function deleteBlob(blobId, queryDb = db()) {
  try {
    await queryDb.deleteFrom('file_blobs').where('blob_id', '=', blobId).execute();
    releaseStagingBlob(blobId);
  } catch (error) {
    throw mapStorageFailure(error);
  }
}

export async function* readBlobChunks(blobId, queryDb = db()) {
  const blob = await queryDb.selectFrom('file_blobs').select(['byte_size', 'chunk_count']).where('blob_id', '=', blobId).executeTakeFirstOrThrow();
  let size = 0;
  for (let index = 0; index < Number(blob.chunk_count); index++) {
    const chunk = await queryDb.selectFrom('file_blob_chunks').select('bytes').where('blob_id', '=', blobId).where('chunk_index', '=', index).executeTakeFirst();
    if (!chunk) throw Object.assign(new Error('File blob chunk is missing'), { code: 'FILE_BLOB_CHUNK_MISSING' });
    const bytes = Buffer.from(chunk.bytes);
    const expected = Math.min(ROOM_UPLOAD_CHUNK_BYTES, Number(blob.byte_size) - size);
    if (bytes.length !== expected) throw Object.assign(new Error('File blob chunk length does not match'), { code: 'FILE_BLOB_CHUNK_MISSING' });
    size += bytes.length;
    yield bytes;
  }
  if (size !== Number(blob.byte_size)) throw Object.assign(new Error('File blob byte count does not match'), { code: 'FILE_BLOB_CHUNK_MISSING' });
}

export async function sweepUnlinkedBlobs({ olderThanMs = 360000, liveBlobIds = liveStagingBlobIds, now = Date.now() }) {
  const blobs = await db().selectFrom('file_blobs').select(['blob_id', 'created_at']).where('e2ee_attachment_id', 'is', null).where('chat_file_id', 'is', null).execute();
  for (const blob of blobs) {
    if (!liveBlobIds.has(blob.blob_id) && now - normalizeDate(blob.created_at, 'file_blobs.created_at').getTime() > olderThanMs) await deleteBlob(blob.blob_id);
  }
}
