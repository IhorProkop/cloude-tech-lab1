import { randomInt } from 'node:crypto';
import { batchExecuteStatement, queryJson, sqlParam } from '../shared/data-api.mjs';
import { InvalidMeasurementError } from '../shared/errors.mjs';
import { logJson } from '../shared/log.mjs';
import { putRawMeasurement } from '../shared/raw-store.mjs';
import { processCamera } from './handlers/camera.mjs';
import { processHumidity } from './handlers/humidity.mjs';
import { processIlluminance } from './handlers/illuminance.mjs';
import { processTemperature } from './handlers/temperature.mjs';
import { INSERT_MEASUREMENT_SQL, buildInsertedByBatchSql } from './insert-measurements.sql.mjs';
import { parseMeasurement } from './measurement.mjs';

const HANDLERS_BY_SENSOR_TYPE = {
  temperature: processTemperature,
  humidity: processHumidity,
  illuminance: processIlluminance,
  camera: processCamera,
};

async function processRecord(record) {
  const measurement = parseMeasurement(record.body);
  const processBySensorType = HANDLERS_BY_SENSOR_TYPE[measurement.sensorType];
  if (!processBySensorType) {
    throw new InvalidMeasurementError(`unknown sensor_type "${measurement.sensorType}"`);
  }
  if (measurement.sensorType !== 'camera' && measurement.objectKey !== null) {
    throw new InvalidMeasurementError('object_key is allowed only for sensor_type camera');
  }
  const result = await processBySensorType(measurement);
  return { messageId: record.messageId, rawBody: record.body, measurement, result };
}

function batchReceivedAt() {
  const microseconds = String(randomInt(0, 1000)).padStart(3, '0');
  return new Date().toISOString().replace('Z', `${microseconds}Z`);
}

function toInsertParameters({ measurement, result }, receivedAt) {
  return [
    sqlParam.text('sensor_id', measurement.sensorId),
    sqlParam.text('sensor_type', measurement.sensorType),
    sqlParam.double('value', measurement.value),
    sqlParam.text('unit', measurement.unit),
    sqlParam.double('normalized_value', result.normalizedValue),
    sqlParam.text('normalized_unit', result.normalizedUnit),
    sqlParam.double('lat', measurement.lat),
    sqlParam.double('lon', measurement.lon),
    sqlParam.text('measured_at', measurement.measuredAt),
    sqlParam.double('jump_threshold', result.jumpThreshold),
    sqlParam.text('range_anomaly_reason', result.rangeAnomalyReason),
    sqlParam.text('object_key', measurement.objectKey),
    sqlParam.text('received_at', receivedAt),
  ];
}

function toKeyParameters(items) {
  return items.flatMap(({ measurement }, index) => [
    sqlParam.text(`sensor_id_${index}`, measurement.sensorId),
    sqlParam.text(`measured_at_${index}`, measurement.measuredAt),
  ]);
}

async function storeInAurora(items) {
  const receivedAt = batchReceivedAt();
  await batchExecuteStatement(
    INSERT_MEASUREMENT_SQL,
    items.map((item) => toInsertParameters(item, receivedAt)),
  );
  return queryJson(buildInsertedByBatchSql(items.length), [
    ...toKeyParameters(items),
    sqlParam.text('batch_received_at', receivedAt),
  ]);
}

function storeInDynamoDb(items) {
  return Promise.allSettled(
    items.map(({ measurement, rawBody }) =>
      putRawMeasurement({
        sensorId: measurement.sensorId,
        sensorType: measurement.sensorType,
        measuredAt: measurement.measuredAt,
        rawBody,
      }),
    ),
  );
}

function typeCounters(summary, sensorType) {
  summary.byType[sensorType] ??= { valid: 0, auroraStored: 0, anomalies: 0, dynamodbStored: 0 };
  return summary.byType[sensorType];
}

function logFailedMessage(record, reason) {
  logJson({
    event: 'message-failed',
    messageId: record.messageId,
    receiveCount: Number(record.attributes?.ApproximateReceiveCount ?? 0),
    reason,
    body: String(record.body).slice(0, 500),
  });
}

function emptySummary(received) {
  return {
    received,
    valid: 0,
    failed: 0,
    aurora: { stored: 0, duplicates: 0, anomalies: 0, failed: 0 },
    dynamodb: { stored: 0, duplicates: 0, failed: 0 },
    byType: {},
  };
}

async function writeValidItems(validItems, summary, failedMessageIds) {
  const [auroraOutcome, dynamoOutcomes] = await Promise.all([
    storeInAurora(validItems).then(
      (insertedByType) => ({ ok: true, insertedByType }),
      (error) => ({ ok: false, error }),
    ),
    storeInDynamoDb(validItems),
  ]);

  if (auroraOutcome.ok) {
    for (const { sensor_type: sensorType, stored, anomalies } of auroraOutcome.insertedByType) {
      const counters = typeCounters(summary, sensorType);
      counters.auroraStored += stored;
      counters.anomalies += anomalies;
      summary.aurora.stored += stored;
      summary.aurora.anomalies += anomalies;
    }
    summary.aurora.duplicates = validItems.length - summary.aurora.stored;
  } else {
    summary.aurora.failed = validItems.length;
    for (const item of validItems) failedMessageIds.add(item.messageId);
    logJson({
      event: 'aurora-write-failed',
      error: auroraOutcome.error.name,
      message: auroraOutcome.error.message,
      messages: validItems.length,
    });
  }

  dynamoOutcomes.forEach((outcome, index) => {
    const item = validItems[index];
    if (outcome.status === 'fulfilled') {
      if (outcome.value === 'stored') {
        summary.dynamodb.stored += 1;
        typeCounters(summary, item.measurement.sensorType).dynamodbStored += 1;
      } else {
        summary.dynamodb.duplicates += 1;
      }
      return;
    }
    summary.dynamodb.failed += 1;
    failedMessageIds.add(item.messageId);
    logJson({
      event: 'dynamodb-write-failed',
      messageId: item.messageId,
      error: outcome.reason?.name,
      message: outcome.reason?.message,
    });
  });
}

export async function handler(event) {
  const records = event.Records ?? [];
  const summary = emptySummary(records.length);
  const failedMessageIds = new Set();
  const validItems = [];

  const outcomes = await Promise.allSettled(records.map(processRecord));
  outcomes.forEach((outcome, index) => {
    const record = records[index];
    if (outcome.status === 'fulfilled') {
      validItems.push(outcome.value);
      typeCounters(summary, outcome.value.measurement.sensorType).valid += 1;
      return;
    }
    const error = outcome.reason;
    failedMessageIds.add(record.messageId);
    logFailedMessage(record, error instanceof InvalidMeasurementError ? error.message : `${error.name}: ${error.message}`);
  });

  validItems.sort((left, right) => left.measurement.measuredAtMs - right.measurement.measuredAtMs);
  summary.valid = validItems.length;

  if (validItems.length > 0) await writeValidItems(validItems, summary, failedMessageIds);

  summary.failed = failedMessageIds.size;
  logJson({ event: 'batch-processed', ...summary });
  return { batchItemFailures: [...failedMessageIds].map((itemIdentifier) => ({ itemIdentifier })) };
}
