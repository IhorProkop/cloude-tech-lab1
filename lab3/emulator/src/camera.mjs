import { renderCameraFrame } from './png-frame.mjs';

const REQUEST_TIMEOUT_MS = 15000;
const CAMERA_SENSOR = {
  sensorId: 'cam-lviv-01',
  location: { lat: 49.8397, lon: 24.0297 },
  contentType: 'image/png',
};

export class CameraStats {
  frames = 0;
  uploadUrlErrors = 0;
  putErrors = 0;
  measurementErrors = 0;
  accepted = 0;
  bytesUploaded = 0;
  inFlight = 0;

  formatReport(label) {
    return [
      `[${new Date().toISOString()}] ${label}-camera`,
      `frames=${this.frames}`,
      `accepted=${this.accepted}`,
      `bytes_uploaded=${this.bytesUploaded}`,
      `errors_upload_url=${this.uploadUrlErrors}`,
      `errors_put=${this.putErrors}`,
      `errors_measurement=${this.measurementErrors}`,
      `in_flight=${this.inFlight}`,
    ].join(' ');
  }
}

async function readJsonResponse(response) {
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text), text };
  } catch {
    return { status: response.status, body: null, text };
  }
}

export function createCamera({ uploadsUrl, ingestUrl, apiKey, stats }) {
  let frameNumber = 0;

  async function requestUploadUrl(sizeBytes) {
    const response = await fetch(uploadsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ sensor_id: CAMERA_SENSOR.sensorId, content_type: CAMERA_SENSOR.contentType, size_bytes: sizeBytes }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const result = await readJsonResponse(response);
    if (result.status !== 200 || !result.body?.upload_url) {
      throw Object.assign(new Error(`POST /uploads -> ${result.status} ${result.text.slice(0, 200)}`), { stage: 'upload-url' });
    }
    return result.body;
  }

  async function uploadFrame(uploadUrl, frame) {
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'content-type': CAMERA_SENSOR.contentType,
        'content-length': String(frame.length),
        'if-none-match': '*',
      },
      body: frame,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (response.status !== 200) {
      throw Object.assign(new Error(`PUT upload_url -> ${response.status} ${text.slice(0, 200)}`), { stage: 'put' });
    }
  }

  async function postMeasurement(objectKey, sizeBytes, measuredAt) {
    const response = await fetch(ingestUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        sensor_id: CAMERA_SENSOR.sensorId,
        sensor_type: 'camera',
        value: sizeBytes,
        unit: 'bytes',
        location: CAMERA_SENSOR.location,
        measured_at: measuredAt,
        object_key: objectKey,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const result = await readJsonResponse(response);
    if (result.status !== 202) {
      throw Object.assign(new Error(`POST /measurements -> ${result.status} ${result.text.slice(0, 200)}`), { stage: 'measurement' });
    }
    return result.body.messageId;
  }

  async function captureAndSend() {
    stats.frames += 1;
    stats.inFlight += 1;
    const measuredAt = new Date().toISOString();
    const frame = renderCameraFrame(frameNumber);
    frameNumber += 1;
    try {
      const { upload_url: uploadUrl, object_key: objectKey } = await requestUploadUrl(frame.length);
      await uploadFrame(uploadUrl, frame);
      const messageId = await postMeasurement(objectKey, frame.length, measuredAt);
      stats.accepted += 1;
      stats.bytesUploaded += frame.length;
      console.log(`[${new Date().toISOString()}] camera frame ${frame.length} bytes -> ${objectKey} messageId=${messageId}`);
    } catch (error) {
      if (error.stage === 'upload-url') stats.uploadUrlErrors += 1;
      else if (error.stage === 'put') stats.putErrors += 1;
      else stats.measurementErrors += 1;
      console.error(`[${new Date().toISOString()}] camera error: ${error.message}`);
    } finally {
      stats.inFlight -= 1;
    }
  }

  return { sensorId: CAMERA_SENSOR.sensorId, captureAndSend };
}
