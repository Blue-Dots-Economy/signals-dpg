import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { resolveCardFields } from '../resolve-card-fields';
import { ItemCard } from '../item-card';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

// Shaped like blue_dot's seeker: one required and three optional card fields.
const schema = {
  type: 'object',
  required: ['name', 'location', 'age'],
  properties: {
    name: { type: 'string', title: 'Full Name' },
    location: { type: 'string', title: 'Location' },
    age: { type: 'integer', title: 'Age' },
    natureOfJobsInterestedIn: { type: 'string', title: 'Nature of Jobs Interested In' },
    educationCategory: { type: 'string', title: 'Education Category' },
    workExperience: { type: 'string', title: 'Work Experience' },
    languageSpoken: { type: 'array', title: 'Language Spoken', items: { type: 'string' } },
  },
} as never;

const card = {
  title_field: 'name',
  default_fields: ['location', 'natureOfJobsInterestedIn', 'educationCategory', 'workExperience'],
};

const defaultKeys = (data: Record<string, unknown>) =>
  resolveCardFields(schema, data, card).defaultRows.map((row) => row.key);

describe('resolveCardFields hides card fields with no value', () => {
  it('drops blank default fields and keeps the filled ones in order', () => {
    expect(defaultKeys({ name: 'Ravi', location: 'Ghaziabad', age: 22, workExperience: 'Fresher' })).toEqual([
      'location',
      'workExperience',
    ]);
  });

  it('keeps every default field when all have a value', () => {
    expect(
      defaultKeys({
        name: 'Priya',
        location: 'Noida',
        natureOfJobsInterestedIn: 'Full-time',
        educationCategory: 'ITI',
        workExperience: 'Fresher',
      })
    ).toEqual(['location', 'natureOfJobsInterestedIn', 'educationCategory', 'workExperience']);
  });

  it('treats an empty string, whitespace and an empty list as no value', () => {
    expect(
      defaultKeys({
        name: 'Ravi',
        location: 'Ghaziabad',
        natureOfJobsInterestedIn: '',
        educationCategory: '   ',
        workExperience: null,
        languageSpoken: [],
      })
    ).toEqual(['location']);
  });

  it('keeps a zero, which is a value', () => {
    const resolved = resolveCardFields(
      schema,
      { name: 'Ravi', location: 'Ghaziabad', age: 0 },
      { ...card, default_fields: ['location', 'age'] }
    );
    expect(resolved.defaultRows.map((row) => row.key)).toEqual(['location', 'age']);
  });
});

describe('ItemCard shows no placeholder for a blank field', () => {
  it('renders neither the label nor a dash for blank fields', () => {
    render(
      <ItemCard schema={schema} cardConfig={card} data={{ name: 'Ravi', location: 'Ghaziabad', age: 22 }} />
    );
    expect(screen.getByText('Location')).toBeInTheDocument();
    expect(screen.getByText('Ghaziabad')).toBeInTheDocument();
    expect(screen.queryByText('Nature of Jobs Interested In')).not.toBeInTheDocument();
    expect(screen.queryByText('Education Category')).not.toBeInTheDocument();
    expect(screen.queryByText('Work Experience')).not.toBeInTheDocument();
    expect(screen.queryByText('—')).not.toBeInTheDocument();
  });
});
