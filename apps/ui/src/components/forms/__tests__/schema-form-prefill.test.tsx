// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RJSFSchema } from '@rjsf/utils';
import { SchemaForm } from '../schema-form';

const schema: RJSFSchema = {
  type: 'object',
  properties: { person: { type: 'string', title: 'Person' }, city: { type: 'string', title: 'City' } },
};
const ASHA = { person: 'Asha' };

function form(prefill?: Record<string, string>, formData?: Record<string, unknown>) {
  return <SchemaForm schema={schema} onSubmit={vi.fn()} prefill={prefill} formData={formData} />;
}

describe('SchemaForm prefill', () => {
  it('fills an empty field and leaves one that has a value', () => {
    const saved = { person: 'Ravi' };
    const { rerender } = render(form(ASHA));
    expect(screen.getByLabelText(/person/i)).toHaveValue('Asha');
    rerender(form(ASHA, saved));
    expect(screen.getByLabelText(/person/i)).toHaveValue('Ravi');
  });

  it('takes an untouched suggestion back and keeps what the user typed', async () => {
    const { rerender } = render(form(ASHA));
    await userEvent.type(screen.getByLabelText(/city/i), 'Pune');
    rerender(form(undefined));
    expect(screen.getByLabelText(/person/i)).toHaveValue('');
    expect(screen.getByLabelText(/city/i)).toHaveValue('Pune');
    rerender(form(ASHA));
    expect(screen.getByLabelText(/person/i)).toHaveValue('Asha');
  });

  it('keeps a suggestion the user changed', async () => {
    const { rerender } = render(form(ASHA));
    await userEvent.type(screen.getByLabelText(/person/i), ' K');
    rerender(form(undefined));
    expect(screen.getByLabelText(/person/i)).toHaveValue('Asha K');
  });

  it('does not put back a suggestion the user cleared', async () => {
    const { rerender } = render(form(ASHA));
    await userEvent.clear(screen.getByLabelText(/person/i));
    rerender(form(ASHA));
    expect(screen.getByLabelText(/person/i)).toHaveValue('');
  });
});
