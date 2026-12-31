import type { FastifyRequest } from 'fastify';
import type { VoiceCallerDetails, VoiceConsent } from '@dpg/schemas';
import {
  notifyAggregatorInit,
  signUpAndOnboardUser,
  writeExistingAccountState,
} from '@/services/accounts/onboard_account';
import { findAccountById, readContact, updateContact } from '@/services/accounts/account_store';
import { defaultAggregatorFor } from '@/services/aggregator/default_aggregator';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import { hasAcceptedTermsAndPrivacy } from '@/services/consent_acceptance';
import { resolveConsentVersion } from '@/services/consent_version';
import { db } from '@api/db/postgres/drizzle_config';
import { getNetworkConfigById } from '@/network_configs';
import { guardianConsentRequired, isMinor } from '@/services/minor';
import { recordParticipantConsent, type ComplianceEntry } from '@/services/participant_consent';
import { parseMobilePhone } from '@/services/phone';
import { requestActor } from '@/utils/audit_actor';
import { publishItemEvents } from '@/utils/publish_item_event';
import { CALLER_REFUSALS, type VoiceRefusal } from '@/utils/voice_answer';
import type { VoiceCaller } from './voice_caller';

export type KnownCaller = VoiceCaller & { account_id: string };

const COMPLIANCE_KEYS = {
  platform_terms: 'user_terms',
  privacy: 'user_privacy',
  profile_creation: 'profile_creation',
} satisfies Record<VoiceConsent, string>;

export const asCompliance = (consents: VoiceConsent[]): ComplianceEntry[] =>
  consents.map((consent) => ({ key: COMPLIANCE_KEYS[consent], value: true }));

export const AGE_NEEDED: VoiceRefusal = {
  code: 'AGE_REQUIRED',
  message: 'I need to know your age first.',
  next_step: 'Ask for their age, then send it again with caller.age.',
};

export const TERMS_NEEDED: VoiceRefusal = {
  code: 'CONSENT_REQUIRED',
  message: 'I need you to agree to the terms and the privacy policy first.',
  next_step: 'Ask for both, then send it again with platform_terms and privacy in caller.consents.',
};

const NAME_NEEDED: VoiceRefusal = {
  code: 'INVALID_INPUT',
  message: 'I need your name first.',
  next_step: 'Ask for their name, then send it again with caller.name.',
};

const NOT_A_MOBILE: VoiceRefusal = {
  code: 'INVALID_PHONE',
  message: 'I can only set up an account for a mobile number from a country we support.',
  next_step: 'Ask them to call from their mobile, or point them to the app.',
};

/** Whether the network asks for terms and privacy, and this account has not accepted them (or took it back). */
export async function needsTerms(accountId: string, network: string): Promise<boolean> {
  return (await hasTerms(network)) && !(await hasAcceptedTermsAndPrivacy(db, accountId, network));
}

async function hasTerms(network: string): Promise<boolean> {
  const versions = await Promise.all([
    resolveConsentVersion({ network, category: 'terms' }),
    resolveConsentVersion({ network, category: 'privacy' }),
  ]);
  return versions.some((version) => version !== null);
}

/** Whether requests about this account need its age: an owner of unknown age may be a minor. */
export async function needsAge(accountId: string, network: string, domain: string): Promise<boolean> {
  if (!guardianConsentRequired(await getNetworkConfigById(network), domain)) return false;
  return (await findAccountById(accountId))?.age == null;
}

/**
 * Saves what the caller said about themselves, in its own transaction, so it
 * stands even when the rest of the request is refused. Opens their account when
 * they have none, which needs a name, accepted terms and, where the network
 * asks for it, an age. The caller is the account holder on their own number, so
 * consent they took back can be given again here.
 *
 * Profile consent belongs to a profile and is recorded with it, not here.
 */
export async function saveCallerDetails(
  request: FastifyRequest,
  caller: VoiceCaller,
  details: VoiceCallerDetails,
  profile: { network: string; domain: string },
): Promise<KnownCaller | VoiceRefusal> {
  const { network, domain } = profile;
  const { name, age } = details;
  if (age !== undefined && isMinor(age)) return CALLER_REFUSALS.minor;

  const consents = [...new Set(details.consents)].filter((consent) => consent !== 'profile_creation');
  const ageRequired = guardianConsentRequired(await getNetworkConfigById(network), domain);
  const record = {
    compliance: asCompliance(consents),
    network,
    channel: 'voice' as const,
    actor: requestActor(request),
    ledger: requestLedgerContext(request),
  };

  const account = caller.account_id === null ? null : await findAccountById(caller.account_id);
  if (account) {
    if (consents.length > 0 && ageRequired && age === undefined && account.age === null) return AGE_NEEDED;
    const written = await writeExistingAccountState({ account, age, ...record });
    if (name !== undefined && !(await readContact(account.id))?.name) {
      await updateContact(account.id, { name }, record.actor);
    }
    await publishItemEvents(written.promotedDrafts, 'upsert', request.log);
    return { ...caller, account_id: account.id };
  }

  const phone = parseMobilePhone(caller.phone);
  if (!phone.ok) return NOT_A_MOBILE;
  if (name === undefined) return NAME_NEEDED;
  if (ageRequired && age === undefined) return AGE_NEEDED;
  if (consents.length < 2 && (await hasTerms(network))) return TERMS_NEEDED;

  const now = new Date();
  const owner = defaultAggregatorFor(network, domain);
  const made = await signUpAndOnboardUser({
    email_norm: null,
    name,
    fields: {
      phone_norm: phone.value,
      age,
      owner,
      onboarded_by_default: owner !== null,
      channel: 'voice',
      source_id: undefined,
      domain,
      now,
    },
    log: request.log,
    actor: record.actor,
    withinTx: async (tx, userId) => {
      await recordParticipantConsent(tx, { ...record, userId, brand: null, acceptedAt: now });
    },
  });
  if (!made.ok) throw new Error(`no account could be opened for a voice caller: ${made.error}`);
  notifyAggregatorInit({ log: request.log, actingOrgId: null, userId: made.user_id, network, domain });

  const opened = await findAccountById(made.user_id);
  if (!opened) throw new Error('the account opened for a voice caller was not found');
  return { ...caller, contact_id: opened.contactId, account_id: opened.id };
}
