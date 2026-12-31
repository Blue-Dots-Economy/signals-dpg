import { describe, expect, it } from 'vitest';
import { parseNetworkConfigDocument } from '@dpg/schemas';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withoutContactFields } from '../profile_details';
import { profileAbilities, requestNeeds, startableActions, type VoiceStanding } from '../profile_rules';
import type { VoiceProfile } from '../voice_caller';

const file = fileURLToPath(new URL('../../../../../../examples/schemas/blue_dot/network.json', import.meta.url));
const config = parseNetworkConfigDocument(JSON.parse(readFileSync(file, 'utf8')));

const profile = (over: Partial<VoiceProfile> = {}): VoiceProfile => ({
  item_id: 'p1',
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  lifecycle_status: 'live',
  owner_id: 'o1',
  relation: 'owner',
  ...over,
});
const standing = (over: Partial<VoiceStanding> = {}): VoiceStanding => ({
  caller: { has_age: true, terms_current: true },
  owner: { has_age: true, consent_withdrawn: false },
  profile_consent_withdrawn: false,
  ...over,
});
const noOwnerConsent = { owner: { has_age: true, consent_withdrawn: true } };

describe('requestNeeds', () => {
  it('asks the caller only for what the caller can give', () => {
    const contact = profile({ relation: 'contact' });
    expect(requestNeeds(config, profile(), standing())).toEqual([]);
    expect(requestNeeds(config, profile(), standing(noOwnerConsent))).toEqual(['CONSENT_REQUIRED']);
    expect(requestNeeds(config, contact, standing(noOwnerConsent))).toEqual(['OWNER_ACTION_NEEDED']);
    const newContact = standing({ caller: { has_age: false, terms_current: false } });
    expect(requestNeeds(config, contact, newContact)).toEqual(['AGE_REQUIRED', 'CONSENT_REQUIRED']);
  });

  it('needs the owner to have an age only where the network protects minors', () => {
    const ageless = standing({ owner: { has_age: false, consent_withdrawn: false } });
    expect(requestNeeds(config, profile(), ageless)).toEqual(['AGE_REQUIRED']);
    expect(requestNeeds(config, profile({ relation: 'contact' }), ageless)).toEqual(['OWNER_ACTION_NEEDED']);
    const posting = profile({ item_domain: 'provider', item_type: 'job_posting_1.0' });
    expect(requestNeeds(config, posting, ageless)).toEqual([]);
  });
});

describe('profileAbilities', () => {
  it('lets a named contact do everything but edit', () => {
    expect(profileAbilities(config, profile(), standing())).toEqual(['edit', 'pause', 'start_request', 'answer_request']);
    expect(profileAbilities(config, profile({ relation: 'contact' }), standing())).toEqual(['pause', 'start_request', 'answer_request']);
  });

  it('offers unpause on a paused profile, unless consent for it was withdrawn', () => {
    const paused = profile({ lifecycle_status: 'paused' });
    expect(profileAbilities(config, paused, standing())).toEqual(['edit', 'unpause']);
    expect(profileAbilities(config, paused, standing({ profile_consent_withdrawn: true }))).toEqual(['edit']);
    expect(profileAbilities(config, paused, standing(noOwnerConsent))).toEqual([]);
  });

  it('offers no pause on a network that turned it off', () => {
    expect(profileAbilities({ ...config, pause_enabled: false }, profile(), standing())).not.toContain('pause');
  });
});

describe('startableActions', () => {
  it('lists the kinds of request and what each asks for', () => {
    const posting = startableActions(config, profile({ item_domain: 'provider', item_type: 'job_posting_1.0' }));
    const invite = posting.find((a) => a.to_domain === 'seeker');
    expect(invite).toMatchObject({ action_type: 'connect', shares_contact: true });
    expect(invite?.fields).toContainEqual({
      name: 'interview_mode',
      type: 'string',
      format: undefined,
      options: ['in_person', 'online', 'phone'],
      required: true,
    });
    expect(invite?.fields.find((f) => f.name === 'message_to_candidate')?.required).toBe(false);
  });
});

describe('withoutContactFields', () => {
  it('drops declared contact fields and any other field that holds one', () => {
    const kept = { role: 'Welder', salary: '10000-15000', pincode: '580001', hiringManagerName: 'Asha' };
    const state = {
      ...kept,
      hiringManagerPhoneNumber: '98450 00000',
      hiringManagerEmail: 'not typed properly',
      whatsapp: '+91 98450-00000',
      branches: [{ city: 'Hubli', mail: 'a@b.in' }],
    };
    expect(withoutContactFields(config, 'provider', state)).toEqual(kept);
  });
});
