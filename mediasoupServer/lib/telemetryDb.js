
import { filterRoomTelemetryRows } from './conversationAccessService.js';
import { db, isPostgres, sql } from './kyselyDb.js';
import { isoTimestamp, normalizeDate, parseZonedIsoInstant } from './serverDateTime.js';
import { v4 as uuidv4 } from 'uuid';

const TELEMETRY_CLEANUP_MAX_DAYS = 365;
export const TELEMETRY_ACTIVE_SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const TELEMETRY_SESSION_END_STATUSES = new Set(['ended', 'crashed', 'timeout']);

const projectSessionStart = (row) => ({ ...row, started_at: isoTimestamp(row.started_at, 'streamSession.started_at') });
const projectSessionTimes = (row) => ({ ...projectSessionStart(row), ended_at: row.ended_at === null ? null : isoTimestamp(row.ended_at, 'streamSession.ended_at') });
const projectCreatedAt = (label) => (row) => ({ ...row, created_at: isoTimestamp(row.created_at, `${label}.created_at`) });

function createTelemetryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function telemetrySessionExpiredError(cause = undefined) {
  const error = createTelemetryError('TELEMETRY_SESSION_EXPIRED', 'telemetry session exceeded its active lifetime');
  if (cause !== undefined) {
    error.cause = cause;
  }
  return error;
}

function requireCanonicalTelemetryString(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw createTelemetryError('TELEMETRY_AUTHORITY_INVALID', `${label} must be a canonical non-empty string`);
  }
  return value;
}

function normalizeTelemetryAuthority(authority) {
  if (!authority || typeof authority !== 'object' || Array.isArray(authority)) {
    throw createTelemetryError('TELEMETRY_AUTHORITY_INVALID', 'telemetry authority must be an object');
  }
  const fields = ['sessionId', 'userId', 'peerId'];
  const actual = Object.keys(authority).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
    throw createTelemetryError('TELEMETRY_AUTHORITY_INVALID', 'telemetry authority must contain exactly sessionId, userId, and peerId');
  }
  return Object.freeze({
    sessionId: requireCanonicalTelemetryString(authority.sessionId, 'telemetry authority sessionId'),
    userId: requireCanonicalTelemetryString(authority.userId, 'telemetry authority userId'),
    peerId: requireCanonicalTelemetryString(authority.peerId, 'telemetry authority peerId')
  });
}

export function requireActiveTelemetrySession(socket, { sessionId, userId }) {
  const active = normalizeTelemetryAuthority(socket?.activeTelemetrySession);
  if (active.sessionId !== sessionId || active.userId !== userId || active.peerId !== socket.peerId) {
    throw createTelemetryError('TELEMETRY_SESSION_AUTHORITY_MISMATCH', 'telemetry session is not owned by this authenticated socket');
  }
  return active;
}

async function lockTelemetrySession(queryDb, authority) {
  let query = queryDb
    .selectFrom('stream_sessions')
    .select(['id', 'started_at', 'status'])
    .where('id', '=', authority.sessionId)
    .where('user_id', '=', authority.userId)
    .where('peer_id', '=', authority.peerId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  return query.executeTakeFirst();
}

async function lockActiveTelemetrySession(queryDb, authority) {
  const session = await lockTelemetrySession(queryDb, authority);
  if (!session || session.status !== 'active') {
    throw createTelemetryError('TELEMETRY_SESSION_NOT_ACTIVE', 'telemetry session is not active for this authority');
  }
  return session;
}

export async function settleTelemetrySessionLifecycle({ authority, now = new Date() }) {
  const normalizedAuthority = normalizeTelemetryAuthority(authority);
  const nowDate = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(nowDate.getTime())) {
    throw createTelemetryError('TELEMETRY_SESSION_TIMESTAMP_INVALID', 'telemetry lifecycle timestamp is invalid');
  }
  return db().transaction().execute(async (trx) => {
    const session = await lockTelemetrySession(trx, normalizedAuthority);
    if (!session) {
      throw createTelemetryError('TELEMETRY_SESSION_NOT_ACTIVE', 'telemetry session is not active for this authority');
    }
    if (session.status !== 'active') {
      return session.status;
    }
    if (normalizeDate(session.started_at, 'streamSession.startedAt').getTime() > nowDate.getTime() - TELEMETRY_ACTIVE_SESSION_MAX_AGE_MS) {
      return 'active';
    }
    const durationSeconds = Math.max(0, Math.floor((nowDate.getTime() - normalizeDate(session.started_at, 'streamSession.startedAt').getTime()) / 1000));
    const result = await trx
      .updateTable('stream_sessions')
      .set({ status: 'timeout', ended_at: nowDate, duration_seconds: durationSeconds })
      .where('id', '=', normalizedAuthority.sessionId)
      .where('user_id', '=', normalizedAuthority.userId)
      .where('peer_id', '=', normalizedAuthority.peerId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      throw createTelemetryError('TELEMETRY_SESSION_END_RACE', 'telemetry expiry lost its active-session race');
    }
    return 'timeout';
  });
}

