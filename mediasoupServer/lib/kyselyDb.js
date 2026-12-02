import {
  Kysely,
  DefaultConnectionProvider,
  DefaultQueryExecutor,
  OperationNodeTransformer,
  PostgresDialect,
  PrimitiveValueListNode,
  SqliteDialect,
  SqliteDriver,
  sql,
  ValueNode
} from 'kysely';
import { Pool, types as postgresTypes } from 'pg';
import { createRequire } from 'module';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { acquireSqliteDatabaseExclusion } from './sqliteDatabaseExclusion.js';
import { assertPostgresPoolMax } from './postgresPoolPolicy.js';

// Track which database type we're actually using
let actualDbType = null;

const PROTECTED_TABLES = new Set([
  'private_room_members',
  'private_room_membership_generation_counters',
  'private_room_membership_mutation_locks',
  'private_room_membership_event_effects',
  'private_room_admission_authorizations',
  'private_room_owner_role_transitions',
  'private_room_membership_operations',
  'private_room_create_admission_authorization_reservations',
  'private_room_pending_self_removes'
]);

const PROTECTED_SCOPE_CALLER_ALLOWLIST = Object.freeze([
  '/mediasoupServer/lib/privateRoomMembership/mutationKernel.js',
  '/mediasoupServer/lib/privateRoomMembership/membershipEffects.js',
  '/mediasoupServer/lib/privateRoomMembership/roomAdmissionAuthorization.js',
  '/mediasoupServer/lib/privateRoomMembership/roomReservation.js',
  '/mediasoupServer/lib/privateRoomMembership/roomPurge.js',
  '/mediasoupServer/lib/privateRoomMembership/reservationRetention.js',
  '/mediasoupServer/lib/roomsDb.js',
  '/mediasoupServer/lib/conversationAccessService.js',
  '/mediasoupServer/lib/e2eeAuthoritySubjects.js',
  '/mediasoupServer/lib/e2eeRoomMutationGuards.js',
  '/mediasoupServer/lib/e2eeDelivery/historyTransfer.js',
  '/mediasoupServer/lib/e2eeDelivery/memberSelfRemoval.js',
  '/mediasoupServer/lib/e2eeDelivery/memberDirectRemoval.js',
  '/mediasoupServer/lib/e2eeDelivery/mlsLifecycleKernel.js',
  '/mediasoupServer/lib/e2eeDelivery/delivery.js',
  '/mediasoupServer/lib/accountAccess.js',
  '/mediasoupServer/lib/accountDeletionService.js',
  '/mediasoupServer/lib/usersPurgeDb.js',
  '/mediasoupServer/scripts/seedData.js',
]);

const operationProtectedTableScope = new AsyncLocalStorage();
const sqliteConnectionLease = new AsyncLocalStorage();
const SQLITE_CONNECTION_OWNER_FRAMES = ['/node_modules/kysely/', '/mediasoupServer/lib/kyselyDb.js'];
let operationProtectedTableBarrierEnabled = false;

function normalizeActionSet(actions) {
  if (actions === 'all') {
    return 'all';
  }
  const actionList = Array.isArray(actions) ? actions : [actions];
  const normalized = actionList
    .map((action) => String(action ?? '').trim())
    .filter(Boolean);
  if (normalized.length === 0) {
    throw new TypeError('protected-table scope actions must not be empty');
  }
  return new Set(normalized);
}

function normalizeTableSet(tables) {
  if (tables === 'all') {
    return 'all';
  }
  const tableList = Array.isArray(tables) ? tables : [tables];
  const normalized = tableList
    .map((table) => String(table ?? '').trim())
    .filter(Boolean);
  if (normalized.length === 0) {
    throw new TypeError('protected-table scope tables must not be empty');
  }
  for (const tableName of normalized) {
    if (!PROTECTED_TABLES.has(tableName)) {
      throw new TypeError(`protected-table scope cannot authorize unknown table: ${tableName}`);
    }
  }
  return new Set(normalized);
}

export function withOperationProtectedTableScope({
  reason,
  tables = 'all',
  actions = 'all',
  allowRawSql = false
}, fn) {
  assertOperationProtectedScopeCallerAllowed();
  if (typeof fn !== 'function') {
    throw new TypeError('withOperationProtectedTableScope requires fn');
  }
  const normalizedReason = String(reason ?? '').trim();
  if (!normalizedReason) {
    throw new TypeError('withOperationProtectedTableScope requires a named reason');
  }
  return operationProtectedTableScope.run({
    reason: normalizedReason,
    tables: normalizeTableSet(tables),
    actions: normalizeActionSet(actions),
    allowRawSql: allowRawSql === true
  }, fn);
}

export function enableOperationProtectedTableBarrier() {
  operationProtectedTableBarrierEnabled = true;
}

export function isOperationProtectedTableBarrierEnabled() {
  return operationProtectedTableBarrierEnabled;
}

function createProtectedTableBarrierError({ tableNames, action, reason }) {
  const error = new Error(
    `protected-table access denied for ${action} on ${tableNames.join(', ')}`
  );
  error.code = 'PROTECTED_TABLE_ACCESS_DENIED';
  error.operationProtectedTables = tableNames;
  error.operationProtectedAction = action;
  error.operationProtectedReason = reason || null;
  return error;
}

function createProtectedScopeDeniedError() {
  const error = new Error('protected-table scope creation denied for this caller');
  error.code = 'PROTECTED_SCOPE_DENIED';
  return error;
}

function createSqliteReentrantConnectionError() {
  const frames = new Error().stack.split('\n').slice(1);
  const callSite = frames.find((frame) => !SQLITE_CONNECTION_OWNER_FRAMES.some((fragment) => stackIncludesPathFragment(frame, fragment))).trim();
  const error = new Error(`SQLite connection is held by the enclosing transaction; ${callSite} must query through that transaction handle`);
  error.code = 'SQLITE_REENTRANT_CONNECTION';
  error.callSite = callSite;
  return error;
}

function stackIncludesPathFragment(stack, fragment) {
  const windowsFragment = fragment.replaceAll('/', '\\');
  return stack.includes(fragment) || stack.includes(windowsFragment);
}

function assertOperationProtectedScopeCallerAllowed() {
  if (!operationProtectedTableBarrierEnabled) {
    return;
  }
  const stack = new Error().stack || '';
  if (PROTECTED_SCOPE_CALLER_ALLOWLIST.some((fragment) => stackIncludesPathFragment(stack, fragment))) {
    return;
  }
  throw createProtectedScopeDeniedError();
}

