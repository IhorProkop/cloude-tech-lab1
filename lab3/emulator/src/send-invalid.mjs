const ingestUrl = process.env.INGEST_URL?.trim();
const apiKey = process.env.API_KEY?.trim();

if (!ingestUrl || !apiKey) {
  console.error('Configuration error: INGEST_URL and API_KEY are required');
  process.exit(1);
}

const measuredAt = new Date().toISOString();
const unprocessableMeasurement = {
  sensor_id: 'invalid-unit-demo',
  sensor_type: 'temperature',
  value: 21.5,
  unit: 'lx',
  location: { lat: 49.8419, lon: 24.0315 },
  measured_at: measuredAt,
};

const response = await fetch(ingestUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
  body: JSON.stringify(unprocessableMeasurement),
  signal: AbortSignal.timeout(10000),
});
const responseText = await response.text();

console.log(`[${new Date().toISOString()}] sent temperature with unit "lx", measured_at=${measuredAt}`);
console.log(`HTTP ${response.status} ${responseText}`);

if (response.status !== 202) process.exit(1);
console.log(`messageId=${JSON.parse(responseText).messageId}`);