// ============================================================================
// Type Conversion Helpers
// ============================================================================

// Helper to safely convert to integer (for database integer columns)
function toInt(val) {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return isNaN(num) ? null : Math.round(num);
}

// Helper to safely convert to float (for database real columns)
function toFloat(val) {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return isNaN(num) ? null : num;
}

// ============================================================================
// Session Management
// ============================================================================

/**
 * Creates a new stream session when screen sharing starts
 * @param {Object} params Session parameters
 * @returns {Promise<Object>} Created session with ID
 */
export async function createSession({
  authority,
  data
}) {
  const normalizedAuthority = normalizeTelemetryAuthority(authority);
  const sessionData = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  const id = normalizedAuthority.sessionId;

  const insertData = {
    id,
    user_id: normalizedAuthority.userId,
    room_id: sessionData.roomId || null,
    peer_id: normalizedAuthority.peerId,
    producer_id: null,
    status: 'active',
    client_version: sessionData.clientVersion || null,
    os_platform: sessionData.osPlatform || null,
    os_version: null,
    gpu_vendor: null,
    gpu_renderer: null,
    browser_name: null,
    browser_version: null,
    capture_resolution: sessionData.captureResolution || null,
    capture_fps: toInt(sessionData.captureFps ?? null),
    encoder_type: sessionData.encoderType || null,
    bitrate_target: null,
    total_fragments: 0,
    total_bytes: 0,
    total_hitches: 0,
    max_hitch_duration_ms: 0,
    viewer_count_peak: 0
  };

  await db()
    .insertInto('stream_sessions')
    .values(insertData)
    .execute();

  return { id, ...insertData, authority: normalizedAuthority };
}

/**
 * Ends a streaming session
 * @param {string} sessionId Session UUID
 * @param {string} status End status: 'ended', 'crashed', 'timeout'
 */
export async function endSession({ authority, status = 'ended' }) {
  const normalizedAuthority = normalizeTelemetryAuthority(authority);
  if (!TELEMETRY_SESSION_END_STATUSES.has(status)) {
    throw createTelemetryError('TELEMETRY_SESSION_STATUS_INVALID', 'telemetry session end status is invalid');
  }
  return db().transaction().execute(async (trx) => {
    const session = await lockTelemetrySession(trx, normalizedAuthority);
    if (!session) {
      throw createTelemetryError('TELEMETRY_SESSION_NOT_ACTIVE', 'telemetry session is not active for this authority');
    }
    if (session.status === 'timeout') {
      return { sessionId: normalizedAuthority.sessionId, status: 'timeout', durationSeconds: null };
    }
    if (session.status !== 'active') {
      throw createTelemetryError('TELEMETRY_SESSION_NOT_ACTIVE', 'telemetry session is not active for this authority');
    }
    const now = new Date();
    const durationSeconds = Math.max(0, Math.floor((now.getTime() - normalizeDate(session.started_at, 'streamSession.startedAt').getTime()) / 1000));
    const result = await trx
      .updateTable('stream_sessions')
      .set({
        status,
        ended_at: now,
        duration_seconds: durationSeconds
      })
      .where('id', '=', normalizedAuthority.sessionId)
      .where('user_id', '=', normalizedAuthority.userId)
      .where('peer_id', '=', normalizedAuthority.peerId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      throw createTelemetryError('TELEMETRY_SESSION_END_RACE', 'telemetry session end lost its active-session race');
    }
    return { sessionId: normalizedAuthority.sessionId, status, durationSeconds };
  });
}

/**
 * Marks every 'active' session as timed out. Sessions are owned by live
 * sockets, so after a server boot any row still marked active is an orphan
 * (the owning socket no longer exists). Called once at server startup.
 * @returns {Promise<number>} Number of sessions swept
 */
export async function endOrphanedActiveSessions() {
  const now = new Date();
  const result = await db()
    .updateTable('stream_sessions')
    .set({
      status: 'timeout',
      ended_at: now
    })
    .where('status', '=', 'active')
    .executeTakeFirst();

  return Number(result?.numUpdatedRows ?? 0);
}

export async function getVisibleTelemetryRoomIds(viewerId) {
  const rooms = await db().selectFrom('stream_sessions').select('room_id').distinct().execute();
  const visible = await filterRoomTelemetryRows(viewerId, rooms, 'room_id');
  return visible.map(room => room.room_id);
}

