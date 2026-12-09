import { describe, expect, it } from 'vitest';
import { hiddenFields, isFieldVisible } from '../show_if';

describe('isFieldVisible', () => {
  it('shows a field without a rule', () => {
    expect(isFieldVisible({ type: 'string' }, {})).toBe(true);
  });

  it('matches a single value and a multi-select control', () => {
    const field = { 'x-show-if': { qualification: ['ITI'] } };
    expect(isFieldVisible(field, { qualification: 'ITI' })).toBe(true);
    expect(isFieldVisible(field, { qualification: 'Graduate' })).toBe(false);
    expect(isFieldVisible(field, { qualification: ['Graduate', 'ITI'] })).toBe(true);
    expect(isFieldVisible(field, {})).toBe(false);
  });
});

describe('hiddenFields', () => {
  it('hides dependents of a hidden control', () => {
    const properties = {
      qualification: { type: 'string' },
      iti_trade: { 'x-show-if': { qualification: ['ITI'] } },
      trade_years: { 'x-show-if': { iti_trade: ['Welder'] } },
    };
    expect(hiddenFields(properties, { qualification: 'Graduate', iti_trade: 'Welder', trade_years: '2' })).toEqual([
      'iti_trade',
      'trade_years',
    ]);
    expect(hiddenFields(properties, { qualification: 'ITI', iti_trade: 'Welder' })).toEqual([]);
  });
});
