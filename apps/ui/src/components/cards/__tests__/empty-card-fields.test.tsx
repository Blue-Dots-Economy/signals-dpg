import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { resolveCardFields } from '../resolve-card-fields';
import { ItemCard } from '../item-card';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

// Shaped like blue_dot's seeker.
const schema = {
  type: 'object',
  required: ['name', 'location', 'age'],
  properties: {
    name: { type: 'string', title: 'Full Name' },
    gender: { type: 'string', title: 'Gender' },
    location: { type: 'string', title: 'Location' },
    phone: { type: 'string', title: 'Mobile Number' },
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
    expect(defaultKeys({ name: 'Ravi', location: 'Ghaziabad', workExperience: 'Fresher' })).toEqual([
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

describe('resolveCardFields fills blank card slots from the extra fields', () => {
  const ravi = { name: 'Ravi', gender: 'Male', location: 'Ghaziabad', phone: '+919000000123', age: 22 };

  it('fills the empty slots in extra-field order, after the filled default fields', () => {
    expect(defaultKeys(ravi)).toEqual(['location', 'gender', 'phone', 'age']);
  });

  it('does not repeat the heading field as a row', () => {
    expect(defaultKeys(ravi)).not.toContain('name');
  });

  it('moves the filled-in fields out of view more, so nothing shows twice', () => {
    const resolved = resolveCardFields(schema, { ...ravi, languageSpoken: ['Hindi'] }, card);
    expect(resolved.extraRows.map((row) => row.key)).toEqual(['name', 'languageSpoken']);
  });

  it('never shows more rows than the configured default fields', () => {
    expect(defaultKeys({ ...ravi, languageSpoken: ['Hindi'] })).toHaveLength(card.default_fields.length);
  });

  it('follows a configured extra_fields order', () => {
    const resolved = resolveCardFields(schema, ravi, { ...card, extra_fields: ['age', 'gender'] });
    expect(resolved.defaultRows.map((row) => row.key)).toEqual(['location', 'age', 'gender']);
  });

  describe('when every default field is blank', () => {
    const blankDefaults = { name: 'Ravi', gender: 'Male', phone: '+919000000123', age: 22 };

    it('fills the slots from the extras without repeating the heading', () => {
      const resolved = resolveCardFields(schema, blankDefaults, card);
      expect(resolved.defaultRows.map((row) => row.key)).toEqual(['gender', 'phone', 'age']);
      expect(resolved.extraRows.map((row) => row.key)).toEqual(['name']);
    });

    it('shows only fields from a configured extra_fields, within the configured row count', () => {
      const resolved = resolveCardFields(schema, blankDefaults, {
        ...card,
        default_fields: ['natureOfJobsInterestedIn', 'educationCategory'],
        extra_fields: ['age', 'gender'],
      });
      expect(resolved.defaultRows.map((row) => row.key)).toEqual(['age', 'gender']);
      expect(resolved.extraRows).toEqual([]);
    });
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