function getSchemableIdentifierName(node) {
  return node?.identifier?.name || null;
}

function getTableNodeName(node) {
  if (!node || node.kind !== 'TableNode') {
    return null;
  }
  return getSchemableIdentifierName(node.table);
}

function collectProtectedTableNames(node, tableNames = new Set()) {
  if (!node || typeof node !== 'object') {
    return tableNames;
  }

  const tableName = getTableNodeName(node);
  if (tableName && PROTECTED_TABLES.has(tableName)) {
    tableNames.add(tableName);
  }

  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        collectProtectedTableNames(entry, tableNames);
      }
    } else if (value && typeof value === 'object') {
      collectProtectedTableNames(value, tableNames);
    }
  }

  return tableNames;
}

function collectProtectedTableNamesFromRawSql(node) {
  if (node?.kind !== 'RawNode' || !Array.isArray(node.sqlFragments)) {
    return new Set();
  }
  const sqlText = node.sqlFragments.join(' ');
  return collectProtectedTableNamesFromSqlText(sqlText);
}

function collectProtectedTableNamesFromSqlText(sqlText) {
  const tableNames = new Set();
  for (const protectedTableName of PROTECTED_TABLES) {
    const pattern = new RegExp(`\\b${protectedTableName}\\b`, 'i');
    if (pattern.test(sqlText)) {
      tableNames.add(protectedTableName);
    }
  }
  return tableNames;
}

function inferSqlTextAction(sqlText) {
  return String(sqlText ?? '').trim().toLowerCase().match(/^[a-z]+/)?.[0] || 'raw';
}

function assertRawConnectionSqlAllowed(sqlText, { preparedStatementName = null } = {}) {
  if (!operationProtectedTableBarrierEnabled) {
    return;
  }

  if (preparedStatementName && !String(sqlText ?? '').trim()) {
    throw createProtectedTableBarrierError({
      tableNames: [`prepared_statement:${preparedStatementName}`],
      action: 'raw_prepared_reuse',
      reason: operationProtectedTableScope.getStore()?.reason
    });
  }

  const tableNames = collectProtectedTableNamesFromSqlText(String(sqlText ?? ''));
  if (tableNames.size === 0) {
    return;
  }

  const action = inferSqlTextAction(sqlText);
  const scope = operationProtectedTableScope.getStore();
  if (scopeAllowsProtectedTableAccess(scope, { tableNames, action, isRawSql: true })) {
    return;
  }

  throw createProtectedTableBarrierError({
    tableNames: [...tableNames].sort(),
    action,
    reason: scope?.reason
  });
}

function getRawQuerySqlText(queryConfig) {
  if (typeof queryConfig === 'string') {
    return queryConfig;
  }
  if (queryConfig && typeof queryConfig === 'object') {
    return typeof queryConfig.text === 'string' ? queryConfig.text : '';
  }
  return '';
}

function inferProtectedTableAction(node) {
  switch (node?.kind) {
    case 'SelectQueryNode':
      return 'select';
    case 'InsertQueryNode':
      return 'insert';
    case 'UpdateQueryNode':
      return 'update';
    case 'DeleteQueryNode':
      return 'delete';
    case 'RawNode': {
      const sqlText = Array.isArray(node.sqlFragments) ? node.sqlFragments.join(' ').trim().toLowerCase() : '';
      const firstWord = sqlText.match(/^[a-z]+/)?.[0];
      return firstWord || 'raw';
    }
    default:
      return null;
  }
}

function scopeAllowsProtectedTableAccess(scope, { tableNames, action, isRawSql }) {
  if (!scope) {
    return false;
  }
  if (isRawSql && scope.allowRawSql !== true) {
    return false;
  }
  if (scope.actions !== 'all' && !scope.actions.has(action)) {
    return false;
  }
  if (scope.tables !== 'all') {
    for (const tableName of tableNames) {
      if (!scope.tables.has(tableName)) {
        return false;
      }
    }
  }
  return true;
}

function stackHasMembershipServiceBoundary() {
  const stack = new Error().stack || '';
  return [
    '/mediasoupServer/lib/privateRoomMembership/mutationKernel.js',
    '/mediasoupServer/lib/privateRoomMembership/membershipEffects.js',
    '/mediasoupServer/lib/privateRoomMembership/roomAdmissionAuthorization.js',
    '/mediasoupServer/lib/privateRoomMembership/roomReservation.js',
    '/mediasoupServer/lib/privateRoomMembership/roomPurge.js',
    '/mediasoupServer/lib/privateRoomMembership/reservationRetention.js',
    '/mediasoupServer/lib/privateRoomMembershipReadService.js'
  ].some((fragment) => stackIncludesPathFragment(stack, fragment));
}

class OperationProtectedTableBarrierPlugin {
  transformQuery(args) {
    if (!operationProtectedTableBarrierEnabled) {
      return args.node;
    }
    const isRawSql = args.node?.kind === 'RawNode';
    const tableNames = isRawSql
      ? collectProtectedTableNamesFromRawSql(args.node)
      : collectProtectedTableNames(args.node);
    if (tableNames.size === 0) {
      return args.node;
    }

    const action = inferProtectedTableAction(args.node);
    if (!action) {
      return args.node;
    }

    if (stackHasMembershipServiceBoundary()) {
      return args.node;
    }

    const scope = operationProtectedTableScope.getStore();
    if (scopeAllowsProtectedTableAccess(scope, { tableNames, action, isRawSql })) {
      return args.node;
    }

    throw createProtectedTableBarrierError({
      tableNames: [...tableNames].sort(),
      action,
      reason: scope?.reason
    });
  }

  async transformResult(args) {
    return args.result;
  }
}

