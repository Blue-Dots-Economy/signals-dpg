import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildEnglishLabels,
  enumNamesOf,
  localeFileLabels,
  mergeLabels,
  NetworkConfigSchema,
  NetworkLabelsBodySchema,
  NetworkLanguagesSchema,
  NetworkLocaleFileSchema,
  type LabelTree,
} from '../index';

const blueDot: unknown = JSON.parse(
  readFileSync(new URL('../../../../examples/schemas/blue_dot/network.json', import.meta.url), 'utf8'),
);

const at = (tree: LabelTree, ...path: string[]): unknown =>
  path.reduce<unknown>((node, key) => (typeof node === 'object' && node !== null && key in node ? Object(node)[key] : undefined), tree);

describe('buildEnglishLabels', () => {
  const en = buildEnglishLabels(blueDot);

  it('takes field titles, descriptions and section titles from each item schema', () => {
    expect(at(en, 'schemas', 'seeker/profile_1.0', 'properties', 'gender', 'title')).toBe('Gender');
    expect(at(en, 'schemas', 'seeker/profile_1.0', 'properties', 'educationCategory', 'description')).toBe('Select your education category');
    expect(at(en, 'schemas', 'seeker/profile_1.0', 'sections', 'Personal Details')).toBe('Personal Details');
  });

  it('labels each option by its stored value, using enumNames when present', () => {
    expect(at(en, 'schemas', 'seeker/profile_1.0', 'properties', 'gender', 'enum', 'Female')).toBe('Female');
    expect(at(en, 'schemas', 'seeker/profile_1.0', 'properties', 'educationCategory', 'enum', 'ITI')).toBe('ITI');
  });

  it('covers array options, domain text and action forms', () => {
    expect(at(en, 'schemas', 'seeker/profile_1.0', 'properties', 'languageSpoken', 'items', 'enum', 'Hindi')).toBe('Hindi (हिन्दी)');
    expect(at(en, 'domains', 'seeker', 'description')).toBe('People looking for jobs.');
    expect(at(en, 'domains', 'seeker', 'profile_completion_prompt', 'heading')).toBe('Complete your profile to get discovered');
    expect(at(buildEnglishLabels({ id: 'n', domains: [{ id: 'provider', label: 'Service Provider', my_items_label: 'My Services' }] }), 'domains', 'provider')).toEqual({
      label: 'Service Provider',
      my_items_label: 'My Services',
    });
    expect(at(en, 'actions', 'apply', 'interactions', 'seeker->provider', 'requirement_schema', 'title')).toBe('Job Application Requirement');
  });

  it('ignores enumNames that do not name every option, so no option gets another one\'s name', () => {
    const en = buildEnglishLabels({
      id: 'n',
      domains: [{ id: 'seeker', item_schemas: { 'p_1.0': { properties: { edu: { enum: ['School', 'PU College', 'College'], enumNames: ['School', 'College'] } } } } }],
    });
    expect(at(en, 'schemas', 'seeker/p_1.0', 'properties', 'edu', 'enum')).toEqual({ School: 'School', 'PU College': 'PU College', College: 'College' });
  });

  it('skips empty text instead of emitting blank labels', () => {
    expect(buildEnglishLabels({ id: 'x', description: '  ', domains: [] })).toEqual({});
  });
});

describe('enumNamesOf', () => {
  it('returns enumNames only when it names every option with a string', () => {
    expect(enumNamesOf({ enum: ['a', 'b'], enumNames: ['A', 'B'] })).toEqual(['A', 'B']);
    expect(enumNamesOf({ enum: ['a', 'b'], enumNames: ['A'] })).toBeNull();
    expect(enumNamesOf({ enum: ['a', 'b'], enumNames: ['A', 2] })).toBeNull();
    expect(enumNamesOf({ enum: ['a'] })).toBeNull();
    expect(enumNamesOf(undefined)).toBeNull();
  });
});

describe('mergeLabels', () => {
  const base: LabelTree = { title: 'Gender', enum: { Male: 'Male', Female: 'Female' } };

  it('lays translations over English and keeps English where a translation is missing or empty', () => {
    expect(mergeLabels(base, { title: 'लिंग', enum: { Female: 'महिला', Male: '' } })).toEqual({
      title: 'लिंग',
      enum: { Male: 'Male', Female: 'महिला' },
    });
  });

  it('drops a translated key that network.json no longer has', () => {
    expect(mergeLabels(base, { removedField: 'x', enum: { Other: 'अन्य' } })).toEqual(base);
  });
});

describe('locale file and languages schemas', () => {
  it('accepts a nested label file with a review list, and strips the list for users', () => {
    const file = NetworkLocaleFileSchema.parse({ schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } }, _review: { pending: ['schemas'] } });
    expect(localeFileLabels(file)).toEqual({ schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } } });
  });

  it('parses a labels response body and rejects a malformed one', () => {
    expect(NetworkLabelsBodySchema.safeParse({ network_id: 'blue_dot', locale: 'hi', labels: { network: { description: 'x' } } }).success).toBe(true);
    expect(NetworkLabelsBodySchema.safeParse({ network_id: 'blue_dot', locale: 'hi', labels: { network: 1 } }).success).toBe(false);
  });

  it('rejects a label that is not text', () => {
    expect(NetworkLocaleFileSchema.safeParse({ schemas: { x: { title: 3 } } }).success).toBe(false);
  });

  it('requires the default language to be supported, in lower-case codes', () => {
    expect(NetworkLanguagesSchema.safeParse({ default: 'en', supported: ['en', 'hi'] }).success).toBe(true);
    expect(NetworkLanguagesSchema.safeParse({ default: 'hi', supported: ['en'] }).success).toBe(false);
    expect(NetworkLanguagesSchema.safeParse({ default: 'en', supported: ['EN'] }).success).toBe(false);
  });

  it('lets network.json declare its languages', () => {
    const parsed = NetworkConfigSchema.parse({ id: 'n', languages: { default: 'en', supported: ['en', 'mr'] } });
    expect(parsed.languages?.supported).toEqual(['en', 'mr']);
  });
});
