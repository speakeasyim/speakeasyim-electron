export const DEFAULT_POSTGRES_POOL_MAX = 50;
export const MIN_POSTGRES_POOL_MAX = 1;

export function assertPostgresPoolMax(value, key = 'database.postgres.poolMax') {
  if (!Number.isInteger(value) || value < MIN_POSTGRES_POOL_MAX) {
    throw new TypeError(`${key} must be an integer greater than or equal to ${MIN_POSTGRES_POOL_MAX}`);
  }
  return value;
}