// Database interface definition for TypeScript-like type safety
// This defines all tables and their columns for Kysely
export const DatabaseSchema = {
  // Better-auth tables (managed by better-auth)
  user: {},
  session: {},
  account: {},
  verification: {},
  
  e2ee_room_authority_scopes: {
    server_profile_id: 'string', room_id: 'uuid', room_incarnation_id: 'uuid',
    authority_revision: 'bigint', next_ticket: 'bigint'
  },
  e2ee_room_authority_transitions: {
    transition_id: 'uuid', operation_id: 'uuid', server_profile_id: 'string', room_id: 'uuid',
    room_incarnation_id: 'uuid', intent_kind: 'string', execution_kind: 'string', ticket: 'bigint',
    transition_revision: 'bigint', server_authority_revision: 'bigint', state: 'string',
    initiator_user_id: 'string', initiator_device_id: 'uuid', initiator_connection_id: 'string',
    executor_user_id: 'string', executor_device_id: 'uuid', executor_connection_id: 'string', created_at: 'string',
    expires_at: 'string', terminal_at: 'string', target: 'json', baseline: 'json',
    preparation: 'json', prepared_target: 'json', request_fingerprint: 'string',
    prepare_fingerprint: 'string', commit_fingerprint: 'string', terminal_reason: 'string',
    terminal_stage: 'string', accepted_receipt: 'json', accepted_recipients: 'json', blocked_reason: 'string'
  },
  // Custom tables
  rooms: {
    id: 'uuid',
    name: 'string',
    description: 'string',
    status: 'room_status_enum',
    text_chat: 'feature_status_enum',
    voice_chat: 'feature_status_enum',
    video_stream: 'feature_status_enum',
    room_type: 'string',
    max_participants: 'number',
    max_file_size: 'number',
    is_private: 'boolean',
    private_room_kind: 'string',
    private_room_bootstrap_state: 'string',
    encryption_mode: 'string',
    created_by: 'string',
    required_role_id: 'uuid',
    history_transfer_enabled: 'boolean',
    message_retention_days: 'number',
    max_message_length: 'number',
    allow_file_upload: 'boolean',
    allow_reactions: 'boolean',
    allow_replies: 'boolean',
    allow_edits: 'boolean',
    edit_time_limit_minutes: 'number',
    chat_policy_revision: 'number',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  private_room_members: {
    room_id: 'uuid',
    user_id: 'string',
    role: 'string',
    joined_at: 'timestamp',
    membership_event_id: 'number',
    membership_generation: 'number',
    membership_lifecycle_state: 'string',
    membership_authority_operation_id: 'string',
    admission_authorization_id: 'string',
    owner_role_epoch: 'number',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },
  
  permissions: {
    id: 'uuid',
    name: 'string',
    description: 'string'
  },
  
  roles: {
    id: 'uuid',
    name: 'string',
    description: 'string'
  },
  
  role_permissions: {
    role_id: 'uuid',
    permission_id: 'uuid'
  },
  
  room_member_removals: {
    room_id: 'uuid',
    user_id: 'string',
    previous_role_id: 'uuid',
    removed_by_user_id: 'string',
    removed_at: 'timestamp',
    history_boundary_state: 'string',
    history_end_event_id: 'number'
  },

  user_role_scopes: {
    id: 'uuid',
    user_id: 'string',
    role_id: 'uuid',
    room_id: 'uuid',
    created_at: 'timestamp'
  },
  
  user_profiles: {
    user_id: 'string',
    display_name: 'string',
    image: 'string',
    status: 'profile_status_enum',
    requires_password_change: 'boolean',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  websocket_admission_tickets: {},
  rate_limit_admission_buckets: {},

  user_display_labels: {
    user_id: 'string',
    normalized_label: 'string'
  },
  
  invite_codes: {
    id: 'uuid',
    code: 'string',
    status: 'invite_code_status_enum',
    created_by_id: 'string',
    expires_at: 'timestamp',
    usage_limit: 'number',
    usage_count: 'number',
    restricted_email: 'string',
    created_at: 'timestamp'
  },
  
  invite_code_redemptions: {
    id: 'uuid',
    invite_code_id: 'uuid',
    user_id: 'string',
    redeeming_email: 'string',
    state: 'string',
    redeemed_at: 'timestamp'
  },
  
  audit_logs: {
    id: 'uuid',
    actor_id: 'string',
    action: 'string',
    target_type: 'string',
    target_id: 'string',
    data: 'json',
    created_at: 'timestamp'
  },
  
  app_features: {
    name: 'string',
    status: 'string'
  },

  runtime_configs: {
    key: 'string',
    state: 'string',
    value_json: 'json',
    value_type: 'string',
    mutability_class: 'string',
    updated_by: 'string',
    updated_at: 'timestamp'
  },

  custom_emoji_shortcodes: {
    shortcode: 'string',
    emoji_id: 'number',
    bound_at: 'timestamp'
  },

  custom_emojis: {
    retired_at: 'timestamp',
    id: 'number',
    shortcode: 'string',
    original_file_name: 'string',
    mime_type: 'string',
    file_size: 'number',
    content_hash: 'string',
    image_data: 'binary',
    created_by: 'string',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  user_avatar_assets: {
    user_id: 'string',
    mime_type: 'string',
    file_size: 'number',
    content_hash: 'string',
    version: 'number',
    image_data: 'binary',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  server_icon_assets: {
    id: 'string',
    mime_type: 'string',
    file_size: 'number',
    content_hash: 'string',
    version: 'number',
    image_data: 'binary',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  link_preview_references: {
    message_id: 'number',
    position: 'number',
    url: 'string',
    cache_key: 'string',
    created_at: 'timestamp'
  },

  link_previews: {
    id: 'number',
    url: 'string',
    title: 'string',
    description: 'string',
    image_url: 'string',
    domain: 'string',
    favicon: 'string',
    site_name: 'string',
    type: 'string',
    status: 'string',
    error_message: 'string',
    fetch_method: 'string',
    embed_data: 'json',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    expires_at: 'timestamp',
    last_accessed_at: 'timestamp',
    access_count: 'number',
    refresh_requested_at: 'timestamp'
  },

  link_preview_assets: {
    preview_url: 'string',
    kind: 'string',
    mime_type: 'string',
    file_size: 'number',
    content_hash: 'string',
    image_data: 'binary',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },
  
  chat_messages: {
    id: 'number',
    room_id: 'uuid',
    user_id: 'string',
    message: 'string',
    message_type: 'string',
    reply_to_id: 'number',
    metadata: 'json',
    hidden: 'boolean',
    hidden_by: 'string',
    hidden_at: 'timestamp',
    created_at: 'timestamp',
    has_attachments: 'boolean',
    forum_thread_id: 'number'
  },
  
  e2ee_conversation_groups: {
    room_id: 'uuid',
    mls_group_id: 'binary',
    server_profile_id: 'string',
    ciphersuite: 'string',
    mls_protocol_version: 'string',
    group_context: 'json',
    epoch: 'number',
    latest_sequence: 'number',
    history_transfer_enabled: 'boolean',
    created_by_device_id: 'uuid',
    external_join_id: 'uuid',
    external_join_epoch: 'number',
    external_join_group_info: 'binary',
    external_join_ratchet_tree: 'binary',
    external_join_created_by_device_id: 'uuid',
    external_join_created_at: 'timestamp',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  e2ee_group_events: {
    event_id: 'number',
    room_id: 'uuid',
    mls_group_id: 'binary',
    group_sequence: 'number',
    epoch: 'number',
    event_kind: 'string',
    visible_event_type: 'string',
    visible_target_event_id: 'number',
    visible_target_attachment_id: 'uuid',
    sender_user_id: 'string',
    sender_device_id: 'uuid',
    recipient_device_id: 'uuid',
    client_event_id: 'uuid',
    mls_message: 'binary',
    authenticated_data_bytes: 'binary',
    authenticated_data_json: 'json',
    replay_prepared_context: 'json',
    server_profile_id: 'string',
    ciphersuite: 'string',
    mls_protocol_version: 'string',
    admission_authorization_id: 'string',
    created_at: 'timestamp'
  },

  e2ee_device_mailbox: {
    event_id: 'number',
    user_id: 'string',
    device_id: 'uuid',
    enqueued_at: 'timestamp',
    read_at: 'timestamp',
    membership_generation: 'number'
  },

  file_blobs: { blob_id: 'uuid', e2ee_attachment_id: 'uuid', chat_file_id: 'number', byte_size: 'number', chunk_count: 'number', created_at: 'timestamp' },
  file_blob_chunks: { blob_id: 'uuid', chunk_index: 'number', bytes: 'binary' },

  e2ee_file_attachments: {
    attachment_id: 'uuid',
    event_id: 'number',
    room_id: 'uuid',
    uploader_user_id: 'string',
    uploader_device_id: 'uuid',
    attachment_client_id: 'uuid',
    storage_key: 'string',
    ciphertext_sha256: 'string',
    ciphertext_size: 'number',
    metadata: 'json',
    membership_generation: 'number',
    deleted_at: 'timestamp',
    deleted_by_user_id: 'string',
    delete_event_id: 'number',
    ciphertext_revoked_at: 'timestamp',
    created_at: 'timestamp'
  },

  e2ee_attachment_download_tickets: {
    ticket_id: 'uuid',
    attachment_id: 'uuid',
    requester_user_id: 'string',
    requester_device_id: 'uuid',
    membership_generation: 'number',
    expires_at: 'timestamp',
    created_at: 'timestamp'
  },

  e2ee_history_transfer_requests: {
    request_id: 'uuid',
    room_id: 'uuid',
    transfer_kind: 'string',
    requester_user_id: 'string',
    requester_device_id: 'uuid',
    requester_membership_generation: 'number',
    requester_membership_event_id: 'number',
    start_event_id: 'number',
    end_event_id: 'number',
    status: 'string',
    created_at: 'timestamp',
    expires_at: 'timestamp',
    decided_at: 'timestamp',
    decided_by_user_id: 'string'
  },

  e2ee_history_grants: {
    grant_id: 'uuid',
    request_id: 'uuid',
    sender_user_id: 'string',
    sender_device_id: 'uuid',
    sender_membership_generation: 'number',
    recipient_device_id: 'uuid',
    recipient_membership_generation: 'number',
    grant_chunk_index: 'number',
    grant_chunk_count: 'number',
    approval_signature: 'binary',
    created_at: 'timestamp'
  },

  e2ee_room_mls_members: {
    room_id: 'uuid',
    mls_group_id: 'binary',
    device_id: 'uuid',
    user_id: 'string',
    leaf_index: 'number',
    member_state: 'string',
    added_epoch: 'number',
    removed_epoch: 'number',
    updated_at: 'timestamp'
  },

  private_room_membership_generation_counters: {
    room_id: 'uuid',
    user_id: 'string',
    last_generation: 'number',
    updated_at: 'timestamp'
  },

  private_room_membership_mutation_locks: {
    room_id: 'uuid',
    mutation_version: 'number',
    current_owner_role_epoch: 'number',
    updated_at: 'timestamp'
  },

  e2ee_device_trust_epochs: {
    device_id: 'uuid',
    trust_epoch: 'number',
    trust_state: 'string',
    updated_at: 'timestamp'
  },

  e2ee_device_trust_epoch_history: {
    history_id: 'number',
    device_id: 'uuid',
    trust_epoch: 'number',
    previous_trust_state: 'string',
    next_trust_state: 'string',
    operation_id: 'string',
    created_at: 'timestamp'
  },

  private_room_membership_event_effects: {
    effect_id: 'string',
    room_id: 'uuid',
    event_id: 'number',
    user_id: 'string',
    effect: 'string',
    expected_epoch: 'number',
    expected_group_sequence: 'number',
    operation_id: 'string',
    status: 'string',
    validation_status: 'string',
    canonical_delta_hash: 'string',
    removed_leaf_indexes: 'json',
    reserved_at: 'timestamp',
    consumed_at: 'timestamp'
  },

  private_room_admission_authorizations: {
    authorization_id: 'string',
    room_id: 'uuid',
    mls_group_id: 'binary',
    target_user_id: 'string',
    target_membership_generation: 'number',
    authorizing_owner_user_id: 'string',
    authorizing_owner_device_id: 'uuid',
    authorizing_device_public_key: 'binary',
    authorizing_device_trust_epoch: 'number',
    authorizing_owner_membership_generation: 'number',
    authorizing_owner_role_epoch: 'number',
    canonical_authorization: 'binary',
    canonical_authorization_hash: 'string',
    authorization_signature: 'binary',
    signer_certificate_chain_json: 'json',
    status: 'string',
    authorized_at: 'timestamp',
    activation_expires_at: 'timestamp',
    activated_event_id: 'number',
    activated_at: 'timestamp',
    revoked_event_id: 'number',
    revoked_at: 'timestamp',
    created_at: 'timestamp',
    updated_at: 'timestamp'
  },

  private_room_owner_role_transitions: {
    transition_hash: 'string',
    room_id: 'uuid',
    mls_group_id: 'binary',
    event_id: 'number',
    prior_owner_user_id: 'string',
    prior_owner_device_id: 'uuid',
    prior_owner_membership_generation: 'number',
    prior_owner_role_epoch: 'number',
    successor_user_id: 'string',
    next_owner_role_epoch: 'number',
    prior_transition_hash: 'string',
    nonce: 'uuid',
    canonical_authenticated_data: 'binary',
    detached_signature: 'string',
    signer_certificate_chain_json: 'json',
    issued_at: 'timestamp',
    expires_at: 'timestamp',
    created_at: 'timestamp'
  },

  private_room_membership_operations: {
    operation_id: 'string',
    room_id: 'uuid',
    operation_kind: 'string',
    actor_user_id: 'string',
    actor_device_id: 'uuid',
    status: 'string',
    evidence_json: 'json',
    expires_at: 'timestamp',
    created_at: 'timestamp',
    completed_at: 'timestamp'
  },

  e2ee_device_remove_event_effects: {
    event_id: 'number',
    room_id: 'uuid',
    target_device_id: 'uuid',
    created_at: 'timestamp'
  },

  private_room_create_admission_authorization_reservations: {
    operation_id: 'string',
    room_id: 'uuid',
    mls_group_id: 'binary',
    target_user_id: 'string',
    target_membership_generation: 'number',
    authorization_id: 'string',
    target_kind: 'string',
    created_at: 'timestamp'
  },
  
  // Migration tracking table
  kysely_migration: {
    name: 'string',
    timestamp: 'string'
  },
  
  kysely_migration_lock: {
    id: 'string',
    is_locked: 'number'
  }
};

const SQLITE_SERVING_PRAGMAS = Object.freeze([
  'busy_timeout = 1000',
  'journal_mode = WAL',
  'synchronous = FULL',
  'journal_size_limit = 67108864',
  'foreign_keys = ON'
]);
const SQLITE_DAMAGE_CODES = new Set(['SQLITE_NOTADB', 'SQLITE_CORRUPT', 'SQLITE_CORRUPT_INDEX', 'SQLITE_CORRUPT_SEQUENCE', 'SQLITE_CORRUPT_VTAB']);

function openSqliteDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const BetterSqlite3 = createRequire(import.meta.url)('better-sqlite3');
  return new BetterSqlite3(dbPath);
}

function configureSqliteServingConnection(db) {
  sqliteDatabaseExclusion ??= acquireSqliteDatabaseExclusion(db.name);
  for (const pragma of SQLITE_SERVING_PRAGMAS) db.pragma(pragma);
  db.function('sha256_hex', { deterministic: true }, (value) => {
    if (value === null) {
      return null;
    }
    const input = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
    return crypto.createHash('sha256').update(input).digest('hex');
  });
  db.function('unicode_lower', { deterministic: true }, (value) => (value === null ? null : String(value).toLowerCase()));
  if (sqliteConnectionFunctions) {
    for (const definition of sqliteConnectionFunctions.functions) db.function(definition.name, definition.options, definition.implementation);
  }
  return db;
}

const MAX_SAFE_DATABASE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
const POSTGRES_INT8_OID = 20;
const POSTGRES_NUMERIC_OID = 1700;

export function readSafeDatabaseInteger(value) {
  if (value > MAX_SAFE_DATABASE_INTEGER || value < -MAX_SAFE_DATABASE_INTEGER) {
    throw Object.assign(new RangeError(`Database integer ${value} is outside the JavaScript safe-integer range`), { code: 'DATABASE_INTEGER_OUT_OF_RANGE' });
  }
  return Number(value);
}

const readPostgresInteger = text => readSafeDatabaseInteger(BigInt(text));
const readPostgresNumeric = text => (/^-?\d+$/u.test(text) ? readPostgresInteger(text) : Number(text));
const POSTGRES_VALUE_TYPES = Object.freeze({
  getTypeParser(oid, format = 'text') {
    if (format === 'text' && oid === POSTGRES_INT8_OID) return readPostgresInteger;
    if (format === 'text' && oid === POSTGRES_NUMERIC_OID) return readPostgresNumeric;
    return postgresTypes.getTypeParser(oid, format);
  }
});

function createSqliteDamagedError(dbPath, detail) {
  const file = path.resolve(dbPath);
  return Object.assign(new Error(`SQLITE_DATABASE_DAMAGED: the database file ${file} is damaged (${detail}). The server stopped and did not change or delete it. To recover, stop the server, move ${file} together with ${file}-wal and ${file}-shm (if present) to another folder, restore the database and its journal files from your latest backup, then start the server again. Restore steps: https://speakeasy.im/docs/backups-and-upgrades/ (Restoring).`), { code: 'SQLITE_DATABASE_DAMAGED', file });
}

function assertSqliteDatabaseIntact(db, dbPath) {
  let rows;
  try {
    rows = db.pragma('quick_check');
  } catch (error) {
    db.close();
    if (SQLITE_DAMAGE_CODES.has(error.code)) throw Object.assign(createSqliteDamagedError(dbPath, `${error.code}: ${error.message}`), { cause: error });
    throw error;
  }
  if (rows.length !== 1 || rows[0].quick_check !== 'ok') {
    db.close();
    throw createSqliteDamagedError(dbPath, rows.map(row => row.quick_check).join('; '));
  }
  return db;
}

function createSqliteDatabase(dbPath) {
  return configureSqliteServingConnection(openSqliteDatabase(dbPath));
}

// Run database creation if needed (PostgreSQL only)
async function ensureDatabaseExists() {
  // Skip for SQLite as file-based databases are created automatically
  if (process.env.DB_TYPE === 'sqlite') {
    return;
  }

  const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE } = process.env;
  
  if (!PGDATABASE || !process.env.DATABASE_URL) {
    return; // Skip if not properly configured for PostgreSQL
  }

  // Create connection to postgres system database to create our database
  const systemUrl = new URL(process.env.DATABASE_URL);
  systemUrl.pathname = '/postgres';
  if (PGHOST) systemUrl.hostname = PGHOST;
  if (PGPORT) systemUrl.port = PGPORT;
  if (PGUSER) systemUrl.username = encodeURIComponent(PGUSER);
  if (PGPASSWORD) systemUrl.password = encodeURIComponent(PGPASSWORD);
  const systemPool = new Pool(getPostgresConnectionOptions(systemUrl.href));

  try {
    // Check if database exists
    const { rows } = await systemPool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [PGDATABASE]
    );

    if (rows.length === 0) {
      console.log(`📦 Creating database '${PGDATABASE}'...`);
      // Create database (note: database name cannot be parameterized)
      await systemPool.query(`CREATE DATABASE "${PGDATABASE}"`);
      console.log(`✅ Database '${PGDATABASE}' created successfully`);
    }
  } catch (error) {
    if (error.code === '42P04') {
      // Database already exists, that's fine
      return;
    }
    console.error('Could not prepare PostgreSQL database:', postgresErrorDetail(error));
    // Don't throw here - let the connection test decide whether to fallback
  } finally {
    await systemPool.end();
  }
}

const DEFAULT_POSTGRES_CONNECTION_TIMEOUT_MS = 5000;
const DEFAULT_POSTGRES_QUERY_TIMEOUT_MS = 30000;

function parseTimeoutMs(value, fallbackMs) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

function postgresErrorDetail(error) {
  const url = URL.parse(process.env.DATABASE_URL);
  if (!url) return 'Invalid PostgreSQL connection URL';
  let detail = `${error.code ?? 'PG_CONNECTION_ERROR'} ${error.message}`;
  const passwords = [url.password, url.searchParams.get('password'), process.env.PGPASSWORD];
  if (url.password) {
    try { passwords.push(decodeURIComponent(url.password)); }
    catch { return 'Invalid percent-encoding in PostgreSQL credentials'; }
  }
  for (const secret of [process.env.DATABASE_URL, ...passwords].filter(Boolean)) {
    detail = detail.replaceAll(secret, '[redacted]');
  }
  return detail.replace(/\p{Cc}/gu, ' ');
}

function postgresTlsOptions(connectionString, rootCert = process.env.PGSSLROOTCERT) {
  const url = URL.parse(connectionString);
  const caPath = url?.searchParams.get('sslrootcert') ?? rootCert;
  if (caPath == null) return { connectionString };
  if (!url) throw new Error('A PostgreSQL URL is required with a root certificate.');
  const ssl = { rejectUnauthorized: true };
  for (const [key, file] of [['ca', caPath], ['cert', url.searchParams.get('sslcert')], ['key', url.searchParams.get('sslkey')]]) {
    if (file === null) continue;
    try {
      ssl[key] = fs.readFileSync(file, 'utf8');
      if (!ssl[key].trim()) throw new Error('empty file');
    } catch (error) {
      throw new Error(`Cannot read PostgreSQL TLS ${key} file "${file}" (${error.code ?? error.message}). Supply a PEM file readable by the server account.`);
    }
  }
  for (const key of ['sslrootcert', 'sslmode', 'ssl', 'sslcert', 'sslkey']) url.searchParams.delete(key);
  const sslnegotiation = url.searchParams.get('sslnegotiation');
  url.searchParams.delete('sslnegotiation');
  return { connectionString: url.href, ssl, ...(sslnegotiation && { sslnegotiation }) };
}

export function getPostgresConnectionOptions(connectionString, options = {}) {
  const connectionTimeoutMs = parseTimeoutMs(
    options.connectionTimeoutMs ?? process.env.PG_CONNECTION_TIMEOUT_MS,
    DEFAULT_POSTGRES_CONNECTION_TIMEOUT_MS
  );
  const queryTimeoutMs = parseTimeoutMs(
    options.queryTimeoutMs ?? process.env.PG_QUERY_TIMEOUT_MS,
    DEFAULT_POSTGRES_QUERY_TIMEOUT_MS
  );
  return {
    ...postgresTlsOptions(connectionString, options.rootCert),
    types: POSTGRES_VALUE_TYPES,
    connectionTimeoutMillis: connectionTimeoutMs,
    query_timeout: queryTimeoutMs
  };
}

async function createValidatedPostgresPool(connectionString, options = {}) {
  const pool = new Pool(getPostgresConnectionOptions(connectionString, options));

  try {
    await pool.query('SELECT 1');
    return pool;
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }
}

function normalizeSqliteBindingValue(value, sqliteMode = isSqlite()) {
  if (!sqliteMode) {
    return value;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().replace('T', ' ').replace('Z', '');
  }

  return typeof value === 'boolean' ? Number(value) : value;
}

function normalizeSqliteBindingRecord(record, sqliteMode = isSqlite()) {
  if (!sqliteMode || !record || Array.isArray(record)) {
    return record;
  }

  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, normalizeSqliteBindingValue(value, sqliteMode)])
  );
}

