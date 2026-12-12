export const SENSOR_INTERVAL_MIN_MS = 20;
export const SENSOR_INTERVAL_MAX_MS = 100;
export const CAMERA_INTERVAL_MIN_SECONDS = 10;
export const CAMERA_INTERVAL_MAX_SECONDS = 30;

export class ConfigError extends Error {}

function readRaw(env, name) {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function readRequiredString(env, name) {
  const value = readRaw(env, name);
  if (value === undefined) throw new ConfigError(`${name} is required`);
  return value;
}

function readInteger(env, name, { defaultValue, min, max }) {
  const raw = readRaw(env, name);
  if (raw === undefined) {
    if (defaultValue === undefined) throw new ConfigError(`${name} is required`);
    return defaultValue;
  }
  if (!/^-?\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer, got "${raw}"`);
  const value = Number(raw);
  if (value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function readFraction(env, name, defaultValue) {
  const raw = readRaw(env, name);
  if (raw === undefined) return defaultValue;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new ConfigError(`${name} must be a number between 0 and 1, got "${raw}"`);
  }
  return value;
}

function readIngestUrl(env) {
  const raw = readRequiredString(env, 'INGEST_URL');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`INGEST_URL is not a valid URL: "${raw}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`INGEST_URL must use http or https, got "${url.protocol}"`);
  }
  return url.toString();
}

function readSensorInterval(env, name) {
  return readInteger(env, name, { min: SENSOR_INTERVAL_MIN_MS, max: SENSOR_INTERVAL_MAX_MS });
}

function deriveUploadsUrl(env, ingestUrl) {
  const explicit = readRaw(env, 'UPLOADS_URL');
  if (explicit) return readIngestUrl({ INGEST_URL: explicit });
  const url = new URL(ingestUrl);
  url.pathname = url.pathname.replace(/\/measurements\/?$/, '/uploads');
  if (!url.pathname.endsWith('/uploads')) {
    throw new ConfigError('UPLOADS_URL is required when INGEST_URL does not end with /measurements');
  }
  return url.toString();
}

export function loadConfig(env = process.env) {
  const ingestUrl = readIngestUrl(env);
  return {
    ingestUrl,
    uploadsUrl: deriveUploadsUrl(env, ingestUrl),
    cameraIntervalSeconds: readInteger(env, 'CAMERA_INTERVAL_SECONDS', {
      min: CAMERA_INTERVAL_MIN_SECONDS,
      max: CAMERA_INTERVAL_MAX_SECONDS,
    }),
    apiKey: readRequiredString(env, 'API_KEY'),
    intervalsMs: {
      temperature: readSensorInterval(env, 'TEMPERATURE_INTERVAL_MS'),
      humidity: readSensorInterval(env, 'HUMIDITY_INTERVAL_MS'),
      illuminance: readSensorInterval(env, 'ILLUMINANCE_INTERVAL_MS'),
    },
    runSeconds: readInteger(env, 'RUN_SECONDS', { defaultValue: 0, min: 0, max: 86400 }),
    statsIntervalSeconds: readInteger(env, 'STATS_INTERVAL_SECONDS', { defaultValue: 5, min: 1, max: 3600 }),
    anomalyRate: readFraction(env, 'ANOMALY_RATE', 0.01),
    maxInFlightRequests: readInteger(env, 'MAX_IN_FLIGHT_REQUESTS', { defaultValue: 50, min: 1, max: 500 }),
  };
}
