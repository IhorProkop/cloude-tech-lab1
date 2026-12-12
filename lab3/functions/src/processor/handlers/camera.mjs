import { MAX_FRAME_BYTES, describeFrame } from '../../shared/camera-storage.mjs';
import { InvalidMeasurementError } from '../../shared/errors.mjs';

export async function processCamera({ sensorId, value, unit, objectKey }) {
  if (unit !== 'bytes') {
    throw new InvalidMeasurementError(`unit "${unit}" is not valid for camera, expected bytes`);
  }
  if (!Number.isInteger(value) || value < 1 || value > MAX_FRAME_BYTES) {
    throw new InvalidMeasurementError(`camera value must be the frame size in bytes from 1 to ${MAX_FRAME_BYTES}, got ${value}`);
  }
  if (typeof objectKey !== 'string' || !objectKey.startsWith(`camera/${sensorId}/`)) {
    throw new InvalidMeasurementError(`camera object_key must start with camera/${sensorId}/`);
  }
  const frame = await describeFrame(objectKey);
  if (!frame.exists) throw new InvalidMeasurementError(`camera object ${objectKey} does not exist`);
  if (frame.sizeBytes > MAX_FRAME_BYTES) {
    throw new InvalidMeasurementError(`camera object is ${frame.sizeBytes} bytes, above ${MAX_FRAME_BYTES}`);
  }
  if (frame.sizeBytes !== value) {
    throw new InvalidMeasurementError(`camera object is ${frame.sizeBytes} bytes, but the measurement says ${value}`);
  }
  if (!frame.contentType?.startsWith('image/')) {
    throw new InvalidMeasurementError(`camera object has content type "${frame.contentType}", expected image/*`);
  }
  return {
    normalizedValue: value,
    normalizedUnit: 'bytes',
    jumpThreshold: null,
    rangeAnomalyReason: null,
  };
}