class SqliteBooleanBindingTransformer extends OperationNodeTransformer {
  transformValue(node) {
    const normalizedValue = normalizeSqliteBindingValue(node.value, true);

    if (normalizedValue === node.value) {
      return node;
    }

    return node.immediate ? ValueNode.createImmediate(normalizedValue) : ValueNode.create(normalizedValue);
  }

  transformPrimitiveValueList(node) {
    const normalizedValues = node.values.map((value) => normalizeSqliteBindingValue(value, true));
    const changed = normalizedValues.some((value, index) => value !== node.values[index]);

    return changed ? PrimitiveValueListNode.create(normalizedValues) : node;
  }
}

class SqliteBooleanBindingPlugin {
  #transformer = new SqliteBooleanBindingTransformer();

  transformQuery(args) {
    return this.#transformer.transformNode(args.node, args.queryId);
  }

  async transformResult(args) {
    return args.result;
  }
}

// Create database connection based on environment with automatic fallback
export function isSqliteTransactionOpen() {
  return sqliteMainConnectionInstance.inTransaction;
}

class ServingSqliteDriver extends SqliteDriver {
  async rollbackTransaction(connection) {
    if (isSqliteTransactionOpen()) await super.rollbackTransaction(connection);
  }
}

class SqliteConnectionOwner {
  #connections;

