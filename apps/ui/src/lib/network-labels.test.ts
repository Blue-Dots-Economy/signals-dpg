import { describe, expect, it } from 'vitest';
import type { DotNetworkSchema } from '@/engine/types';
import { localizeNetwork, localizeSchema } from './network-labels';

// JSON round trip: the fixture carries `enumNames`, which JSONSchema7 does not declare.
const network: DotNetworkSchema = JSON.parse(JSON.stringify({
  id: 'blue_dot',
  display_name: 'Blue Dots',
  description: 'Jobs network.',
  schema_standard: 'x',
  domains: [
    {
      id: 'seeker',
      description: 'People looking for jobs.',
      my_items_label: 'My Actions',
      profile_completion_prompt: { heading: 'Complete your profile', body: 'Fill in the details.' },
      item_schemas: {
        'profile_1.0': {
          title: 'Seeker profile',
          'x-form-layout': { sections: [{ title: 'Personal Details', fields: ['gender'] }] },
          properties: {
            gender: { type: 'string', title: 'Gender', enum: ['Male', 'Female'] },
            languages: { type: 'array', title: 'Languages', items: { type: 'string', enum: ['Hindi', 'Kannada'] } },
            edu: { type: 'string', title: 'Education', enum: ['School', 'PU College', 'College'], enumNames: ['School', 'College'] },
          },
        },
      },
    },
  ],
  actions: {
    apply: {
      description: 'Apply to a job.',
      interactions: [{ from_domain: 'seeker', to_domain: 'provider', requirement_schema: { title: 'Application', properties: { note: { type: 'string', title: 'Note' } } } }],
    },
  },
}));

const hi = {
  network: { description: 'नौकरी नेटवर्क।' },
  domains: { seeker: { description: 'नौकरी ढूँढ रहे लोग।', my_items_label: 'मेरी क्रियाएं', profile_completion_prompt: { heading: 'अपनी प्रोफ़ाइल पूरी करें' } } },
  schemas: {
    'seeker/profile_1.0': {
      title: 'खोजकर्ता प्रोफ़ाइल',
      sections: { 'Personal Details': 'व्यक्तिगत विवरण' },
      properties: {
        gender: { title: 'लिंग', enum: { Female: 'महिला' } },
        languages: { items: { enum: { Hindi: 'हिन्दी' } } },
        edu: { enum: { School: 'स्कूल' } },
      },
    },
  },
  actions: { apply: { interactions: { 'seeker->provider': { requirement_schema: { properties: { note: { title: 'टिप्पणी' } } } } } } },
};

describe('localizeNetwork', () => {
  const out = localizeNetwork(network, hi);
  const domain = out.domains[0];
  const schema = domain?.item_schemas?.['profile_1.0'];
  const props = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;

  it('translates network, domain and prompt text', () => {
    expect(out.description).toBe('नौकरी नेटवर्क।');
    expect(out.display_name).toBe('Blue Dots');
    expect(domain?.description).toBe('नौकरी ढूँढ रहे लोग।');
    expect(domain?.my_items_label).toBe('मेरी क्रियाएं');
    expect(domain?.profile_completion_prompt).toEqual({ heading: 'अपनी प्रोफ़ाइल पूरी करें', body: 'Fill in the details.' });
  });

  it('translates titles and section names, and labels options without changing stored values', () => {
    expect(schema?.title).toBe('खोजकर्ता प्रोफ़ाइल');
    expect(Reflect.get(schema ?? {}, 'x-form-layout')).toEqual({ sections: [{ title: 'व्यक्तिगत विवरण', fields: ['gender'] }] });
    expect(props.gender).toMatchObject({ title: 'लिंग', enum: ['Male', 'Female'], enumNames: ['Male', 'महिला'] });
    expect(props.languages?.items).toMatchObject({ enum: ['Hindi', 'Kannada'], enumNames: ['हिन्दी', 'Kannada'] });
  });

  it('does not use an enumNames list that misses options', () => {
    expect(props.edu?.enumNames).toEqual(['स्कूल', 'PU College', 'College']);
  });

  it('translates action form fields', () => {
    const req = out.actions.apply?.interactions[0]?.requirement_schema;
    expect((req?.properties as Record<string, { title: string }>).note?.title).toBe('टिप्पणी');
    expect(req?.title).toBe('Application');
  });

  it('leaves the input untouched and returns it as is without labels', () => {
    expect(network.domains[0]?.description).toBe('People looking for jobs.');
    expect(localizeNetwork(network, null)).toBe(network);
  });
});

describe('localizeSchema', () => {
  it('ignores blank translations', () => {
    expect(localizeSchema({ title: 'Profile' }, { title: '  ' }).title).toBe('Profile');
  });
});
