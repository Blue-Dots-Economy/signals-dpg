// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RJSFSchema } from '@rjsf/utils';
import { SchemaForm } from '../schema-form';

function schemaTitled(title: string): RJSFSchema {
  return { type: 'object', properties: { city: { type: 'string', title } } };
}

describe('SchemaForm schema swap', () => {
  it('keeps what the user typed when the schema is replaced by a translated copy', async () => {
    const formData = {};
    const { rerender } = render(<SchemaForm schema={schemaTitled('City')} formData={formData} onSubmit={vi.fn()} />);
    await userEvent.type(screen.getByLabelText(/city/i), 'Pune');
    rerender(<SchemaForm schema={schemaTitled('शहर')} formData={formData} onSubmit={vi.fn()} />);
    expect(screen.getByLabelText(/शहर/)).toHaveValue('Pune');
  });

  it('keeps a typed value over a prefill when the schema is replaced', async () => {
    const formData = {};
    const prefill = { city: 'Delhi' };
    const { rerender } = render(
      <SchemaForm schema={schemaTitled('City')} formData={formData} prefill={prefill} onSubmit={vi.fn()} />,
    );
    await userEvent.clear(screen.getByLabelText(/city/i));
    rerender(<SchemaForm schema={schemaTitled('शहर')} formData={formData} prefill={prefill} onSubmit={vi.fn()} />);
    expect(screen.getByLabelText(/शहर/)).toHaveValue('');
  });

  it('re-seeds when a new formData arrives', async () => {
    const schema = schemaTitled('City');
    const { rerender } = render(<SchemaForm schema={schema} formData={{}} onSubmit={vi.fn()} />);
    await userEvent.type(screen.getByLabelText(/city/i), 'Pune');
    rerender(<SchemaForm schema={schema} formData={{ city: 'Mysuru' }} onSubmit={vi.fn()} />);
    expect(screen.getByLabelText(/city/i)).toHaveValue('Mysuru');
  });
});
