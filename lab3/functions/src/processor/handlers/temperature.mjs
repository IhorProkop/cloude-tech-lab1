import { InvalidMeasurementError } from '../../shared/errors.mjs';
import { describeOutOfRange, roundTo } from './range.mjs';

const CELSIUS_CONVERTERS = {
  C: (value) => value,
  '°C': (value) => value,
  F: (value) => ((value - 32) * 5) / 9,
  '°F': (value) => ((value - 32) * 5) / 9,
  K: (value) => value - 273.15,
};

const NORMAL_RANGE_CELSIUS = { min: -40, max: 60 };
const JUMP_THRESHOLD_CELSIUS = 5;

export function processTemperature({ value, unit }) {
  const toCelsius = CELSIUS_CONVERTERS[unit];
  if (!toCelsius) {
    throw new InvalidMeasurementError(`unit "${unit}" is not valid for temperature, expected C, F or K`);
  }
  const celsius = roundTo(toCelsius(value), 3);
  return {
    normalizedValue: celsius,
    normalizedUnit: 'C',
    jumpThreshold: JUMP_THRESHOLD_CELSIUS,
    rangeAnomalyReason: describeOutOfRange('temperature', celsius, 'C', NORMAL_RANGE_CELSIUS),
  };
}