function inVisibleRooms(query, field, roomIds) {
  return roomIds.length ? query.where(field, 'in', roomIds) : query.where(sql`false`);
}

/**
 * Get active sessions (for monitoring dashboard)
 * @param {number} limit Max sessions to return
 * @returns {Promise<Array>} Active sessions
 */
export async function getActiveSessions(roomIds, limit = 100) {
  const rows = await db()
    .selectFrom('stream_sessions as s')
    .leftJoin('user as u', 'u.id', 's.user_id')
    .leftJoin('rooms as r', 'r.id', 's.room_id')
    .select([
      's.id',
      's.peer_id',
      's.room_id',
      's.status',
      's.started_at',
      's.total_hitches',
      's.avg_frame_rate',
      's.viewer_count_peak',
      'u.name as user_name',
      'r.name as room_name'
    ])
    .$call(query => inVisibleRooms(query, 's.room_id', roomIds))
    .where('s.status', '=', 'active')
    .orderBy('s.started_at', 'desc')
    .limit(limit)
    .execute();
  return rows.map(projectSessionStart);
}

/**
 * Get session by ID with full details
 * @param {string} sessionId Session UUID
 * @returns {Promise<Object|null>} Session details
 */
export async function getSession(sessionId) {
  const row = await db()
    .selectFrom('stream_sessions as s')
    .leftJoin('user as u', 'u.id', 's.user_id')
    .leftJoin('rooms as r', 'r.id', 's.room_id')
    .selectAll('s')
    .select(['u.name as user_name', 'u.email as user_email', 'r.name as room_name'])
    .where('s.id', '=', sessionId)
    .executeTakeFirst();
  return row === undefined ? null : projectSessionTimes(row);
}

// ============================================================================
// Event Recording
// ============================================================================

/**
 * Records a telemetry event (hitch, gap, overflow, etc.)
 * @param {Object} event Event data
 */
export async function recordEvent({
  authority,
  data
}) {
  const normalizedAuthority = normalizeTelemetryAuthority(authority);
  const {
    sessionId,
    eventType,
    severity = 'info',
    component,
    durationMs = null,
    sequenceGap = null,
    queueDepth = null,
    bufferedAmount = null,
    cpuPercent = null,
    memoryPercent = null,
    gpuPercent = null,
    networkRttMs = null,
    packetLossPercent = null,
    metadata = {}
  } = data;
  if (sessionId !== normalizedAuthority.sessionId) {
    throw createTelemetryError('TELEMETRY_SESSION_AUTHORITY_MISMATCH', 'telemetry event sessionId does not match its authority');
  }
  const insertData = {
    session_id: sessionId,
    event_type: eventType,
    severity,
    component,
    // Integer columns
    duration_ms: toInt(durationMs),
    sequence_gap: toInt(sequenceGap),
    queue_depth: toInt(queueDepth),
    buffered_amount: bufferedAmount === null ? null : BigInt(Math.round(Number(bufferedAmount))),
    network_rtt_ms: toInt(networkRttMs),
    // Real (float) columns
    cpu_percent: toFloat(cpuPercent),
    memory_percent: toFloat(memoryPercent),
    gpu_percent: toFloat(gpuPercent),
    packet_loss_percent: toFloat(packetLossPercent),
    metadata: JSON.stringify(metadata)
  };

  await db().transaction().execute(async (trx) => {
    await lockActiveTelemetrySession(trx, normalizedAuthority);
    await trx.insertInto('stream_telemetry_events').values(insertData).execute();
    if (eventType === 'hitch' && durationMs) {
      const result = await trx
        .updateTable('stream_sessions')
        .set((eb) => ({
          total_hitches: eb('total_hitches', '+', 1),
          max_hitch_duration_ms: eb.case()
            .when('max_hitch_duration_ms', '<', durationMs)
            .then(durationMs)
            .else(eb.ref('max_hitch_duration_ms'))
            .end()
        }))
        .where('id', '=', normalizedAuthority.sessionId)
        .where('user_id', '=', normalizedAuthority.userId)
        .where('peer_id', '=', normalizedAuthority.peerId)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) !== 1) {
        throw createTelemetryError('TELEMETRY_SESSION_EVENT_RACE', 'telemetry hitch update lost its active-session race');
      }
    }
  });
}

/**
 * Get events for a session
 * @param {string} sessionId Session UUID
 * @param {Object} options Query options
 * @returns {Promise<Array>} Events
 */
