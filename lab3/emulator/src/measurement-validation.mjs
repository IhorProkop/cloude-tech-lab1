export const SENSOR_TYPES = ['temperature', 'humidity', 'illuminance', 'camera'];
export const MEASURED_AT_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$/;
export const UPLOAD_CONTENT_TYPES = ['image/png', 'image/jpeg'];
export const MAX_UPLOAD_BYTES = 1048576;

const REQUIRED_FIELDS = ['sensor_id', 'sensor_type', 'value', 'unit', 'location', 'measured_at'];
const OPTIONAL_FIELDS = ['object_key'];
const LOCATION_FIELDS = ['lat', 'lon'];
const OBJECT_KEY_PATTERN = /^camera\//;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkStringLength(errors, name, value, minLength, maxLength) {
  if (typeof value !== 'string') {
    errors.push(`${name} must be a string`);
  } else if (value.length < minLength || value.length > maxLength) {
    errors.push(`${name} length must be between ${minLength} and ${maxLength}`);
  }
}

function checkCoordinate(errors, name, value, limit) {
  if (!isFiniteNumber(value)) errors.push(`location.${name} must be a number`);
  else if (value < -limit || value > limit) errors.push(`location.${name} must be between -${limit} and ${limit}`);
}

function checkLocation(errors, location) {
  if (!isPlainObject(location)) {
    errors.push('location must be an object');
    return;
  }
  for (const field of LOCATION_FIELDS) {
    if (!(field in location)) errors.push(`location is missing required property "${field}"`);
  }
  for (const field of Object.keys(location)) {
    if (!LOCATION_FIELDS.includes(field)) errors.push(`location property "${field}" is not allowed`);
  }
  if ('lat' in location) checkCoordinate(errors, 'lat', location.lat, 90);
  if ('lon' in location) checkCoordinate(errors, 'lon', location.lon, 180);
}

function checkObjectKey(errors, body) {
  const isCamera = body.sensor_type === 'camera';
  if (!('object_key' in body)) {
    if (isCamera) errors.push('camera measurement is missing required property "object_key"');
    return;
  }
  if (!isCamera) {
    errors.push('object_key is allowed only for sensor_type camera');
    return;
  }
  if (typeof body.object_key !== 'string' || !OBJECT_KEY_PATTERN.test(body.object_key) || body.object_key.length > 512) {
    errors.push('object_key must be a string starting with camera/ and at most 512 characters');
  }
}

export function validateUploadRequest(body) {
  if (!isPlainObject(body)) return ['body must be a JSON object'];
  const errors = [];
  const allowed = ['sensor_id', 'content_type', 'size_bytes'];
  for (const field of allowed) {
    if (!(field in body)) errors.push(`missing required property "${field}"`);
  }
  for (const field of Object.keys(body)) {
    if (!allowed.includes(field)) errors.push(`property "${field}" is not allowed`);
  }
  if ('sensor_id' in body && (typeof body.sensor_id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.sensor_id))) {
    errors.push('sensor_id must be 1-64 characters: letters, digits, dot, underscore or dash');
  }
  if ('content_type' in body && !UPLOAD_CONTENT_TYPES.includes(body.content_type)) {
    errors.push(`content_type must be one of ${UPLOAD_CONTENT_TYPES.join(', ')}`);
  }
  if ('size_bytes' in body && (!Number.isInteger(body.size_bytes) || body.size_bytes < 1 || body.size_bytes > MAX_UPLOAD_BYTES)) {
    errors.push(`size_bytes must be an integer from 1 to ${MAX_UPLOAD_BYTES}`);
  }
  return errors;
}

export function validateMeasurement(body) {
  if (!isPlainObject(body)) return ['body must be a JSON object'];
  const errors = [];
  for (const field of REQUIRED_FIELDS) {
    if (!(field in body)) errors.push(`missing required property "${field}"`);
  }
  for (const field of Object.keys(body)) {
    if (!REQUIRED_FIELDS.includes(field) && !OPTIONAL_FIELDS.includes(field)) {
      errors.push(`property "${field}" is not allowed`);
    }
  }
  checkObjectKey(errors, body);
  if ('sensor_id' in body) checkStringLength(errors, 'sensor_id', body.sensor_id, 1, 64);
  if ('sensor_type' in body && !SENSOR_TYPES.includes(body.sensor_type)) {
    errors.push(`sensor_type must be one of ${SENSOR_TYPES.join(', ')}`);
  }
  if ('value' in body && !isFiniteNumber(body.value)) errors.push('value must be a number');
  if ('unit' in body) checkStringLength(errors, 'unit', body.unit, 1, 16);
  if ('location' in body) checkLocation(errors, body.location);
  if ('measured_at' in body) {
    if (typeof body.measured_at !== 'string' || !MEASURED_AT_PATTERN.test(body.measured_at)) {
      errors.push('measured_at must be an ISO 8601 UTC timestamp like 2026-12-12T10:15:30.123Z');
    }
  }
  return errors;
}
