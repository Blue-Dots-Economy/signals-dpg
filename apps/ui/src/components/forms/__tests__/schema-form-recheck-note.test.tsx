import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { RJSFSchema } from '@rjsf/utils';
import { SchemaForm } from '../schema-form';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, d?: string) => (typeof d === 'string' ? d : key) }) }));

const schema = {
  type: 'object',
  properties: {
    gender: { type: 'string', title: 'Gender', enum: ['Female', 'Male'] },
    age: { type: 'string', title: 'Age' },
  },
} as RJSFSchema;

const formContext = { verification: { requiredFields: [], verifiedValues: {}, pendingRecheck: ['gender', 'age'], profilePending: true } };

describe('SchemaForm recheck note', () => {
  it('describes a select field and a text field in check again with the note', () => {
    render(<SchemaForm schema={schema} formData={{ gender: 'Female', age: '30' }} formContext={formContext} onSubmit={vi.fn()} submitButtonText="Save" />);
    expect(screen.getByRole('combobox', { name: /Gender/ })).toHaveAccessibleDescription('verification.recheck_note');
    expect(screen.getByRole('textbox', { name: /Age/ })).toHaveAccessibleDescription('verification.recheck_note');
  });
});
