import { parseServerProfileId } from '../../../shared/idFamilyContract.mjs';
import {
  E2EE_CIPHERSUITE,
  E2EE_MLS_PROTOCOL_VERSION,
  E2EE_PROTOCOL,
  getServerProfileId
} from '../e2eeServerProfileDb.js';
import {
  assertExactObject,
  requireString
} from './contracts.js';

async function requireServerProfileIdMatches(serverProfileId) {
  const actual = await getServerProfileId();
  if (serverProfileId !== actual) {
    throw new Error('serverProfileId does not match this server');
  }
}

async function normalizeBaseContract(data, fields, label) {
  assertExactObject(data, fields, label);
  const normalized = {
    serverProfileId: parseServerProfileId(data.serverProfileId, 'serverProfileId'),
    protocol: requireString(data.protocol, 'protocol'),
    ciphersuite: requireString(data.ciphersuite, 'ciphersuite'),
    mlsProtocolVersion: requireString(data.mlsProtocolVersion, 'mlsProtocolVersion')
  };
  await requireServerProfileIdMatches(normalized.serverProfileId);
  if (normalized.protocol !== E2EE_PROTOCOL) {
    throw new Error('protocol is not supported');
  }
  if (normalized.ciphersuite !== E2EE_CIPHERSUITE) {
    throw new Error('ciphersuite is not supported');
  }
  if (normalized.mlsProtocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
    throw new Error('mlsProtocolVersion is not supported');
  }
  return normalized;
}

export {
  requireServerProfileIdMatches,
  normalizeBaseContract
};
