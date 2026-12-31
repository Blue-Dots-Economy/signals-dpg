import { describe, expect, it } from 'vitest';
import type { RJSFSchema } from '@rjsf/utils';
import { optionLabel } from '../resolve-card-fields';

describe('optionLabel (signals-dpg#809)', () => {
  const gender: RJSFSchema = { type: 'string', enum: ['Male', 'Female'], enumNames: ['पुरुष', 'महिला'] } as RJSFSchema;

  it('shows a stored option by its label', () => {
    expect(optionLabel(gender, 'Female')).toBe('महिला');
  });

  it('labels each entry of a multi-value field', () => {
    const langs = { type: 'array', items: { type: 'string', enum: ['Hindi', 'Odia'], enumNames: ['हिन्दी', 'ଓଡ଼ିଆ'] } } as RJSFSchema;
    expect(optionLabel(langs, ['Odia', 'Hindi'])).toEqual(['ଓଡ଼ିଆ', 'हिन्दी']);
  });

  it('leaves unknown values, free text and misaligned enumNames unchanged', () => {
    expect(optionLabel(gender, 'Other')).toBe('Other');
    expect(optionLabel({ type: 'string' }, 'Ramesh')).toBe('Ramesh');
    expect(optionLabel({ enum: ['A', 'B'], enumNames: ['x'] } as RJSFSchema, 'B')).toBe('B');
    expect(optionLabel(undefined, 'x')).toBe('x');
  });
});
