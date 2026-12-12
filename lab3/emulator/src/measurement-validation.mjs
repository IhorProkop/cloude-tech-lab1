export const SENSOR_TYPES = ['temperature', 'humidity', 'illuminance'];
export const MEASURED_AT_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$/;

const REQUIRED_FIELDS = ['sensor_id', 'sensor_type', 'value', 'unit', 'location', 'measured_at'];
const LOCATION_FIELDS = ['lat', 'lon'];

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

export function validateMeasurement(body) {
  if (!isPlainObject(body)) return ['body must be a JSON object'];
  const errors = [];
  for (const field of REQUIRED_FIELDS) {
    if (!(field in body)) errors.push(`missing required property "${field}"`);
  }
  for (const field of Object.keys(body)) {
    if (!REQUIRED_FIELDS.includes(field)) errors.push(`property "${field}" is not allowed`);
  }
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