export async function getSessionEvents(sessionId, { limit = 1000, offset = 0, severity = null, eventType = null } = {}) {
  let query = db()
    .selectFrom('stream_telemetry_events')
    .selectAll()
    .where('session_id', '=', sessionId);

  if (severity) {
    query = query.where('severity', '=', severity);
  }
  if (eventType) {
    query = query.where('event_type', '=', eventType);
  }

  const rows = await query
    .orderBy('created_at', 'desc')
    .limit(limit)
    .offset(offset)
    .execute();
  return rows.map(projectCreatedAt('streamTelemetryEvent'));
}

// ============================================================================
// Snapshot Recording (Batched Health Data)
// ============================================================================

/**
 * Records a health snapshot
 * @param {Object} snapshot Snapshot data
 */
export async function recordSnapshot({
  authority,
  data
}) {
  const normalizedAuthority = normalizeTelemetryAuthority(authority);
  const {
    sessionId,
    component,
    sequence,
    frameIntervalAvgMs = null,
    frameIntervalMaxMs = null,
    encodeLatencyAvgMs = null,
    bridgeLatencyAvgMs = null,
    deliveryLatencyAvgMs = null,
    tsfnQueueDepth = null,
    tsfnQueuePercent = null,
    decoderQueueSize = null,
    fragmentQueueSize = null,
    bufferedAmount = null,
    fragmentRate = null,
    frameRate = null,
    bitrate = null,
    cpuPercent = null,
    memoryMb = null,
    gpuPercent = null,
    rttMs = null,
    packetLossPercent = null,
    jitterMs = null,
    availableBandwidthMbps = null,
    healthScore = null
  } = data;
  if (sessionId !== normalizedAuthority.sessionId) {
    throw createTelemetryError('TELEMETRY_SESSION_AUTHORITY_MISMATCH', 'telemetry snapshot sessionId does not match its authority');
  }
  const insertData = {
    session_id: sessionId,
    component,
    sequence: toInt(sequence),
    // Real (float) columns
    frame_interval_avg_ms: toFloat(frameIntervalAvgMs),
    frame_interval_max_ms: toFloat(frameIntervalMaxMs),
    encode_latency_avg_ms: toFloat(encodeLatencyAvgMs),
    bridge_latency_avg_ms: toFloat(bridgeLatencyAvgMs),
    delivery_latency_avg_ms: toFloat(deliveryLatencyAvgMs),
    tsfn_queue_percent: toFloat(tsfnQueuePercent),
    fragment_rate: toFloat(fragmentRate),
    frame_rate: toFloat(frameRate),
    cpu_percent: toFloat(cpuPercent),
    memory_mb: toFloat(memoryMb),
    gpu_percent: toFloat(gpuPercent),
    packet_loss_percent: toFloat(packetLossPercent),
    jitter_ms: toFloat(jitterMs),
    available_bandwidth_mbps: toFloat(availableBandwidthMbps),
    // Integer columns
    tsfn_queue_depth: toInt(tsfnQueueDepth),
    decoder_queue_size: toInt(decoderQueueSize),
    fragment_queue_size: toInt(fragmentQueueSize),
    buffered_amount: bufferedAmount === null ? null : BigInt(Math.round(Number(bufferedAmount))),
    bitrate: toInt(bitrate),
    rtt_ms: toInt(rttMs),
    health_score: toInt(healthScore)
  };

  await db().transaction().execute(async (trx) => {
    await lockActiveTelemetrySession(trx, normalizedAuthority);
    await trx.insertInto('stream_telemetry_snapshots').values(insertData).execute();
  });
}

/**
 * Get snapshots for a session
 * @param {string} sessionId Session UUID
 * @param {Object} options Query options
 * @returns {Promise<Array>} Snapshots
 */
export async function getSessionSnapshots(sessionId, { limit = 1000, offset = 0, component = null } = {}) {
  let query = db()
    .selectFrom('stream_telemetry_snapshots')
    .selectAll()
    .where('session_id', '=', sessionId);

  if (component) {
    query = query.where('component', '=', component);
  }

  const rows = await query
    .orderBy('created_at', 'desc')
    .limit(limit)
    .offset(offset)
    .execute();
  return rows.map(projectCreatedAt('streamTelemetrySnapshot'));
}

// ============================================================================
// Summary Generation (Aggregations)
// ============================================================================

/**
 * Generates hourly summary from snapshots and events
 * Should be called periodically (e.g., every hour via cron)
 * @param {string} sessionId Session UUID
 * @param {Date} hourStart Start of the hour to summarize
 */