  constructor(driver) {
    this.#connections = new DefaultConnectionProvider(driver);
  }

  async provideConnection(consumer) {
    if (sqliteConnectionLease.getStore()?.held === true) throw createSqliteReentrantConnectionError();
    return await this.#connections.provideConnection(async (connection) => {
      const lease = { held: true };
      try {
        return await sqliteConnectionLease.run(lease, () => consumer(connection));
      } finally {
        lease.held = false;
      }
    });
  }
}

class SqliteSafeIntegerResultPlugin {
  transformQuery(args) { return args.node; }

  async transformResult(args) {
    return {
      ...args.result,
      rows: args.result.rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'bigint' ? readSafeDatabaseInteger(value) : value])))
    };
  }
}

async function createSqliteKysely(database, plugins) {
  database.defaultSafeIntegers(true);
  plugins = [...plugins, new SqliteSafeIntegerResultPlugin()];
  const dialect = new SqliteDialect({ database });
  const driver = new ServingSqliteDriver({ database });
  await driver.init();
  const executor = new DefaultQueryExecutor(dialect.createQueryCompiler(), dialect.createAdapter(), new SqliteConnectionOwner(driver), plugins);
  return new Kysely({ config: { dialect, plugins }, executor, dialect, driver });
}

async function createDatabase(migrationsPath) {
  const configuredDbType = process.env.DB_TYPE || 'postgres';
  const sqlitePath = process.env.SQLITE_PATH || './data/database.sqlite';
  
  // Safe console.log that doesn't throw on EPIPE
  const safeLog = (msg) => {
    try {
      if (process.stdout && process.stdout.writable) {
        console.log(msg);
      }
    } catch (e) {
      // Ignore logging errors
    }
  };
  
  // If explicitly configured for SQLite, use it directly
  if (configuredDbType === 'sqlite') {
    safeLog(`📦 Using SQLite database at: ${sqlitePath}`);
    actualDbType = 'sqlite';
    sqliteMainConnectionInstance = assertSqliteDatabaseIntact(openSqliteDatabase(sqlitePath), sqlitePath);
    
    const database = await createSqliteKysely(sqliteMainConnectionInstance, [
      new OperationProtectedTableBarrierPlugin(),
      new SqliteBooleanBindingPlugin()
    ]);
    try {
      const { classifyMigrationLedger } = await import('./kyselyMigrations.js');
      await classifyMigrationLedger(database, migrationsPath);
      configureSqliteServingConnection(sqliteMainConnectionInstance);
      return database;
    } catch (error) {
      await database.destroy();
      sqliteMainConnectionInstance = null;
      if (sqliteDatabaseExclusion) sqliteDatabaseExclusion.release();
      sqliteDatabaseExclusion = null;
      throw error;
    }
  }
  
  // Try PostgreSQL connection
  if (process.env.DATABASE_URL) {
    safeLog('🐘 Attempting to connect to PostgreSQL...');

    try {
      await ensureDatabaseExists();
      rawConnectionInstance = await createValidatedPostgresPool(process.env.DATABASE_URL);
      rawConnectionInstance.on('acquire', client => {
        ownedPostgresConnections.add(client);
        if (databaseAbortRequested) abortOwnedPostgresConnection(client);
      });
      rawConnectionInstance.on('release', (_error, client) => ownedPostgresConnections.delete(client));
      safeLog('✅ PostgreSQL connection successful');
      actualDbType = 'postgres';

      const database = new Kysely({
        dialect: new PostgresDialect({
          pool: rawConnectionInstance
        }),
        plugins: [new OperationProtectedTableBarrierPlugin()]
      });
      try {
        const { classifyMigrationLedger } = await import('./kyselyMigrations.js');
        await classifyMigrationLedger(database, migrationsPath);
        return database;
      } catch (error) {
        await database.destroy();
        rawConnectionInstance = null;
        throw error;
      }
    } catch (error) {
      if (error.code === 'MIGRATION_LEDGER_UNSUPPORTED') throw error;
      throw new Error(`PostgreSQL connection failed (${postgresErrorDetail(error)}). Check database access, TLS settings and credentials.`);
    }
  } else {
    throw new Error(
      'DATABASE_URL not configured. Set DATABASE_URL for PostgreSQL, or set DB_TYPE=sqlite for SQLite.'
    );
  }
}

