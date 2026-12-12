import { InvalidMeasurementError } from '../../shared/errors.mjs';
import { describeOutOfRange, roundTo } from './range.mjs';

const LUX_PER_FOOT_CANDLE = 10.764;

const LUX_CONVERTERS = {
  lx: (value) => value,
  fc: (value) => value * LUX_PER_FOOT_CANDLE,
};

const NORMAL_RANGE_LUX = { min: 0, max: 120000 };
const JUMP_THRESHOLD_LUX = 20000;

export function processIlluminance({ value, unit }) {
  const toLux = LUX_CONVERTERS[unit];
  if (!toLux) {
    throw new InvalidMeasurementError(`unit "${unit}" is not valid for illuminance, expected lx or fc`);
  }
  const lux = roundTo(toLux(value), 3);
  return {
    normalizedValue: lux,
    normalizedUnit: 'lx',
    jumpThreshold: JUMP_THRESHOLD_LUX,
    rangeAnomalyReason: describeOutOfRange('illuminance', lux, 'lx', NORMAL_RANGE_LUX),
  };
}
