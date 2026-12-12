import { setTimeout as delay } from 'node:timers/promises';
import {
  BatchExecuteStatementCommand,
  BeginTransactionCommand,
  CommitTransactionCommand,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { logJson } from './log.mjs';

const RESUME_RETRY_DELAYS_MS = [500, 1000, 1500, 2000, 3000, 3000, 4000, 5000];
const TRANSIENT_ERROR_NAMES = new Set(['DatabaseResumingException', 'DatabaseUnavailableException']);
const TRANSIENT_MESSAGE_PATTERN = /resuming|Communications link failure/i;

const client = new RDSDataClient({});

function readDatabaseTarget() {
  const { DB_CLUSTER_ARN, DB_SECRET_ARN, DB_NAME } = process.env;
  if (!DB_CLUSTER_ARN || !DB_SECRET_ARN || !DB_NAME) {
    throw new Error('DB_CLUSTER_ARN, DB_SECRET_ARN and DB_NAME must be set');
  }
  return { resourceArn: DB_CLUSTER_ARN, secretArn: DB_SECRET_ARN, database: DB_NAME };
}

export function isDatabaseWakingUp(error) {
  if (TRANSIENT_ERROR_NAMES.has(error?.name)) return true;
  return error?.name === 'BadRequestException' && TRANSIENT_MESSAGE_PATTERN.test(String(error.message));
}

async function sendRetryingWhileDatabaseWakes(command) {
  const startedAtMs = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.send(command);
    } catch (error) {
      if (!isDatabaseWakingUp(error) || attempt >= RESUME_RETRY_DELAYS_MS.length) throw error;
      const waitMs = RESUME_RETRY_DELAYS_MS[attempt];
      logJson({
        event: 'database-waking-up',
        error: error.name,
        attempt: attempt + 1,
        waitMs,
        elapsedMs: Date.now() - startedAtMs,
      });
      await delay(waitMs);
    }
  }
}

export async function executeStatement(sql, parameters = [], { transactionId } = {}) {
  return sendRetryingWhileDatabaseWakes(
    new ExecuteStatementCommand({ ...readDatabaseTarget(), sql, parameters, transactionId }),
  );
}

export async function queryJson(sql, parameters = [], { transactionId } = {}) {
  const response = await sendRetryingWhileDatabaseWakes(
    new ExecuteStatementCommand({ ...readDatabaseTarget(), sql, parameters, transactionId, formatRecordsAs: 'JSON' }),
  );
  return response.formattedRecords ? JSON.parse(response.formattedRecords) : [];
}

export async function batchExecuteStatement(sql, parameterSets, { transactionId } = {}) {
  return sendRetryingWhileDatabaseWakes(
    new BatchExecuteStatementCommand({ ...readDatabaseTarget(), sql, parameterSets, transactionId }),
  );
}

export async function inTransaction(work) {
  const { resourceArn, secretArn, database } = readDatabaseTarget();
  const { transactionId } = await sendRetryingWhileDatabaseWakes(
    new BeginTransactionCommand({ resourceArn, secretArn, database }),
  );
  try {
    const result = await work(transactionId);
    await client.send(new CommitTransactionCommand({ resourceArn, secretArn, transactionId }));
    return result;
  } catch (error) {
    await client
      .send(new RollbackTransactionCommand({ resourceArn, secretArn, transactionId }))
      .catch((rollbackError) => logJson({ event: 'rollback-failed', error: rollbackError.name, message: rollbackError.message }));
    throw error;
  }
}

export const sqlParam = {
  text: (name, value) =>
    value === null || value === undefined ? { name, value: { isNull: true } } : { name, value: { stringValue: String(value) } },
  double: (name, value) =>
    value === null || value === undefined ? { name, value: { isNull: true } } : { name, value: { doubleValue: value } },
  long: (name, value) => ({ name, value: { longValue: value } }),
};
