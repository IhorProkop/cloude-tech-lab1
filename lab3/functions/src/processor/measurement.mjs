import { InvalidMeasurementError } from '../shared/errors.mjs';

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function requireCoordinate(location, name, limit) {
  const coordinate = location[name];
  if (!isFiniteNumber(coordinate) || Math.abs(coordinate) > limit) {
    throw new InvalidMeasurementError(`location.${name} must be a number between -${limit} and ${limit}`);
  }
  return coordinate;
}

export function parseMeasurement(body) {
  let message;
  try {
    message = JSON.parse(body);
  } catch {
    throw new InvalidMeasurementError('body is not valid JSON');
  }
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    throw new InvalidMeasurementError('body is not a JSON object');
  }
  const {
    sensor_id: sensorId,
    sensor_type: sensorType,
    value,
    unit,
    location,
    measured_at: measuredAt,
    object_key: objectKey,
  } = message;
  if (typeof sensorId !== 'string' || sensorId.length < 1 || sensorId.length > 64) {
    throw new InvalidMeasurementError('sensor_id must be a string of 1-64 characters');
  }
  if (typeof sensorType !== 'string') throw new InvalidMeasurementError('sensor_type must be a string');
  if (!isFiniteNumber(value)) throw new InvalidMeasurementError(`value ${JSON.stringify(value)} is not a number`);
  if (typeof unit !== 'string' || unit.length === 0) throw new InvalidMeasurementError('unit must be a non-empty string');
  if (typeof location !== 'object' || location === null) throw new InvalidMeasurementError('location must be an object');
  if (typeof measuredAt !== 'string' || !measuredAt.endsWith('Z') || Number.isNaN(Date.parse(measuredAt))) {
    throw new InvalidMeasurementError('measured_at must be an ISO 8601 UTC timestamp');
  }
  return {
    sensorId,
    sensorType,
    value,
    unit,
    lat: requireCoordinate(location, 'lat', 90),
    lon: requireCoordinate(location, 'lon', 180),
    measuredAt,
    measuredAtMs: Date.parse(measuredAt),
    objectKey: typeof objectKey === 'string' ? objectKey : null,
  };
}
