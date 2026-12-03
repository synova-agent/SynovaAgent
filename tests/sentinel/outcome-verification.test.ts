import { describe, expect, it } from 'vitest';
import { computeOutcomeVerdict } from '../../src/sentinel/outcome-verification';

const expected = (comparator: 'gte' | 'lte' | 'eq', target = 20, tolerance = 0) => ({
  comparator,
  target,
  tolerance,
});

describe('#1537 §5.8 computeOutcomeVerdict', () => {
  it('gte：容差内命中，未命中但相对基线改善为 deviation', () => {
    expect(computeOutcomeVerdict(expected('gte', 20, 2), { value: 8 }, { value: 18 }))
      .toEqual({ verdict: 'hit', comparison: { delta: -2, deltaPct: -10 }, gaps: [] });
    expect(computeOutcomeVerdict(expected('gte'), { value: 8 }, { value: 18 }))
      .toEqual({ verdict: 'deviation', comparison: { delta: -2, deltaPct: -10 }, gaps: [] });
  });

  it('gte：低于目标且低于基线为 reverse；基线缺失永不 reverse', () => {
    expect(computeOutcomeVerdict(expected('gte'), { value: 19 }, { value: 18 }).verdict).toBe('reverse');
    expect(computeOutcomeVerdict(expected('gte'), null, { value: 18 }))
      .toEqual({ verdict: 'deviation', comparison: { delta: -2, deltaPct: -10 }, gaps: ['basis_missing'] });
    expect(computeOutcomeVerdict(expected('gte'), { value: null }, { value: 18 }).verdict).toBe('deviation');
  });

  it('lte：目标加容差判定命中，反向恶化判定 reverse', () => {
    expect(computeOutcomeVerdict(expected('lte', 20, 2), { value: 30 }, { value: 22 }).verdict).toBe('hit');
    expect(computeOutcomeVerdict(expected('lte'), { value: 25 }, { value: 21 }).verdict).toBe('deviation');
    expect(computeOutcomeVerdict(expected('lte'), { value: 19 }, { value: 21 }).verdict).toBe('reverse');
  });

  it('eq：距离目标比基线更远为 reverse，容差内为 hit', () => {
    expect(computeOutcomeVerdict(expected('eq', 20, 1), { value: 10 }, { value: 19 }).verdict).toBe('hit');
    expect(computeOutcomeVerdict(expected('eq'), { value: 22 }, { value: 21 }).verdict).toBe('deviation');
    expect(computeOutcomeVerdict(expected('eq'), { value: 21 }, { value: 23 }).verdict).toBe('reverse');
  });

  it('缺失读数保留 no_reading/value_missing，绝不按 0 比较', () => {
    expect(computeOutcomeVerdict(expected('gte'), { value: 8 }, { value: null }, ['no_reading']))
      .toEqual({ verdict: 'unknown', comparison: { delta: null, deltaPct: null }, gaps: ['no_reading'] });
    expect(computeOutcomeVerdict(expected('gte'), { value: 8 }, { value: null }, ['value_missing']))
      .toEqual({ verdict: 'unknown', comparison: { delta: null, deltaPct: null }, gaps: ['value_missing'] });
  });

  it('target=0 时 deltaPct=null；非有限输入显式抛错', () => {
    expect(computeOutcomeVerdict(expected('gte', 0), null, { value: 1 }).comparison)
      .toEqual({ delta: 1, deltaPct: null });
    for (const run of [
      () => computeOutcomeVerdict(expected('gte', Number.NaN), null, { value: 1 }),
      () => computeOutcomeVerdict(expected('gte', 20, Number.POSITIVE_INFINITY), null, { value: 1 }),
      () => computeOutcomeVerdict(expected('gte'), { value: Number.NaN }, { value: 1 }),
      () => computeOutcomeVerdict(expected('gte'), null, { value: Number.POSITIVE_INFINITY }),
    ]) {
      expect(run).toThrow(/finite|有限/);
    }
  });
});
