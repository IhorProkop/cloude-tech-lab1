import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { MAX_UPLOAD_BYTES, validateMeasurement, validateUploadRequest } from './measurement-validation.mjs';

const MAX_JSON_BODY_BYTES = 256 * 1024;
const STATS_INTERVAL_MS = 5000;
const UPLOAD_URL_TTL_SECONDS = 300;
const LOCAL_UPLOAD_PREFIX = '/local-uploads/';
const EXTENSION_BY_CONTENT_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg' };

const port = Number(process.env.RECEIVER_PORT ?? 8080);
const expectedApiKey = process.env.API_KEY?.trim();

if (!expectedApiKey) {
  console.error('Configuration error: API_KEY is required for the receiver');
  process.exit(1);
}

const counters = {
  accepted: 0,
  rejectedInvalid: 0,
  rejectedForbidden: 0,
  notFound: 0,
  uploadUrlsIssued: 0,
  framesStored: 0,
  framesRejected: 0,
};
const pendingUploads = new Map();
const storedFrames = new Map();
let countersAtLastReport = '';

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

function readBody(request, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function parseJson(buffer) {
  try {
    return { ok: true, value: JSON.parse(buffer.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

function hasValidApiKey(request, response) {
  if (request.headers['x-api-key'] === expectedApiKey) return true;
  counters.rejectedForbidden += 1;
  sendJson(response, 403, { message: 'Forbidden' });
  return false;
}

async function readValidatedJson(request, response, validate) {
  const parsed = parseJson(await readBody(request, MAX_JSON_BODY_BYTES));
  const errors = parsed.ok ? validate(parsed.value) : ['body is not valid JSON'];
  if (errors.length === 0) return parsed.value;
  counters.rejectedInvalid += 1;
  sendJson(response, 400, { message: 'Invalid request body', errors });
  return null;
}

async function handleMeasurement(request, response) {
  if (!hasValidApiKey(request, response)) return;
  const measurement = await readValidatedJson(request, response, validateMeasurement);
  if (!measurement) return;
  if (measurement.sensor_type === 'camera' && !storedFrames.has(measurement.object_key)) {
    console.log(`[${new Date().toISOString()}] receiver warning: camera measurement for unknown object ${measurement.object_key}`);
  }
  counters.accepted += 1;
  sendJson(response, 202, { messageId: randomUUID() });
}

function buildObjectKey(sensorId, contentType) {
  const now = new Date();
  const datePath = now.toISOString().slice(0, 10).replaceAll('-', '/');
  const time = now.toISOString().slice(11, 23).replaceAll(':', '').replace('.', '');
  return `camera/${sensorId}/${datePath}/${time}-${randomUUID()}.${EXTENSION_BY_CONTENT_TYPE[contentType]}`;
}

async function handleUploadUrl(request, response) {
  if (!hasValidApiKey(request, response)) return;
  const uploadRequest = await readValidatedJson(request, response, validateUploadRequest);
  if (!uploadRequest) return;
  const objectKey = buildObjectKey(uploadRequest.sensor_id, uploadRequest.content_type);
  const token = randomUUID();
  pendingUploads.set(token, {
    objectKey,
    contentType: uploadRequest.content_type,
    sizeBytes: uploadRequest.size_bytes,
    expiresAtMs: Date.now() + UPLOAD_URL_TTL_SECONDS * 1000,
  });
  counters.uploadUrlsIssued += 1;
  sendJson(response, 200, {
    upload_url: `http://${request.headers.host}${LOCAL_UPLOAD_PREFIX}${token}`,
    object_key: objectKey,
    expires_in: UPLOAD_URL_TTL_SECONDS,
  });
}

async function handleLocalUpload(request, response, token) {
  const pending = pendingUploads.get(token);
  const body = await readBody(request, MAX_UPLOAD_BYTES + 1);
  if (pending && storedFrames.has(pending.objectKey)) {
    counters.framesRejected += 1;
    sendJson(response, 412, { message: 'object already exists' });
    return;
  }
  const rejection =
    !pending ? 'unknown upload token'
    : Date.now() > pending.expiresAtMs ? 'upload URL expired'
    : request.headers['if-none-match'] !== '*' ? 'if-none-match: * is required'
    : request.headers['content-type'] !== pending.contentType ? 'content-type does not match the signed value'
    : body.length !== pending.sizeBytes ? 'content-length does not match the signed value'
    : null;
  if (rejection) {
    counters.framesRejected += 1;
    sendJson(response, 403, { message: rejection });
    return;
  }
  storedFrames.set(pending.objectKey, body.length);
  counters.framesStored += 1;
  response.writeHead(200);
  response.end();
}

function route(request, response) {
  const path = new URL(request.url, 'http://receiver').pathname;
  if (request.method === 'POST' && path.endsWith('/measurements')) return handleMeasurement(request, response);
  if (request.method === 'POST' && path.endsWith('/uploads')) return handleUploadUrl(request, response);
  if (request.method === 'PUT' && path.startsWith(LOCAL_UPLOAD_PREFIX)) {
    return handleLocalUpload(request, response, path.slice(LOCAL_UPLOAD_PREFIX.length));
  }
  counters.notFound += 1;
  sendJson(response, 404, { message: 'Not Found' });
  return Promise.resolve();
}

const server = createServer((request, response) => {
  route(request, response).catch((error) => {
    counters.rejectedInvalid += 1;
    if (!response.headersSent) sendJson(response, 400, { message: 'Invalid request body', errors: [error.message] });
  });
});

function formatCounters() {
  return [
    `accepted=${counters.accepted}`,
    `rejected_400=${counters.rejectedInvalid}`,
    `rejected_403=${counters.rejectedForbidden}`,
    `not_found=${counters.notFound}`,
    `upload_urls=${counters.uploadUrlsIssued}`,
    `frames_stored=${counters.framesStored}`,
    `frames_rejected=${counters.framesRejected}`,
  ].join(' ');
}

const statsTimer = setInterval(() => {
  const current = formatCounters();
  if (current === countersAtLastReport) return;
  countersAtLastReport = current;
  console.log(`[${new Date().toISOString()}] receiver ${current}`);
}, STATS_INTERVAL_MS);

function shutdown(signal) {
  clearInterval(statsTimer);
  console.log(`[${new Date().toISOString()}] receiver stopped (${signal}) ${formatCounters()}`);
  server.close(() => process.exit(0));
  server.closeAllConnections();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.keepAliveTimeout = 65000;
server.listen(port, () => {
  console.log(`Local receiver listening on http://localhost:${port} (POST /measurements, POST /uploads, PUT ${LOCAL_UPLOAD_PREFIX}*)`);
});
