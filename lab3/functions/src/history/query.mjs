const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;
const ISO_8601_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2}))?$/;

export class InvalidHistoryQueryError extends Error {}

function parseTimestamp(name, raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const restoredPlus = raw.replace(/ (\d{2}:?\d{2})$/, '+$1');
  if (!ISO_8601_PATTERN.test(restoredPlus) || Number.isNaN(Date.parse(restoredPlus))) {
    throw new InvalidHistoryQueryError(
      `${name} must be an ISO 8601 timestamp with a time zone, for example 2026-12-12T18:00:00Z, got "${raw}"`,
    );
  }
  return new Date(Date.parse(restoredPlus));
}

function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) throw new InvalidHistoryQueryError(`limit must be an integer from 1 to ${MAX_LIMIT}, got "${raw}"`);
  const limit = Number(raw);
  if (limit < 1 || limit > MAX_LIMIT) {
    throw new InvalidHistoryQueryError(`limit must be an integer from 1 to ${MAX_LIMIT}, got ${limit}`);
  }
  return limit;
}

function parseSensorId(raw) {
  const sensorId = raw ?? '';
  if (sensorId.length < 1 || sensorId.length > 64) {
    throw new InvalidHistoryQueryError('sensor_id must be 1-64 characters long');
  }
  return sensorId;
}

const HISTORY_SOURCES = ['aurora', 'dynamodb'];

function parseSource(raw) {
  if (raw === undefined || raw === null || raw === '') return 'aurora';
  if (!HISTORY_SOURCES.includes(raw)) {
    throw new InvalidHistoryQueryError(`source must be one of ${HISTORY_SOURCES.join(', ')}, got "${raw}"`);
  }
  return raw;
}

export function parseHistoryQuery(event, nowMs = Date.now()) {
  const query = event.queryStringParameters ?? {};
  const sensorId = parseSensorId(event.pathParameters?.sensor_id);
  const source = parseSource(query.source);
  const limit = parseLimit(query.limit);
  let from = parseTimestamp('from', query.from);
  let to = parseTimestamp('to', query.to);

  if (!to) to = new Date(nowMs);
  if (!from) from = new Date(to.getTime() - DEFAULT_WINDOW_MS);
  if (from.getTime() > to.getTime()) {
    throw new InvalidHistoryQueryError(`from (${from.toISOString()}) must not be later than to (${to.toISOString()})`);
  }
  return { sensorId, source, from: from.toISOString(), to: to.toISOString(), limit };
}