let dbInstance = null;
let dbInitPromise = null;
let dbClosePromise = null;
let databaseAbortRequested = false;
const ownedPostgresConnections = new Set();
const abortingPostgresConnections = new WeakSet();
const postgresAbortResults = [];
const databaseAbortErrors = [];

function abortOwnedPostgresConnection(client) {
  if (abortingPostgresConnections.has(client)) return;
  abortingPostgresConnections.add(client);
  try {
    postgresAbortResults.push(Promise.allSettled([client.end()]));
  } catch (error) {
    databaseAbortErrors.push(error);
  }
}

// Initialize database connection
export async function initializeDatabase({ migrationsPath } = {}) {
  assertDatabaseOpen();
  if (!dbInitPromise) {
    dbInitPromise = createDatabase(migrationsPath).then(db => {
      dbInstance = db;
      return db;
    }).catch(err => {
      // Reset on error so it can be retried
      dbInitPromise = null;
      throw err;
    });
  }
  return dbInitPromise;
}

// Get database instance (throws if not initialized)
export function getDb() {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initializeDatabase() first.');
  }
  return dbInstance;
}

// Export the database getter directly
// All database modules should use getDb() to access the database
export { getDb as db };
export { sql };

// Helper function to check if using SQLite
export function isSqlite() {
  return actualDbType === 'sqlite';
}

