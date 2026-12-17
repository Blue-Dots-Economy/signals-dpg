import { describe, it, expect } from 'vitest';
import type { RJSFSchema } from '@rjsf/utils';
import { formatCardValue, resolveCardFields } from '../resolve-card-fields';

const salarySchema: RJSFSchema = {
  type: 'object',
  title: 'Annual Salary (INR)',
  properties: {
    min: { type: 'number', title: 'Minimum' },
    max: { type: 'number', title: 'Maximum' },
    currency: { type: 'string', title: 'Currency' },
  },
};

describe('object-valued card fields', () => {
  it('shows each part with its schema title instead of [object Object]', () => {
    expect(formatCardValue({ min: 180000, max: 240000, currency: 'INR' }, 'object', salarySchema))
      .toBe('Minimum: 180000 · Maximum: 240000 · Currency: INR');
  });

  it('falls back to humanised keys without a schema and skips empty parts', () => {
    expect(formatCardValue({ min: 180000, max: null, currency: 'INR' }, 'object'))
      .toBe('Min: 180000 · Currency: INR');
  });

  it('renders an empty object as a dash', () => {
    expect(formatCardValue({}, 'object', salarySchema)).toBe('—');
  });

  it('carries the field schema on the row, also under "view more", so the card can format it', () => {
    const schema: RJSFSchema = { type: 'object', properties: { role: { type: 'string', title: 'Role' }, salary: salarySchema } };
    const card = resolveCardFields(schema, { role: 'Tailor', salary: { min: 1, max: 2, currency: 'INR' } }, { default_fields: ['role'] } as never);
    const row = [...card.defaultRows, ...card.extraRows].find((r) => r.key === 'salary');
    expect(card.extraRows.map((r) => r.key)).toContain('salary');
    expect(row && formatCardValue(row.value, row.type, row.schema)).toBe('Minimum: 1 · Maximum: 2 · Currency: INR');
  });
});
