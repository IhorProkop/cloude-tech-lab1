import { randomUUID } from 'node:crypto';
import { MAX_FRAME_BYTES } from '../shared/camera-storage.mjs';

const EXTENSION_BY_CONTENT_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg' };
const ALLOWED_FIELDS = ['sensor_id', 'content_type', 'size_bytes'];
const SENSOR_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export class InvalidUploadRequestError extends Error {
  constructor(errors) {
    super(errors.join('; '));
    this.errors = errors;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseUploadRequest(rawBody) {
  let body;
  try {
    body = JSON.parse(rawBody ?? '');
  } catch {
    throw new InvalidUploadRequestError(['body is not valid JSON']);
  }
  if (!isPlainObject(body)) throw new InvalidUploadRequestError(['body must be a JSON object']);

  const errors = [];
  for (const field of ALLOWED_FIELDS) {
    if (!(field in body)) errors.push(`missing required property "${field}"`);
  }
  for (const field of Object.keys(body)) {
    if (!ALLOWED_FIELDS.includes(field)) errors.push(`property "${field}" is not allowed`);
  }
  if ('sensor_id' in body && (typeof body.sensor_id !== 'string' || !SENSOR_ID_PATTERN.test(body.sensor_id))) {
    errors.push('sensor_id must be 1-64 characters: letters, digits, dot, underscore or dash');
  }
  if ('content_type' in body && !(body.content_type in EXTENSION_BY_CONTENT_TYPE)) {
    errors.push(`content_type must be one of ${Object.keys(EXTENSION_BY_CONTENT_TYPE).join(', ')}`);
  }
  if (
    'size_bytes' in body &&
    (!Number.isInteger(body.size_bytes) || body.size_bytes < 1 || body.size_bytes > MAX_FRAME_BYTES)
  ) {
    errors.push(`size_bytes must be an integer from 1 to ${MAX_FRAME_BYTES}`);
  }
  if (errors.length > 0) throw new InvalidUploadRequestError(errors);
  return { sensorId: body.sensor_id, contentType: body.content_type, sizeBytes: body.size_bytes };
}

export function buildObjectKey({ sensorId, contentType }, now = new Date()) {
  const iso = now.toISOString();
  const datePath = iso.slice(0, 10).replaceAll('-', '/');
  const timeOfDay = iso.slice(11, 23).replaceAll(':', '').replace('.', '');
  return `camera/${sensorId}/${datePath}/${timeOfDay}-${randomUUID()}.${EXTENSION_BY_CONTENT_TYPE[contentType]}`;
}