export function normalizeSqliteWriteValue(value, sqliteMode = isSqlite()) {
  return normalizeSqliteBindingValue(value, sqliteMode);
}

export function normalizeSqliteWriteRecord(record, sqliteMode = isSqlite()) {
  return normalizeSqliteBindingRecord(record, sqliteMode);
}

// Helper function to check if using PostgreSQL
export function isPostgres() {
  return actualDbType === 'postgres';
}

export function applyPostgresPoolMax(max) {
  const validatedMax = assertPostgresPoolMax(max);
  if (actualDbType !== 'postgres') {
    return {
      applied: false,
      max: validatedMax,
      reason: 'not-postgres'
    };
  }
  if (!rawConnectionInstance || !rawConnectionInstance.options) {
    throw new Error('PostgreSQL pool is not initialized');
  }
  rawConnectionInstance.options.max = validatedMax;
  return {
    applied: true,
    max: validatedMax
  };
}

// Get the actual database type being used
export function getActualDbType() {
  return actualDbType;
}

// Cached raw connection for better-auth compatibility
let rawConnectionInstance = null;
let sqliteMainConnectionInstance = null;
let sqliteDatabaseExclusion = null;
let sqliteConnectionFunctions = null;

function assertDatabaseOpen() {
  if (dbClosePromise) throw new Error('Database is closing or closed');
}