export async function generateHourlySummary(sessionId, hourStart) {
  const rangeStart = normalizeDate(hourStart, 'telemetry hourStart');
  const rangeEnd = new Date(rangeStart.getTime() + 60 * 60 * 1000);

  // Get snapshots for this hour
  const snapshots = await db()
    .selectFrom('stream_telemetry_snapshots')
    .select([
      db().fn.count('id').as('count'),
      db().fn.avg('health_score').as('health_avg'),
      db().fn.min('health_score').as('health_min'),
      db().fn.avg('frame_rate').as('frame_rate_avg'),
      db().fn.min('frame_rate').as('frame_rate_min'),
      db().fn.avg('cpu_percent').as('cpu_avg'),
      db().fn.max('cpu_percent').as('cpu_max'),
      db().fn.avg('memory_mb').as('memory_avg'),
      db().fn.max('memory_mb').as('memory_max'),
      db().fn.avg('rtt_ms').as('rtt_avg'),
      db().fn.max('rtt_ms').as('rtt_max'),
      db().fn.avg('packet_loss_percent').as('packet_loss_avg'),
      db().fn.max('packet_loss_percent').as('packet_loss_max')
    ])
    .where('session_id', '=', sessionId)
    .where('created_at', '>=', rangeStart)
    .where('created_at', '<', rangeEnd)
    .executeTakeFirst();

  // Get events for this hour
  const events = await db()
    .selectFrom('stream_telemetry_events')
    .select([
      'event_type',
      db().fn.count('id').as('count'),
      db().fn.avg('duration_ms').as('duration_avg'),
      db().fn.max('duration_ms').as('duration_max')
    ])
    .where('session_id', '=', sessionId)
    .where('created_at', '>=', rangeStart)
    .where('created_at', '<', rangeEnd)
    .groupBy('event_type')
    .execute();

  // Build issue breakdown
  const issueBreakdown = {};
  let hitchCount = 0;
  let criticalCount = 0;
  let hitchDurationAvg = 0;
  let hitchDurationMax = 0;
  let primaryIssue = null;
  let maxIssueCount = 0;

  for (const event of events) {
    issueBreakdown[event.event_type] = parseInt(event.count);
    if (event.event_type === 'hitch') {
      hitchCount = parseInt(event.count);
      hitchDurationAvg = parseFloat(event.duration_avg) || 0;
      hitchDurationMax = parseInt(event.duration_max) || 0;
    }
    if (parseInt(event.count) > maxIssueCount) {
      maxIssueCount = parseInt(event.count);
      primaryIssue = event.event_type;
    }
  }

  // Get critical event count
  const criticalResult = await db()
    .selectFrom('stream_telemetry_events')
    .select(db().fn.count('id').as('count'))
    .where('session_id', '=', sessionId)
    .where('severity', '=', 'critical')
    .where('created_at', '>=', rangeStart)
    .where('created_at', '<', rangeEnd)
    .executeTakeFirst();

  criticalCount = parseInt(criticalResult?.count || 0);

  // Insert summary
  const summaryData = {
    session_id: sessionId,
    hour_bucket: rangeStart,
    snapshot_count: parseInt(snapshots?.count || 0),
    hitch_count: hitchCount,
    critical_event_count: criticalCount,
    health_score_avg: parseFloat(snapshots?.health_avg) || null,
    health_score_min: parseInt(snapshots?.health_min) || null,
    frame_rate_avg: parseFloat(snapshots?.frame_rate_avg) || null,
    frame_rate_min: parseFloat(snapshots?.frame_rate_min) || null,
    hitch_duration_avg_ms: hitchDurationAvg || null,
    hitch_duration_max_ms: hitchDurationMax || null,
    cpu_avg: parseFloat(snapshots?.cpu_avg) || null,
    cpu_max: parseFloat(snapshots?.cpu_max) || null,
    memory_avg_mb: parseFloat(snapshots?.memory_avg) || null,
    memory_max_mb: parseFloat(snapshots?.memory_max) || null,
    rtt_avg_ms: parseFloat(snapshots?.rtt_avg) || null,
    rtt_max_ms: parseInt(snapshots?.rtt_max) || null,
    packet_loss_avg: parseFloat(snapshots?.packet_loss_avg) || null,
    packet_loss_max: parseFloat(snapshots?.packet_loss_max) || null,
    primary_issue_type: primaryIssue,
    issue_breakdown: JSON.stringify(issueBreakdown)
  };

  await db()
    .insertInto('stream_telemetry_summaries')
    .values(summaryData)
    .execute();

  console.log('📊 Generated hourly telemetry summary');
}

// ============================================================================
// Querying & Analysis
// ============================================================================

/**
 * Get sessions with filtering and pagination
 * @param {Object} options Query options
 * @returns {Promise<Object>} { sessions, total }
 */
