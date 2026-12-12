import { setTimeout as delay } from 'node:timers/promises';
import { CameraStats, createCamera } from './camera.mjs';
import { ConfigError, loadConfig } from './config.mjs';
import { createLvivSensors } from './sensors.mjs';
import { IngestSender } from './sender.mjs';
import { SendStats } from './stats.mjs';

const DRAIN_TIMEOUT_MS = 20000;
const MAX_CATCH_UP_MS = 1000;
const CAMERA_DRAIN_POLL_MS = 100;

function readConfigOrExit() {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

function startSensorSchedule(sensor, onMeasurement) {
  let nextDueAtMs = Date.now();
  let timer;
  let stopped = false;

  function tick() {
    if (stopped) return;
    const nowMs = Date.now();
    if (nowMs - nextDueAtMs > MAX_CATCH_UP_MS) nextDueAtMs = nowMs;
    while (nextDueAtMs <= nowMs) {
      onMeasurement(sensor.measure(nextDueAtMs));
      nextDueAtMs += sensor.intervalMs;
    }
    timer = setTimeout(tick, Math.max(1, nextDueAtMs - Date.now()));
  }

  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function startCameraSchedule(camera, intervalSeconds) {
  camera.captureAndSend();
  const timer = setInterval(() => camera.captureAndSend(), intervalSeconds * 1000);
  return () => clearInterval(timer);
}

async function waitForCamera(cameraStats, deadlineMs) {
  while (cameraStats.inFlight > 0 && Date.now() < deadlineMs) await delay(CAMERA_DRAIN_POLL_MS);
  return cameraStats.inFlight === 0;
}

const config = readConfigOrExit();
const stats = new SendStats();
const cameraStats = new CameraStats();
const sender = new IngestSender({
  url: config.ingestUrl,
  apiKey: config.apiKey,
  maxInFlight: config.maxInFlightRequests,
  stats,
});
const sensors = createLvivSensors(config);
const camera = createCamera({
  uploadsUrl: config.uploadsUrl,
  ingestUrl: config.ingestUrl,
  apiKey: config.apiKey,
  stats: cameraStats,
});

console.log(
  `Emulator started: url=${config.ingestUrl} run_seconds=${config.runSeconds} anomaly_rate=${config.anomalyRate} max_in_flight=${config.maxInFlightRequests}`,
);
for (const sensor of sensors) {
  console.log(`  ${sensor.sensorId} (${sensor.sensorType}) every ${sensor.intervalMs} ms`);
}
console.log(`  ${camera.sensorId} (camera) every ${config.cameraIntervalSeconds} s via ${config.uploadsUrl}`);

const stopSchedules = [
  ...sensors.map((sensor) => startSensorSchedule(sensor, (measurement) => sender.submit(measurement))),
  startCameraSchedule(camera, config.cameraIntervalSeconds),
];
const statsTimer = setInterval(() => {
  console.log(stats.formatReport('stats', sender));
  console.log(cameraStats.formatReport('stats'));
}, config.statsIntervalSeconds * 1000);
const runTimer = config.runSeconds > 0 ? setTimeout(() => stop('run time elapsed'), config.runSeconds * 1000) : undefined;

let stopping = false;

async function stop(reason) {
  if (stopping) return;
  stopping = true;
  for (const stopSchedule of stopSchedules) stopSchedule();
  clearInterval(statsTimer);
  clearTimeout(runTimer);
  console.log(
    `Stopping (${reason}), waiting for ${sender.inFlight + sender.queued} unfinished requests and ${cameraStats.inFlight} camera frames`,
  );
  const deadlineMs = Date.now() + DRAIN_TIMEOUT_MS;
  const [sensorsDrained, cameraDrained] = await Promise.all([
    sender.drain(DRAIN_TIMEOUT_MS),
    waitForCamera(cameraStats, deadlineMs),
  ]);
  const drained = sensorsDrained && cameraDrained;
  if (!drained) console.error(`Drain timed out after ${DRAIN_TIMEOUT_MS} ms`);
  console.log(stats.formatReport('final', sender));
  console.log(cameraStats.formatReport('final'));
  process.exit(drained ? 0 : 1);
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
