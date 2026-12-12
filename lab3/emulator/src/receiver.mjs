import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { validateMeasurement } from './measurement-validation.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const STATS_INTERVAL_MS = 5000;

const port = Number(process.env.RECEIVER_PORT ?? 8080);
const expectedApiKey = process.env.API_KEY?.trim();

if (!expectedApiKey) {
  console.error('Configuration error: API_KEY is required for the receiver');
  process.exit(1);
}

const counters = { accepted: 0, rejectedInvalid: 0, rejectedForbidden: 0, notFound: 0 };
let countersAtLastReport = '';

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

async function handleMeasurement(request, response) {
  if (request.headers['x-api-key'] !== expectedApiKey) {
    counters.rejectedForbidden += 1;
    sendJson(response, 403, { message: 'Forbidden' });
    return;
  }
  const text = await readBody(request);
  const parsed = parseJson(text);
  const errors = parsed.ok ? validateMeasurement(parsed.value) : ['body is not valid JSON'];
  if (errors.length > 0) {
    counters.rejectedInvalid += 1;
    sendJson(response, 400, { message: 'Invalid request body', errors });
    return;
  }
  counters.accepted += 1;
  sendJson(response, 202, { messageId: randomUUID() });
}

const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://receiver').pathname;
  if (request.method !== 'POST' || !path.endsWith('/measurements')) {
    counters.notFound += 1;
    sendJson(response, 404, { message: 'Not Found' });
    return;
  }
  handleMeasurement(request, response).catch((error) => {
    counters.rejectedInvalid += 1;
    if (!response.headersSent) sendJson(response, 400, { message: 'Invalid request body', errors: [error.message] });
  });
});

function formatCounters() {
  return `accepted=${counters.accepted} rejected_400=${counters.rejectedInvalid} rejected_403=${counters.rejectedForbidden} not_found=${counters.notFound}`;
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
  console.log(`Local receiver listening on http://localhost:${port}/measurements`);
});
