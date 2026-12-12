export function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function describeOutOfRange(sensorType, value, unit, { min, max }) {
  if (value >= min && value <= max) return null;
  return `${sensorType} ${value} ${unit} outside normal range ${min}..${max} ${unit}`;
}
