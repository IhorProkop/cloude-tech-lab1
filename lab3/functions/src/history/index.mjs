import { presignFrameDownload } from '../shared/camera-storage.mjs';
import { isDatabaseWakingUp, queryJson, sqlParam } from '../shared/data-api.mjs';
import { badRequest, jsonResponse } from '../shared/http.mjs';
import { logJson } from '../shared/log.mjs';
import { queryRawHistory } from '../shared/raw-store.mjs';
import { InvalidHistoryQueryError, parseHistoryQuery } from './query.mjs';

const HISTORY_SQL = `
SELECT sensor_id, sensor_type, value, unit, normalized_value, normalized_unit, lat, lon,
       to_char(measured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS measured_at,
       round(delta::numeric, 6)::double precision AS delta, is_anomaly, anomaly_reason, object_key
  FROM measurements
 WHERE sensor_id = :sensor_id
   AND measured_at >= CAST(:from AS timestamptz)
   AND measured_at <= CAST(:to AS timestamptz)
 ORDER BY measured_at DESC
 LIMIT :limit
`;

function fromAuroraRow(row) {
  return {
    sensor_id: row.sensor_id,
    sensor_type: row.sensor_type,
    value: row.value,
    unit: row.unit,
    normalized_value: row.normalized_value,
    normalized_unit: row.normalized_unit,
    location: { lat: row.lat, lon: row.lon },
    measured_at: row.measured_at,
    delta: row.delta ?? null,
    is_anomaly: row.is_anomaly,
    anomaly_reason: row.anomaly_reason ?? null,
    object_key: row.object_key ?? null,
  };
}

function parseRawBody(rawBody) {
  try {
    return JSON.parse(rawBody);
  } catch {
    return {};
  }
}

function fromRawItem(item) {
  const raw = parseRawBody(item.rawBody);
  return {
    sensor_id: item.sensorId,
    sensor_type: item.sensorType ?? raw.sensor_type ?? null,
    value: raw.value ?? null,
    unit: raw.unit ?? null,
    normalized_value: null,
    normalized_unit: null,
    location: raw.location ?? null,
    measured_at: item.measuredAt,
    delta: null,
    is_anomaly: null,
    anomaly_reason: null,
    object_key: typeof raw.object_key === 'string' ? raw.object_key : null,
    received_at: item.receivedAt ?? null,
    raw_body: item.rawBody ?? null,
  };
}

async function withImageLinks(measurements) {
  return Promise.all(
    measurements.map(async (measurement) => {
      if (measurement.sensor_type !== 'camera' || !measurement.object_key) {
        const { object_key: ignoredObjectKey, ...withoutObjectKey } = measurement;
        return withoutObjectKey;
      }
      return { ...measurement, image_url: await presignFrameDownload(measurement.object_key) };
    }),
  );
}

async function readFromAurora(query) {
  const rows = await queryJson(HISTORY_SQL, [
    sqlParam.text('sensor_id', query.sensorId),
    sqlParam.text('from', query.from),
    sqlParam.text('to', query.to),
    sqlParam.long('limit', query.limit),
  ]);
  return rows.map(fromAuroraRow);
}

async function readFromDynamoDb(query) {
  const items = await queryRawHistory(query);
  return items.map(fromRawItem);
}

export async function handler(event) {
  let query;
  try {
    query = parseHistoryQuery(event);
  } catch (error) {
    if (error instanceof InvalidHistoryQueryError) return badRequest('Invalid history query', error.message);
    throw error;
  }

  const startedAtMs = Date.now();
  try {
    const stored = query.source === 'dynamodb' ? await readFromDynamoDb(query) : await readFromAurora(query);
    const measurements = await withImageLinks(stored);
    logJson({ event: 'history-served', ...query, rows: measurements.length, durationMs: Date.now() - startedAtMs });
    return jsonResponse(200, measurements);
  } catch (error) {
    logJson({
      event: 'history-failed',
      ...query,
      error: error.name,
      message: error.message,
      durationMs: Date.now() - startedAtMs,
    });
    if (isDatabaseWakingUp(error)) {
      return jsonResponse(503, { message: 'Database is resuming, retry in a few seconds' }, { 'retry-after': '5' });
    }
    return jsonResponse(500, { message: 'Internal error' });
  }
}