export async function getSessions({
  visibleRoomIds,
  limit = 50,
  offset = 0,
  userId = null,
  roomId = null,
  status = null,
  startDate = null,
  endDate = null,
  minHitches = null
} = {}) {
  // Count query
  let countQuery = db()
    .selectFrom('stream_sessions')
    .select(db().fn.count('id').as('total'));

  // Data query
  let dataQuery = db()
    .selectFrom('stream_sessions as s')
    .leftJoin('user as u', 'u.id', 's.user_id')
    .leftJoin('rooms as r', 'r.id', 's.room_id')
    .select([
      's.id',
      's.user_id',
      's.room_id',
      's.peer_id',
      's.status',
      's.capture_resolution',
      's.capture_fps',
      's.encoder_type',
      's.total_fragments',
      's.total_hitches',
      's.max_hitch_duration_ms',
      's.avg_frame_rate',
      's.viewer_count_peak',
      's.started_at',
      's.ended_at',
      's.duration_seconds',
      'u.name as user_name',
      'r.name as room_name'
    ]);

  // Apply filters
  if (userId) {
    countQuery = countQuery.where('user_id', '=', userId);
    dataQuery = dataQuery.where('s.user_id', '=', userId);
  }
  if (roomId) {
    countQuery = countQuery.where('room_id', '=', roomId);
    dataQuery = dataQuery.where('s.room_id', '=', roomId);
  }
  if (status) {
    countQuery = countQuery.where('status', '=', status);
    dataQuery = dataQuery.where('s.status', '=', status);
  }
  if (startDate) {
    const normalizedStartDate = parseZonedIsoInstant(startDate, 'telemetry startDate');
    countQuery = countQuery.where('started_at', '>=', normalizedStartDate);
    dataQuery = dataQuery.where('s.started_at', '>=', normalizedStartDate);
  }
  if (endDate) {
    const normalizedEndDate = parseZonedIsoInstant(endDate, 'telemetry endDate');
    countQuery = countQuery.where('started_at', '<=', normalizedEndDate);
    dataQuery = dataQuery.where('s.started_at', '<=', normalizedEndDate);
  }
  if (minHitches !== null) {
    countQuery = countQuery.where('total_hitches', '>=', minHitches);
    dataQuery = dataQuery.where('s.total_hitches', '>=', minHitches);
  }

  const [countResult, sessions] = await Promise.all([
    inVisibleRooms(countQuery, 'room_id', visibleRoomIds).executeTakeFirst(),
    inVisibleRooms(dataQuery, 's.room_id', visibleRoomIds).orderBy('s.started_at', 'desc').limit(limit).offset(offset).execute()
  ]);

  return {
    sessions: sessions.map(projectSessionTimes),
    total: parseInt(countResult?.total || 0)
  };
}

export async function getAggregateStats({ visibleRoomIds, startDate = null, endDate = null } = {}) {
  const normalizedStartDate = startDate === null ? null : parseZonedIsoInstant(startDate, 'telemetry startDate');
  const normalizedEndDate = endDate === null ? null : parseZonedIsoInstant(endDate, 'telemetry endDate');
  let query = db()
    .selectFrom('stream_sessions')
    .select([
      db().fn.count('id').as('total_sessions'),
      db().fn.sum('total_hitches').as('total_hitches'),
      db().fn.avg('total_hitches').as('avg_hitches_per_session'),
      db().fn.avg('max_hitch_duration_ms').as('avg_max_hitch_duration'),
      db().fn.avg('avg_frame_rate').as('avg_frame_rate'),
      db().fn.sum('duration_seconds').as('total_stream_seconds'),
      db().fn.avg('duration_seconds').as('avg_session_duration')
    ]);

  if (normalizedStartDate) query = query.where('started_at', '>=', normalizedStartDate);
  if (normalizedEndDate) query = query.where('started_at', '<=', normalizedEndDate);

  const stats = await inVisibleRooms(query, 'room_id', visibleRoomIds).executeTakeFirst();

  // Get event type breakdown
  let eventQuery = db()
    .selectFrom('stream_telemetry_events as e')
    .innerJoin('stream_sessions as s', 's.id', 'e.session_id')
    .select([
      'e.event_type',
      db().fn.count('e.id').as('count')
    ])
    .groupBy('e.event_type');

  if (normalizedStartDate) eventQuery = eventQuery.where('s.started_at', '>=', normalizedStartDate);
  if (normalizedEndDate) eventQuery = eventQuery.where('s.started_at', '<=', normalizedEndDate);

  const eventBreakdown = await inVisibleRooms(eventQuery, 's.room_id', visibleRoomIds).execute();

  // Get environment breakdown
  let envQuery = db()
    .selectFrom('stream_sessions')
    .select([
      'os_platform',
      'encoder_type',
      db().fn.count('id').as('count'),
      db().fn.avg('total_hitches').as('avg_hitches')
    ])
    .groupBy(['os_platform', 'encoder_type']);

  if (normalizedStartDate) envQuery = envQuery.where('started_at', '>=', normalizedStartDate);
  if (normalizedEndDate) envQuery = envQuery.where('started_at', '<=', normalizedEndDate);

  const envBreakdown = await inVisibleRooms(envQuery, 'room_id', visibleRoomIds).execute();

  return {
    sessions: {
      total: parseInt(stats?.total_sessions || 0),
      totalStreamSeconds: parseInt(stats?.total_stream_seconds || 0),
      avgDurationSeconds: parseFloat(stats?.avg_session_duration) || 0
    },
    hitches: {
      total: parseInt(stats?.total_hitches || 0),
      avgPerSession: parseFloat(stats?.avg_hitches_per_session) || 0,
      avgMaxDurationMs: parseFloat(stats?.avg_max_hitch_duration) || 0
    },
    performance: {
      avgFrameRate: parseFloat(stats?.avg_frame_rate) || 0
    },
    eventBreakdown: eventBreakdown.reduce((acc, e) => {
      acc[e.event_type] = parseInt(e.count);
      return acc;
    }, {}),
    environmentBreakdown: envBreakdown
  };
}

