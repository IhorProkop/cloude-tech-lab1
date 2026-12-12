import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';

const RAW_RETENTION_SECONDS = 30 * 24 * 60 * 60;
const QUERY_PAGE_LIMIT = 1000;

const client = new DynamoDBClient({});

function tableName() {
  const name = process.env.RAW_TABLE_NAME;
  if (!name) throw new Error('RAW_TABLE_NAME must be set');
  return name;
}

export function canonicalMeasuredAt(measuredAt) {
  return new Date(measuredAt).toISOString();
}

export async function putRawMeasurement({ sensorId, sensorType, measuredAt, rawBody, receivedAtMs = Date.now() }) {
  try {
    await client.send(
      new PutItemCommand({
        TableName: tableName(),
        Item: {
          sensor_id: { S: sensorId },
          measured_at: { S: canonicalMeasuredAt(measuredAt) },
          sensor_type: { S: sensorType },
          raw_body: { S: rawBody },
          received_at: { S: new Date(receivedAtMs).toISOString() },
          expires_at: { N: String(Math.floor(receivedAtMs / 1000) + RAW_RETENTION_SECONDS) },
        },
        ConditionExpression: 'attribute_not_exists(sensor_id)',
      }),
    );
    return 'stored';
  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') return 'duplicate';
    throw error;
  }
}

export async function queryRawHistory({ sensorId, from, to, limit }) {
  const items = [];
  let exclusiveStartKey;
  do {
    const response = await client.send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: 'sensor_id = :sensor_id AND measured_at BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':sensor_id': { S: sensorId },
          ':from': { S: canonicalMeasuredAt(from) },
          ':to': { S: canonicalMeasuredAt(to) },
        },
        ScanIndexForward: false,
        Limit: Math.min(limit - items.length, QUERY_PAGE_LIMIT),
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(response.Items ?? []));
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey && items.length < limit);
  return items.map((item) => ({
    sensorId: item.sensor_id.S,
    measuredAt: item.measured_at.S,
    sensorType: item.sensor_type?.S,
    rawBody: item.raw_body?.S,
    receivedAt: item.received_at?.S,
  }));
}