export function installSqliteConnectionFunctions({ functions, release }) {
  assertDatabaseOpen();
  if (actualDbType !== 'sqlite') throw new Error('SQLite connection functions require SQLite');
  if (sqliteConnectionFunctions !== null) throw new Error('SQLite connection functions already have an owner');
  if (!Array.isArray(functions) || functions.length === 0 || typeof release !== 'function'
    || functions.some(definition => {
      if (!definition) return true;
      if (typeof definition.name !== 'string' || !definition.name) return true;
      if (!definition.options) return true;
      if (typeof definition.options !== 'object' || Array.isArray(definition.options)) return true;
      return typeof definition.implementation !== 'function';
    })) throw new TypeError('invalid SQLite connection functions');
  sqliteConnectionFunctions = { functions: Object.freeze([...functions]), release };
  for (const connection of new Set([sqliteMainConnectionInstance, rawConnectionInstance])) {
    if (connection?.open) {
      for (const definition of functions) connection.function(definition.name, definition.options, definition.implementation);
    }
  }
}

let rawConnectionPromise = null;
let guardedRawConnectionInstance = null;

function wrapPostgresClient(client) {
  if (!client) {
    return client;
  }
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args) => {
          const queryConfig = args[0];
          assertRawConnectionSqlAllowed(getRawQuerySqlText(queryConfig), {
            preparedStatementName: queryConfig && typeof queryConfig === 'object' ? queryConfig.name : null
          });
          return target.query(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function createGuardedPostgresPool(pool) {
  return new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args) => {
          const queryConfig = args[0];
          assertRawConnectionSqlAllowed(getRawQuerySqlText(queryConfig), {
            preparedStatementName: queryConfig && typeof queryConfig === 'object' ? queryConfig.name : null
          });
          return target.query(...args);
        };
      }
      if (prop === 'connect') {
        return (...args) => {
          if (typeof args[0] === 'function') {
            const callback = args[0];
            return target.connect((error, client, release) => {
              callback(error, error ? client : wrapPostgresClient(client), release);
            });
          }
          return target.connect(...args).then((client) => wrapPostgresClient(client));
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function createGuardedSqliteStatement(statement, sqlText) {
  return new Proxy(statement, {
    get(target, prop, receiver) {
      if (prop === 'run' || prop === 'get' || prop === 'all' || prop === 'iterate') {
        return (...args) => {
          assertRawConnectionSqlAllowed(sqlText);
          return target[prop](...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function createGuardedSqliteDatabase(sqliteDb) {
  return new Proxy(sqliteDb, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sqlText, ...args) => {
          assertRawConnectionSqlAllowed(sqlText);
          return createGuardedSqliteStatement(target.prepare(sqlText, ...args), sqlText);
        };
      }
      if (prop === 'exec' || prop === 'pragma') {
        return (sqlText, ...args) => {
          assertRawConnectionSqlAllowed(sqlText);
          return target[prop](sqlText, ...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function getGuardedRawConnection(connection) {
  if (!connection) {
    return connection;
  }
  if (guardedRawConnectionInstance) {
    return guardedRawConnectionInstance;
  }
  guardedRawConnectionInstance = actualDbType === 'postgres'
    ? createGuardedPostgresPool(connection)
    : createGuardedSqliteDatabase(connection);
  return guardedRawConnectionInstance;
}

// Export a raw connection for better-auth compatibility
// Better-auth expects a Pool object for PostgreSQL
export async function getRawConnection() {
  if (dbClosePromise) throw new Error('Database is closing or closed');
  if (rawConnectionInstance) {
    return getGuardedRawConnection(rawConnectionInstance);
  }

  if (!rawConnectionPromise) {
    rawConnectionPromise = (async () => {
      await initializeDatabase();
      if (dbClosePromise) throw new Error('Database is closing or closed');
      if (actualDbType === 'sqlite' && !rawConnectionInstance) {
        const sqlitePath = process.env.SQLITE_PATH || './data/database.sqlite';
        rawConnectionInstance = createSqliteDatabase(sqlitePath);
      }
      return getGuardedRawConnection(rawConnectionInstance || dbInstance);
    })().catch(err => {
      rawConnectionPromise = null;
      throw err;
    });
  }

  return rawConnectionPromise;
}

export async function getBetterAuthDatabase() {
  const connection = await getRawConnection();
  return actualDbType === 'postgres'
    ? { dialect: new PostgresDialect({ pool: connection }), type: 'postgres', transaction: false }
    : { dialect: new SqliteDialect({ database: connection }), type: 'sqlite', transaction: false };
}

export function closeDatabase({ abortActive = false } = {}) {
  if (abortActive) {
    databaseAbortRequested = true;
    for (const client of ownedPostgresConnections) abortOwnedPostgresConnection(client);
    if (actualDbType === 'sqlite') {
      for (const connection of new Set([sqliteMainConnectionInstance, rawConnectionInstance])) {
        if (connection?.open) {
          try { connection.close(); } catch (error) { databaseAbortErrors.push(error); }
        }
      }
    }
  }
  if (dbClosePromise) return dbClosePromise;
  dbClosePromise = Promise.resolve().then(async () => {
    const pending = await Promise.allSettled([dbInitPromise, rawConnectionPromise].filter(Boolean));
    const errors = pending.filter(result => result.status === 'rejected').map(result => result.reason);
    const ownedDb = dbInstance;
    if (ownedDb) {
      try { await ownedDb.destroy(); } catch (error) { errors.push(error); }
    }
    if (actualDbType === 'sqlite') {
      for (const connection of new Set([sqliteMainConnectionInstance, rawConnectionInstance])) {
        if (connection?.open) {
          try { connection.close(); } catch (error) { errors.push(error); }
        }
      }
    } else if (rawConnectionInstance && !rawConnectionInstance.ending) {
      try { await rawConnectionInstance.end(); } catch (error) { errors.push(error); }
    }
    if (sqliteConnectionFunctions) {
      try { sqliteConnectionFunctions.release(); } catch (error) { errors.push(error); }
    }
    if (sqliteDatabaseExclusion) {
      try { sqliteDatabaseExclusion.release(); } catch (error) { errors.push(error); }
      sqliteDatabaseExclusion = null;
    }
    const abortResults = (await Promise.all(postgresAbortResults)).flat();
    errors.push(...databaseAbortErrors, ...abortResults.filter(result => result.status === 'rejected').map(result => result.reason));
    dbInstance = null;
    rawConnectionInstance = null;
    sqliteMainConnectionInstance = null;
    sqliteConnectionFunctions = null;
    guardedRawConnectionInstance = null;
    if (errors.length) throw new AggregateError(errors, 'Database shutdown failed');
  });
  return dbClosePromise;
}