// ============================================================================
// Cleanup & Retention
// ============================================================================

 export function normalizeTelemetryCleanupBody(value) {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw createTelemetryError('TELEMETRY_CLEANUP_VALIDATION_FAILED', 'telemetry cleanup body must be an object');
  }
  const body = value;
  const unexpected = Object.keys(body).filter((field) => field !== 'daysToKeep');
  if (unexpected.length > 0) {
    throw createTelemetryError('TELEMETRY_CLEANUP_VALIDATION_FAILED', `telemetry cleanup body contains unsupported field(s): ${unexpected.join(', ')}`);
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'daysToKeep')) {
    throw createTelemetryError('TELEMETRY_CLEANUP_VALIDATION_FAILED', 'daysToKeep is required');
  }
  const daysToKeep = body.daysToKeep;
  if (!Number.isSafeInteger(daysToKeep) || daysToKeep < 1 || daysToKeep > TELEMETRY_CLEANUP_MAX_DAYS) {
    throw createTelemetryError('TELEMETRY_CLEANUP_VALIDATION_FAILED', `daysToKeep must be a safe integer from 1 through ${TELEMETRY_CLEANUP_MAX_DAYS}`);
  }
  return Object.freeze({ daysToKeep });
}

const TELEMETRY_CLEANUP_BATCH_SIZE = 5000;

function emptyCleanupCounts() {
  return { sessions: 0, events: 0, snapshots: 0, summaries: 0, timedOutSessions: 0 };
}

async function deleteTelemetrySessions(trx, sessionIds) {
  const deleteChildren = async (tableName) => {
    const result = await trx.deleteFrom(tableName).where('session_id', 'in', sessionIds).executeTakeFirstOrThrow();
    return Number(result.numDeletedRows);
  };
  const snapshots = await deleteChildren('stream_telemetry_snapshots');
  const events = await deleteChildren('stream_telemetry_events');
  const summaries = await deleteChildren('stream_telemetry_summaries');
  const result = await trx.deleteFrom('stream_sessions')
    .where('id', 'in', sessionIds)
    .where('status', '!=', 'active')
    .executeTakeFirstOrThrow();
  const sessions = Number(result.numDeletedRows);
  if (sessions !== sessionIds.length) {
    throw createTelemetryError('TELEMETRY_CLEANUP_SESSION_COUNT_MISMATCH', 'telemetry cleanup candidate and deletion counts diverged');
  }
  return { sessions, events, snapshots, summaries };
}

