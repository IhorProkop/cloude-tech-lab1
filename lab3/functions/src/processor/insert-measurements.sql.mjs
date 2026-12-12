export const INSERT_MEASUREMENT_SQL = `
WITH incoming AS (
  SELECT CAST(:sensor_id AS text) AS sensor_id,
         CAST(:sensor_type AS text) AS sensor_type,
         CAST(:value AS double precision) AS value,
         CAST(:unit AS text) AS unit,
         CAST(:normalized_value AS double precision) AS normalized_value,
         CAST(:normalized_unit AS text) AS normalized_unit,
         CAST(:lat AS double precision) AS lat,
         CAST(:lon AS double precision) AS lon,
         CAST(:measured_at AS timestamptz) AS measured_at,
         CAST(:jump_threshold AS double precision) AS jump_threshold,
         CAST(:range_anomaly_reason AS text) AS range_anomaly_reason,
         CAST(:object_key AS text) AS object_key,
         CAST(:received_at AS timestamptz) AS received_at
),
with_delta AS (
  SELECT incoming.*,
         incoming.normalized_value - previous.normalized_value AS delta
    FROM incoming
    LEFT JOIN LATERAL (
      SELECT stored.normalized_value
        FROM measurements AS stored
       WHERE stored.sensor_id = incoming.sensor_id
         AND stored.measured_at < incoming.measured_at
       ORDER BY stored.measured_at DESC
       LIMIT 1
    ) AS previous ON true
),
evaluated AS (
  SELECT with_delta.*,
         CASE
           WHEN abs(delta) > jump_threshold
           THEN format('jump of %s %s exceeds %s %s', round(delta::numeric, 3), normalized_unit, jump_threshold, normalized_unit)
         END AS jump_anomaly_reason
    FROM with_delta
)
INSERT INTO measurements (
  sensor_id, sensor_type, value, unit, normalized_value, normalized_unit,
  lat, lon, measured_at, received_at, delta, is_anomaly, anomaly_reason, object_key
)
SELECT sensor_id, sensor_type, value, unit, normalized_value, normalized_unit,
       lat, lon, measured_at, received_at, delta,
       range_anomaly_reason IS NOT NULL OR jump_anomaly_reason IS NOT NULL,
       NULLIF(concat_ws('; ', range_anomaly_reason, jump_anomaly_reason), ''),
       object_key
  FROM evaluated
ON CONFLICT (sensor_id, measured_at) DO NOTHING
`;

export function buildInsertedByBatchSql(keyCount) {
  const keys = Array.from(
    { length: keyCount },
    (_, index) => `(CAST(:sensor_id_${index} AS text), CAST(:measured_at_${index} AS timestamptz))`,
  );
  return `
SELECT sensor_type, count(*) AS stored, count(*) FILTER (WHERE is_anomaly) AS anomalies
  FROM measurements
 WHERE received_at = CAST(:batch_received_at AS timestamptz)
   AND (sensor_id, measured_at) IN (${keys.join(', ')})
 GROUP BY sensor_type
`;
}
