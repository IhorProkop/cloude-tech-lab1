const SENSOR_DEFINITIONS = [
  {
    sensorId: 'temp-lviv-01',
    sensorType: 'temperature',
    unit: 'C',
    location: { lat: 49.8419, lon: 24.0315 },
    baseValue: 3,
    driftStep: 0.05,
    maxDeviation: 5,
    decimals: 2,
    anomalyRanges: [
      [62, 85],
      [-60, -42],
    ],
  },
  {
    sensorId: 'hum-lviv-01',
    sensorType: 'humidity',
    unit: '%',
    location: { lat: 49.8327, lon: 23.9421 },
    baseValue: 78,
    driftStep: 0.15,
    maxDeviation: 12,
    decimals: 1,
    anomalyRanges: [
      [104, 130],
      [-15, -2],
    ],
  },
  {
    sensorId: 'lux-lviv-01',
    sensorType: 'illuminance',
    unit: 'lx',
    location: { lat: 49.8484, lon: 24.0222 },
    baseValue: 18000,
    driftStep: 150,
    maxDeviation: 8000,
    decimals: 0,
    anomalyRanges: [[125000, 160000]],
  },
];

const MEAN_REVERSION = 0.01;

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function randomBetween(random, min, max) {
  return min + random() * (max - min);
}

export function createSensor(definition, { intervalMs, anomalyRate, random = Math.random }) {
  let currentValue = definition.baseValue;
  let lastMeasuredAtMs = 0;

  function driftValue() {
    const step = (random() * 2 - 1) * definition.driftStep;
    const pullToBase = (definition.baseValue - currentValue) * MEAN_REVERSION;
    const lowerBound = definition.baseValue - definition.maxDeviation;
    const upperBound = definition.baseValue + definition.maxDeviation;
    currentValue = Math.min(upperBound, Math.max(lowerBound, currentValue + step + pullToBase));
    return currentValue;
  }

  function anomalyValue() {
    const ranges = definition.anomalyRanges;
    const [min, max] = ranges[Math.floor(random() * ranges.length)];
    return randomBetween(random, min, max);
  }

  function measure(atMs) {
    const measuredAtMs = Math.max(atMs, lastMeasuredAtMs + 1);
    lastMeasuredAtMs = measuredAtMs;
    const isAnomaly = random() < anomalyRate;
    const normalValue = driftValue();
    const value = isAnomaly ? anomalyValue() : normalValue;
    return {
      sensor_id: definition.sensorId,
      sensor_type: definition.sensorType,
      value: roundTo(value, definition.decimals),
      unit: definition.unit,
      location: { ...definition.location },
      measured_at: new Date(measuredAtMs).toISOString(),
    };
  }

  return {
    sensorId: definition.sensorId,
    sensorType: definition.sensorType,
    intervalMs,
    measure,
  };
}

export function createLvivSensors({ intervalsMs, anomalyRate }) {
  return SENSOR_DEFINITIONS.map((definition) =>
    createSensor(definition, { intervalMs: intervalsMs[definition.sensorType], anomalyRate }),
  );
}
