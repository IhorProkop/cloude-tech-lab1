import { InvalidMeasurementError } from '../../shared/errors.mjs';
import { describeOutOfRange, roundTo } from './range.mjs';

const NORMAL_RANGE_PERCENT = { min: 0, max: 100 };
const JUMP_THRESHOLD_PERCENT = 10;

export function processHumidity({ value, unit }) {
  if (unit !== '%') {
    throw new InvalidMeasurementError(`unit "${unit}" is not valid for humidity, expected %`);
  }
  const percent = roundTo(value, 3);
  return {
    normalizedValue: percent,
    normalizedUnit: '%',
    jumpThreshold: JUMP_THRESHOLD_PERCENT,
    rangeAnomalyReason: describeOutOfRange('humidity', percent, '%', NORMAL_RANGE_PERCENT),
  };
}
