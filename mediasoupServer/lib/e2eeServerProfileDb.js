import { db, isPostgres, isSqlite } from './kyselyDb.js';

export const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
export const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
export const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';

function assertServerProfilePersistenceReady() {
  if (!isPostgres() && !isSqlite()) {
    throw new Error('E2EE device persistence requires DB_TYPE=postgres or DB_TYPE=sqlite.');
  }
}

async function readServerProfileId(queryDb) {
  const row = await queryDb
    .selectFrom('e2ee_server_profiles')
    .select(['server_profile_id'])
    .where('singleton_id', '=', true)
    .executeTakeFirst();

  if (!row?.server_profile_id) {
    throw new Error('E2EE server profile identity is not initialized.');
  }
  return String(row.server_profile_id);
}

export async function getServerProfileId() {
  assertServerProfilePersistenceReady();
  return await readServerProfileId(db());
}

export async function getServerProfileIdInTransaction(trx) {
  return await readServerProfileId(trx);
}

export async function getServerProfileMetadata() {
  return {
    protocol: E2EE_PROTOCOL,
    serverProfileId: await getServerProfileId(),
    ciphersuite: E2EE_CIPHERSUITE,
    mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
  };
}