export async function cleanOldTelemetry({ daysToKeep, actorId }) {
  if (!Number.isSafeInteger(daysToKeep) || daysToKeep < 1 || daysToKeep > TELEMETRY_CLEANUP_MAX_DAYS) {
    throw createTelemetryError('TELEMETRY_CLEANUP_VALIDATION_FAILED', `daysToKeep must be a safe integer from 1 through ${TELEMETRY_CLEANUP_MAX_DAYS}`);
  }
  const normalizedActorId = actorId === null
    ? null
    : requireCanonicalTelemetryString(actorId, 'telemetry cleanup actorId');
  const visibleRoomIds = actorId === null ? null : await getVisibleTelemetryRoomIds(normalizedActorId);
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
  return db().transaction().execute(async (trx) => {
    const activeCutoff = new Date(Date.now() - TELEMETRY_ACTIVE_SESSION_MAX_AGE_MS);
    const timedOut = await trx
      .updateTable('stream_sessions')
      .$if(visibleRoomIds !== null, query => inVisibleRooms(query, 'room_id', visibleRoomIds))
      .set({
        status: 'timeout',
        ended_at: new Date()
      })
      .where('status', '=', 'active')
      .where('started_at', '<=', activeCutoff)
      .returning('room_id')
      .execute();
    const eligible = trx.selectFrom('stream_sessions')
      .$if(visibleRoomIds !== null, query => inVisibleRooms(query, 'room_id', visibleRoomIds))
      .where('started_at', '<', cutoffDate)
      .where('status', '!=', 'active');
    let candidates = eligible.select(['id', 'room_id']).orderBy('id', 'asc').limit(TELEMETRY_CLEANUP_BATCH_SIZE);
    if (isPostgres()) candidates = candidates.forUpdate();
    const sessions = await candidates.execute();
    const countsByRoom = new Map();
    for (const [roomId, rows] of Map.groupBy(sessions, row => row.room_id)) {
      const counts = await deleteTelemetrySessions(trx, rows.map(row => row.id));
      countsByRoom.set(roomId, { ...counts, timedOutSessions: 0 });
    }
    for (const { room_id } of timedOut) {
      if (!countsByRoom.has(room_id)) countsByRoom.set(room_id, emptyCleanupCounts());
      countsByRoom.get(room_id).timedOutSessions += 1;
    }

    const hasMore = sessions.length === TELEMETRY_CLEANUP_BATCH_SIZE;
    const remaining = hasMore ? await eligible.select('room_id').distinct().execute() : [];
    const remainingRoomIds = new Set(remaining.map(row => row.room_id));
    const deleted = emptyCleanupCounts();
    if (!countsByRoom.size) countsByRoom.set(null, emptyCleanupCounts());
    for (const [roomId, roomDeleted] of countsByRoom) {
      for (const key of Object.keys(deleted)) deleted[key] += roomDeleted[key];
      await trx.insertInto('audit_logs').values({
        id: uuidv4(),
        actor_id: normalizedActorId,
        actor_kind: normalizedActorId === null ? 'none' : 'account',
        action: 'TELEMETRY_CLEANUP',
        target_type: 'telemetry',
        target_id: roomId ?? 'system',
        data: JSON.stringify({ roomId, daysToKeep, deleted: roomDeleted, hasMore: remainingRoomIds.has(roomId) })
      }).execute();
    }
    return { deleted, hasMore };
  });
}

export async function getTelemetryRoomStats() {
  const childCounts = query => query
    .innerJoin('stream_sessions as s', 's.id', 'child.session_id')
    .select(['s.room_id', db().fn.countAll().as('count')]).groupBy('s.room_id').execute();
  const [rooms, events, snapshots, summaries] = await Promise.all([
    db().selectFrom('stream_sessions').groupBy('room_id').select(eb => [
      'room_id',
      eb.fn.countAll().as('sessions'),
      eb.fn.countAll().filterWhere('status', '=', 'active').as('activeSessions'),
      eb.fn.count('avg_frame_rate').as('frameRateCount'),
      eb.fn.sum('avg_frame_rate').as('frameRateSum'),
      eb.fn.sum('total_hitches').as('totalHitches'),
      eb.fn.sum('duration_seconds').as('totalStreamSeconds')
    ]).execute(),
    childCounts(db().selectFrom('stream_telemetry_events as child')),
    childCounts(db().selectFrom('stream_telemetry_snapshots as child')),
    childCounts(db().selectFrom('stream_telemetry_summaries as child'))
  ]);
  const countsByRoom = rows => new Map(rows.map(row => [row.room_id, Number(row.count)]));
  const eventCounts = countsByRoom(events);
  const snapshotCounts = countsByRoom(snapshots);
  const summaryCounts = countsByRoom(summaries);
  return rooms.map(room => ({
    ...room,
    events: eventCounts.get(room.room_id) ?? 0,
    snapshots: snapshotCounts.get(room.room_id) ?? 0,
    summaries: summaryCounts.get(room.room_id) ?? 0
  }));
}

export function sumTelemetryRoomStats(rooms) {
  const totals = {
    sessions: 0, events: 0, snapshots: 0, summaries: 0, activeSessions: 0,
    frameRateCount: 0, frameRateSum: 0, totalHitches: 0, totalStreamSeconds: 0
  };
  for (const room of rooms) {
    for (const field of Object.keys(totals)) totals[field] += Number(room[field]);
  }
  return totals;
}

export default {
  // Sessions
  createSession,
  endSession,
  endOrphanedActiveSessions,
  getSession,
  getSessions,
  getActiveSessions,
  // Events
  recordEvent,
  getSessionEvents,
  // Snapshots
  recordSnapshot,
  getSessionSnapshots,
  // Summaries
  generateHourlySummary,
  // Analysis
  getAggregateStats,
  // Cleanup
  cleanOldTelemetry,
  getTelemetryRoomStats
};
