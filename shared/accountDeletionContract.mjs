import { parseUuidId, parseBetterAuthId } from './idFamilyContract.mjs';
export const ACCOUNT_ACCESS_MODES = Object.freeze([
  'normal',
  'account_deletion_cleanup',
  'denied'
]);

export const ACCOUNT_DELETION_TASK_ACTIONS = Object.freeze([
  'owner_transfer',
  'member_remove',
  'external_join_handoff',
  'signed_room_purge'
]);

export const ACCOUNT_DELETION_TASK_STATES = Object.freeze(['pending', 'completed']);
export const ACCOUNT_DELETION_JOB_STATES = Object.freeze(['pending', 'completed']);

export const ACCOUNT_DELETION_TASK_FIELDS = Object.freeze([
  'taskId',
  'jobId',
  'roomId',
  'assignedUserId',
  'action',
  'state',
  'details',
  'createdAt',
  'updatedAt',
  'completedAt'
]);

export const ACCOUNT_DELETION_JOB_FIELDS = Object.freeze([
  'jobId',
  'userId',
  'state',
  'createdAt',
  'updatedAt',
  'completedAt',
  'roomTasks'
]);

export const LIST_ACCOUNT_DELETION_TASKS_REQUEST_FIELDS = Object.freeze([]);
export const LIST_ACCOUNT_DELETION_TASKS_RESPONSE_FIELDS = Object.freeze(['tasks']);

const TASK_DETAIL_FIELDS = Object.freeze({
  owner_transfer: Object.freeze(['targetUserId', 'successorUserId', 'roomName']),
  member_remove: Object.freeze(['targetUserId', 'dependsOnAction', 'removalKind', 'roomName']),
  external_join_handoff: Object.freeze([
    'targetUserId',
    'roomName',
    'previousPublisherDeviceId',
    'dependsOnAction'
  ]),
  signed_room_purge: Object.freeze(['targetUserId', 'roomName'])
});

function assertExactObject(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const expected = [...fields].sort();
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
    throw new TypeError(`${label} must contain exactly ${expected.join(', ')}`);
  }
  return value;
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function requireNullableString(value, label) {
  return value === null ? null : requireString(value, label);
}

export function assertAccountAccessMode(value) {
  if (!ACCOUNT_ACCESS_MODES.includes(value)) {
    throw new TypeError('accountAccessMode is invalid');
  }
  return value;
}

export function assertAccountDeletionTaskDTO(value, label = 'AccountDeletionTaskDTO') {
  const task = assertExactObject(value, ACCOUNT_DELETION_TASK_FIELDS, label);
  const action = requireString(task.action, `${label}.action`);
  if (!ACCOUNT_DELETION_TASK_ACTIONS.includes(action)) {
    throw new TypeError(`${label}.action is invalid`);
  }
  const state = requireString(task.state, `${label}.state`);
  if (!ACCOUNT_DELETION_TASK_STATES.includes(state)) {
    throw new TypeError(`${label}.state is invalid`);
  }
  const details = assertExactObject(task.details, TASK_DETAIL_FIELDS[action], `${label}.details`);
  if (Object.hasOwn(details, 'targetUserId')) parseBetterAuthId(details.targetUserId, `${label}.details.targetUserId`);
  if (Object.hasOwn(details, 'successorUserId')) parseBetterAuthId(details.successorUserId, `${label}.details.successorUserId`);
  if (Object.hasOwn(details, 'previousPublisherDeviceId') && details.previousPublisherDeviceId !== null) parseUuidId(details.previousPublisherDeviceId, `${label}.details.previousPublisherDeviceId`);
  for (const [field, detail] of Object.entries(details)) {
    if (field === 'dependsOnAction') {
      if (detail !== null && detail !== 'owner_transfer') {
        throw new TypeError(`${label}.details.dependsOnAction is invalid`);
      }
    } else if (field === 'removalKind') {
      if (!['private_member', 'departed_devices'].includes(detail)) {
        throw new TypeError(`${label}.details.removalKind is invalid`);
      }
    } else {
      requireString(detail, `${label}.details.${field}`);
    }
  }
  parseUuidId(task.taskId, `${label}.taskId`);
  parseUuidId(task.jobId, `${label}.jobId`);
  parseUuidId(task.roomId, `${label}.roomId`);
  if (task.assignedUserId !== null) parseBetterAuthId(task.assignedUserId, `${label}.assignedUserId`);
  requireString(task.createdAt, `${label}.createdAt`);
  requireString(task.updatedAt, `${label}.updatedAt`);
  requireNullableString(task.completedAt, `${label}.completedAt`);
  return task;
}

export function assertAccountDeletionJobDTO(value, label = 'AccountDeletionJobDTO') {
  const job = assertExactObject(value, ACCOUNT_DELETION_JOB_FIELDS, label);
  parseUuidId(job.jobId, `${label}.jobId`);
  parseBetterAuthId(job.userId, `${label}.userId`);
  if (!ACCOUNT_DELETION_JOB_STATES.includes(job.state)) {
    throw new TypeError(`${label}.state is invalid`);
  }
  requireString(job.createdAt, `${label}.createdAt`);
  requireString(job.updatedAt, `${label}.updatedAt`);
  requireNullableString(job.completedAt, `${label}.completedAt`);
  if (!Array.isArray(job.roomTasks)) {
    throw new TypeError(`${label}.roomTasks must be an array`);
  }
  job.roomTasks.forEach((task, index) => assertAccountDeletionTaskDTO(task, `${label}.roomTasks[${index}]`));
  return job;
}

export function assertAccountDeletionTasksResponse(value, label = 'AccountDeletionTasksDTO') {
  const response = assertExactObject(value, LIST_ACCOUNT_DELETION_TASKS_RESPONSE_FIELDS, label);
  if (!Array.isArray(response.tasks)) {
    throw new TypeError(`${label}.tasks must be an array`);
  }
  response.tasks.forEach((task, index) => assertAccountDeletionTaskDTO(task, `${label}.tasks[${index}]`));
  return response;
}
