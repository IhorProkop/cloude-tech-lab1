import { batchExecuteStatement, inTransaction, queryJson, sqlParam } from '../shared/data-api.mjs';
import { InvalidMeasurementError } from '../shared/errors.mjs';
import { logJson } from '../shared/log.mjs';
import { processHumidity } from './handlers/humidity.mjs';
import { processIlluminance } from './handlers/illuminance.mjs';
import { processTemperature } from './handlers/temperature.mjs';
import { INSERT_MEASUREMENT_SQL, buildInsertedInTransactionSql } from './insert-measurements.sql.mjs';
import { parseMeasurement } from './measurement.mjs';

const HANDLERS_BY_SENSOR_TYPE = {
  temperature: processTemperature,
  humidity: processHumidity,
  illuminance: processIlluminance,
};

function processRecord(record) {
  const measurement = parseMeasurement(record.body);
  const processBySensorType = HANDLERS_BY_SENSOR_TYPE[measurement.sensorType];
  if (!processBySensorType) {
    throw new InvalidMeasurementError(`unknown sensor_type "${measurement.sensorType}"`);
  }
  return { messageId: record.messageId, measurement, result: processBySensorType(measurement) };
}

function toInsertParameters({ measurement, result }) {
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
  ];
}

function toKeyParameters(items) {
  return items.flatMap(({ measurement }, index) => [
    sqlParam.text(`sensor_id_${index}`, measurement.sensorId),
    sqlParam.text(`measured_at_${index}`, measurement.measuredAt),
  ]);
}

async function storeMeasurements(items) {
  return inTransaction(async (transactionId) => {
    await batchExecuteStatement(INSERT_MEASUREMENT_SQL, items.map(toInsertParameters), { transactionId });
    return queryJson(buildInsertedInTransactionSql(items.length), toKeyParameters(items), { transactionId });
  });
}

function typeCounters(summary, sensorType) {
  summary.byType[sensorType] ??= { valid: 0, stored: 0, anomalies: 0 };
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

export async function handler(event) {
  const records = event.Records ?? [];
  const summary = { received: records.length, stored: 0, duplicates: 0, anomalies: 0, failed: 0, byType: {} };
  const failedMessageIds = [];
  const validItems = [];

  for (const record of records) {
    try {
      const item = processRecord(record);
      validItems.push(item);
      typeCounters(summary, item.measurement.sensorType).valid += 1;
    } catch (error) {
      failedMessageIds.push(record.messageId);
      logFailedMessage(record, error instanceof InvalidMeasurementError ? error.message : `${error.name}: ${error.message}`);
    }
  }

  validItems.sort((left, right) => left.measurement.measuredAtMs - right.measurement.measuredAtMs);

  if (validItems.length > 0) {
    try {
      const insertedByType = await storeMeasurements(validItems);
      for (const { sensor_type: sensorType, stored, anomalies } of insertedByType) {
        const counters = typeCounters(summary, sensorType);
        counters.stored += stored;
        counters.anomalies += anomalies;
        summary.stored += stored;
        summary.anomalies += anomalies;
      }
      summary.duplicates = validItems.length - summary.stored;
    } catch (error) {
      for (const item of validItems) failedMessageIds.push(item.messageId);
      logJson({ event: 'batch-write-failed', error: error.name, message: error.message, messages: validItems.length });
    }
  }

  summary.failed = failedMessageIds.length;
  logJson({ event: 'batch-processed', ...summary });
  return { batchItemFailures: failedMessageIds.map((itemIdentifier) => ({ itemIdentifier })) };
}
