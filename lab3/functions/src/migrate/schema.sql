CREATE TABLE IF NOT EXISTS measurements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sensor_id text NOT NULL CHECK (char_length(sensor_id) BETWEEN 1 AND 64),
  sensor_type text NOT NULL,
  value double precision NOT NULL,
  unit text NOT NULL,
  normalized_value double precision NOT NULL,
  normalized_unit text NOT NULL,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  measured_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  delta double precision,
  is_anomaly boolean NOT NULL DEFAULT false,
  anomaly_reason text,
  CONSTRAINT measurements_sensor_measured_at_key UNIQUE (sensor_id, measured_at)
);

ALTER TABLE measurements ADD COLUMN IF NOT EXISTS object_key text;

ALTER TABLE measurements DROP CONSTRAINT IF EXISTS measurements_sensor_type_check;

ALTER TABLE measurements ADD CONSTRAINT measurements_sensor_type_check
  CHECK (sensor_type IN ('temperature', 'humidity', 'illuminance', 'camera'));

ALTER TABLE measurements DROP CONSTRAINT IF EXISTS measurements_object_key_check;

ALTER TABLE measurements ADD CONSTRAINT measurements_object_key_check
  CHECK ((sensor_type = 'camera') = (object_key IS NOT NULL));
