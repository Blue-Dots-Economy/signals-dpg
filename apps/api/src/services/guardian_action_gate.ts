import { createHash } from 'node:crypto';
import { BulkItemFailure } from '@/utils/bulk_runner';
import { apiConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import { readOwnerGuardianStatus } from '@/services/guardian_eligibility';
import { getOwnerOtpContact } from '@/services/owner_contact';
import { isMinorProfile, readSubjectBirthYear } from '@/services/minor_profile';
import { isMinor, guardianConsentRequired } from '@/services/minor';
import { resolveProviderServiceName } from '@/notifications/resolve_owner';
import {
  issueGuardianOtp,
  verifyGuardianOtp,
  assertVerifyAttemptAllowed,
  GuardianOtpError,
  type GuardianOtpLog,
} from '@/services/guardian_otp';

export type GateInput = {
  ownerUserId: string; // source item owner (the guardian on a minor's profile)
  network: string;
  sourceDomain: string;
  actionType: string;
  sourceItemId: string;
  targetItemId: string;
  stage?: 'initiate' | 'accept'; // perform → initiate (default), accept-status → accept
  channel: 'self' | 'external'; // Boolean(request.acting_org): UI self-session vs on-behalf
  otp?: string; // body.guardian_otp
  log?: GuardianOtpLog; // request.log — where a failed OTP send is reported
  // request.guardian_approved: a child session's request already carried a
  // valid guardian OTP (scoped_write_gate), so no second code is asked for.
  guardianApproved?: boolean;
};

export type GateResult =
  | { status: 'not_required' } // adult or ungated → proceed normally
  | { status: 'challenge_issued'; sentTo: string } // OTP sent; caller fails the item GUARDIAN_OTP_REQUIRED
  | { status: 'verified' } // OTP ok; caller writes guardian action row + proceeds
  | { status: 'invalid_otp' }
  | { status: 'throttled' }
  | { status: 'rate_limited' }
  | { status: 'no_provider' }
  | { status: 'external_minor_blocked'; reason: 'minor' | 'age_unknown' } // U18 on external channel
  | { status: 'minor_bulk_blocked' } // MINOR_BULK_ACTIONS_ENABLED=false and >1 gated row
  | { status: 'guardian_not_eligible' }; // gated, but the owner is not a known adult: no OTP

/**
 * Whether an action from this source profile needs the guardian: the profile
 * is a minor's (#1095), or its owner is a minor by stored age. The guardian is
 * the owner, so `eligibleGuardian` says whether the owner may confirm (a known
 * adult, see `isEligibleGuardian`). `ownerAge` lets the external-channel rule
 * tell an unknown age apart.
 */
async function sourceMinorStatus(
  ownerUserId: string,
  network: string,
  sourceDomain: string,
  sourceItemId: string,
): Promise<{ minor: boolean; ownerAge: number | null; eligibleGuardian: boolean }> {
  const [subjectBirthYear, owner] = await Promise.all([
    readSubjectBirthYear({ network, item_domain: sourceDomain, item_id: sourceItemId, created_by: ownerUserId }),
    readOwnerGuardianStatus(ownerUserId),
  ]);
  const minor =
    isMinorProfile({ subject_birth_year: subjectBirthYear }) || (owner.age !== null && isMinor(owner.age));
  return { minor, ownerAge: owner.age, eligibleGuardian: owner.eligibleGuardian };
}

/**
 * U18 guardian-consent gate for actions. Detects whether the source profile is
 * a minor's on a guardian-gated domain, issues or verifies an OTP (to the
 * owner's own verified contact) scoped to the specific action, and reports the
 * outcome. It never writes a consent row; the caller does that on `verified`.
 */
export async function guardianActionGate(input: GateInput): Promise<GateResult> {
  const cfg = await getNetworkConfigById(input.network);
  if (!guardianConsentRequired(cfg, input.sourceDomain)) {
    return { status: 'not_required' };
  }

  const { minor, ownerAge, eligibleGuardian } = await sourceMinorStatus(
    input.ownerUserId,
    input.network,
    input.sourceDomain,
    input.sourceItemId,
  );

  // On-behalf channels (voice/aggregator) have no guardian-OTP path, so a
  // minor's profile, or an owner of unknown age, is blocked and must act in the
  // app. `reason` is for support triage; guardianGateFailure does not expose it.
  if (input.channel === 'external') {
    if (minor) return { status: 'external_minor_blocked', reason: 'minor' };
    if (ownerAge === null) return { status: 'external_minor_blocked', reason: 'age_unknown' };
    return { status: 'not_required' };
  }

  // Self channel: an owner of unknown age on their own profile is not gated here.
  if (!minor) {
    return { status: 'not_required' };
  }
  // Only a known adult owner receives or answers the guardian OTP.
  if (!eligibleGuardian) {
    return { status: 'guardian_not_eligible' };
  }

  if (input.guardianApproved) return { status: 'verified' };

  const scope =
    'guardian_action:' +
    [input.ownerUserId, input.actionType, input.sourceItemId, input.targetItemId].join(':');

  if (!input.otp) {
    try {
      const contact = await getOwnerOtpContact(input.ownerUserId);
      if (!contact) {
        throw new GuardianOtpError('NO_OTP_PROVIDER');
      }
      // Best-effort template vars; the OTP is sent even if either is null.
      const parentName = contact.name;
      const providerOrgName = await resolveProviderServiceName(input.targetItemId, input.network);
      const { sentTo } = await issueGuardianOtp({
        scope,
        contact: contact.contact,
        contactType: contact.contactType,
        scenario: { kind: 'action', actionType: input.actionType, stage: input.stage ?? 'initiate' },
        variables: {
          ...(parentName ? { parentName } : {}),
          ...(providerOrgName ? { providerOrgName } : {}),
        },
        ...(input.log ? { log: input.log } : {}),
      });
      return { status: 'challenge_issued', sentTo };
    } catch (err) {
      if (err instanceof GuardianOtpError) {
        if (err.code === 'RATE_LIMITED') return { status: 'rate_limited' };
        if (err.code === 'NO_OTP_PROVIDER') return { status: 'no_provider' };
      }
      throw err;
    }
  }

  try {
    await assertVerifyAttemptAllowed(scope);
  } catch (err) {
    if (err instanceof GuardianOtpError && err.code === 'VERIFY_THROTTLED') {
      return { status: 'throttled' };
    }
    throw err;
  }

  const ok = await verifyGuardianOtp({ scope, otp: input.otp });
  return ok ? { status: 'verified' } : { status: 'invalid_otp' };
}

/** One entry the bulk gate must consider — carries the item's batch index so
 * the caller can map results straight back onto the bulk submit. */
export type BulkGateItem = {
  index: number;
  ownerUserId: string;
  network: string;
  sourceDomain: string;
  actionType: string;
  sourceItemId: string;
  targetItemId: string;
};

// Hashing the sorted (actionType, sourceItem, targetItem) set means the OTP
// matches only when the owner resubmits the same batch, with no stored batch id.
function bulkScope(ownerUserId: string, network: string, items: BulkGateItem[]): string {
  const tuples = items
    .map((i) => `${i.actionType}|${i.sourceItemId}|${i.targetItemId}`)
    // Code-point ordering, not localeCompare: the hashed key must match
    // byte-for-byte across processes, locales and ICU versions.
    .sort((a, b) => {
      if (a < b) return -1;
      return a > b ? 1 : 0;
    })
    .join(',');
  const hash = createHash('sha256').update(tuples).digest('hex');
  return `guardian_action_bulk:${ownerUserId}:${network}:${hash}`;
}

/**
 * Owners whose multi-row batch must be refused: bulk is turned off for
 * minors' profiles and the owner (the guardian) gets OTPs by SMS. Looked up in
 * parallel, and only when the setting is off.
 */
async function ownersWithSmsOtp(groups: Map<string, BulkGateItem[]>): Promise<Set<string>> {
  if (apiConfig.minor_bulk_actions_enabled) return new Set();
  const owners = [
    ...new Set([...groups.values()].filter((b) => b.length > 1).map((b) => b[0].ownerUserId)),
  ];
  // A failed lookup counts as SMS: otherwise the route's fallback sends one OTP per row.
  const contacts = await Promise.all(
    owners.map((o) => getOwnerOtpContact(o).catch(() => 'lookup_failed' as const))
  );
  return new Set(
    owners.filter((_, i) => {
      const c = contacts[i];
      return c === 'lookup_failed' || c?.contactType === 'phone';
    })
  );
}

/**
 * Bulk counterpart of {@link guardianActionGate}: one OTP (and one email
 * listing every provider org) per owner and network for the gated items of a
 * bulk submit, verified once for the whole group. Returns a `GateResult` per
 * item index, in the single gate's shape.
 *
 * Only items of a known minor on a gated domain appear in the map; the caller
 * runs the per-item gate for the rest (including age-unknown owners). A missing
 * guardian contact yields `no_provider`.
 */
export async function guardianBulkActionGate(args: {
  items: BulkGateItem[];
  stage?: 'initiate' | 'accept';
  otp?: string;
  /** request.log — where a failed OTP send is reported. */
  log?: GuardianOtpLog;
  /** request.guardian_approved: the guardian already approved this request (scoped_write_gate). */
  guardianApproved?: boolean;
}): Promise<Map<number, GateResult>> {
  const results = new Map<number, GateResult>();

  const configCache = new Map<string, Awaited<ReturnType<typeof getNetworkConfigById>>>();
  const minorCache = new Map<string, { minor: boolean; eligibleGuardian: boolean }>();
  const getCfg = async (network: string) => {
    const hit = configCache.get(network);
    if (hit) return hit;
    const cfg = await getNetworkConfigById(network);
    configCache.set(network, cfg);
    return cfg;
  };
  const isMinorSource = async (item: BulkGateItem) => {
    const key = `${item.ownerUserId}|${item.network}|${item.sourceDomain}|${item.sourceItemId}`;
    const hit = minorCache.get(key);
    if (hit !== undefined) return hit;
    const { minor, eligibleGuardian } = await sourceMinorStatus(
      item.ownerUserId,
      item.network,
      item.sourceDomain,
      item.sourceItemId,
    );
    const status = { minor, eligibleGuardian };
    minorCache.set(key, status);
    return status;
  };

  // Grouped by owner and network: the scope and provider-name lookups are
  // network-scoped.
  const groups = new Map<string, BulkGateItem[]>();
  for (const item of args.items) {
    const cfg = await getCfg(item.network);
    if (!guardianConsentRequired(cfg, item.sourceDomain)) continue;
    const source = await isMinorSource(item);
    if (!source.minor) continue;
    // Only a known adult owner receives or answers the guardian OTP.
    if (!source.eligibleGuardian) {
      results.set(item.index, { status: 'guardian_not_eligible' });
      continue;
    }
    const key = `${item.ownerUserId}::${item.network}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }

  // Only an SMS guardian lacks a batch OTP template; email lists every org.
  const smsOwners = await ownersWithSmsOtp(groups);

  for (const bucket of groups.values()) {
    // One gated row: leave it to the per-action gate, which sends that action's own template.
    if (bucket.length === 1) continue;
    const { ownerUserId, network } = bucket[0];
    const scope = bulkScope(ownerUserId, network, bucket);
    const assign = (r: GateResult) => {
      for (const item of bucket) results.set(item.index, r);
    };

    if (bucket.length > 1 && smsOwners.has(ownerUserId)) {
      assign({ status: 'minor_bulk_blocked' });
      continue;
    }

    // After the bulk block: an approval never lifts MINOR_BULK_ACTIONS_ENABLED=false.
    if (args.guardianApproved) {
      assign({ status: 'verified' });
      continue;
    }

    if (!args.otp) {
      try {
        const contact = await getOwnerOtpContact(ownerUserId);
        if (!contact) throw new GuardianOtpError('NO_OTP_PROVIDER');
        const parentName = contact.name;
        // Provider org names in submit order, de-duplicated, nulls dropped.
        const resolved = await Promise.all(
          bucket.map((item) => resolveProviderServiceName(item.targetItemId, network)),
        );
        const names = [...new Set(resolved.filter((name): name is string => Boolean(name)))];
        const { sentTo } = await issueGuardianOtp({
          scope,
          contact: contact.contact,
          contactType: contact.contactType,
          scenario: {
            kind: 'action_bulk',
            actionType: bucket[0].actionType,
            stage: args.stage ?? 'initiate',
            providerOrgNames: names,
            // blue_dot uses "jobs" copy; there is no network.json flag for it.
            jobs: network === 'blue_dot',
          },
          variables: parentName ? { parentName } : {},
          ...(args.log ? { log: args.log } : {}),
        });
        assign({ status: 'challenge_issued', sentTo });
      } catch (err) {
        if (err instanceof GuardianOtpError) {
          if (err.code === 'RATE_LIMITED') { assign({ status: 'rate_limited' }); continue; }
          if (err.code === 'NO_OTP_PROVIDER') { assign({ status: 'no_provider' }); continue; }
        }
        throw err;
      }
      continue;
    }

    try {
      await assertVerifyAttemptAllowed(scope);
    } catch (err) {
      if (err instanceof GuardianOtpError && err.code === 'VERIFY_THROTTLED') {
        assign({ status: 'throttled' });
        continue;
      }
      throw err;
    }

    // One correct OTP unlocks every gated item in the group.
    const ok = await verifyGuardianOtp({ scope, otp: args.otp });
    assign(ok ? { status: 'verified' } : { status: 'invalid_otp' });
  }

  return results;
}

/**
 * Maps a non-proceeding gate result to the per-item BulkItemFailure the action
 * handlers throw, or null for `not_required` / `verified`.
 */
export function guardianGateFailure(gate: GateResult): BulkItemFailure | null {
  switch (gate.status) {
    case 'challenge_issued':
      return new BulkItemFailure(
        'GUARDIAN_OTP_REQUIRED',
        'Guardian OTP sent; resubmit with guardian_otp to confirm this action.',
        undefined,
        { sent_to: gate.sentTo },
      );
    case 'invalid_otp':
      return new BulkItemFailure('GUARDIAN_OTP_INVALID', 'Guardian OTP is invalid or expired.');
    case 'throttled':
      return new BulkItemFailure('GUARDIAN_OTP_THROTTLED', 'Too many guardian OTP attempts; try again shortly.');
    case 'rate_limited':
      return new BulkItemFailure('GUARDIAN_OTP_RATE_LIMITED', 'Too many guardian OTP requests; try again shortly.');
    case 'no_provider':
      return new BulkItemFailure(
        'OTP_PROVIDER_UNAVAILABLE',
        'No verified contact channel is available to send the guardian OTP.',
      );
    case 'external_minor_blocked':
      // The message does not reveal `reason`.
      return new BulkItemFailure(
        'MINOR_ACTION_CHANNEL_BLOCKED',
        "This participant is a minor; actions for minors must be completed in the app and can't be performed via this channel.",
      );
    case 'guardian_not_eligible':
      return new BulkItemFailure(
        'GUARDIAN_MUST_BE_ADULT',
        "A minor's profile needs a parent or guardian aged over 18 to confirm this action.",
      );
    case 'minor_bulk_blocked':
      return new BulkItemFailure(
        'MINOR_BULK_ACTION_BLOCKED',
        'Under-18 accounts can send or accept one request at a time.',
      );
    default:
      return null; // not_required | verified → proceed
  }
}
