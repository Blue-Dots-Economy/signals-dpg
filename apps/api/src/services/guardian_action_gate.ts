import { createHash } from 'node:crypto';
import { BulkItemFailure } from '@/utils/bulk_runner';
import { apiConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import {
  getMinorGuardian,
  getWardAge,
  getGuardianContactPlaintext,
  getGuardianNamePlaintext,
} from '@/services/minor_guardian_repo';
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
  wardUserId: string; // source item creator
  network: string;
  sourceDomain: string;
  actionType: string;
  sourceItemId: string;
  targetItemId: string;
  stage?: 'initiate' | 'accept'; // perform → initiate (default), accept-status → accept
  channel: 'self' | 'external'; // Boolean(request.acting_org): UI self-session vs on-behalf
  otp?: string; // body.guardian_otp
  log?: GuardianOtpLog; // request.log — where a failed OTP send is reported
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
  | { status: 'minor_bulk_blocked' }; // MINOR_BULK_ACTIONS_ENABLED=false and >1 gated row

/**
 * U18 guardian-consent gate for actions. Detects whether the ward is a minor on
 * a guardian-gated domain, issues or verifies an OTP scoped to the specific
 * action, and reports the outcome. It never writes a consent row; the caller
 * does that on `verified`.
 */
export async function guardianActionGate(input: GateInput): Promise<GateResult> {
  const cfg = await getNetworkConfigById(input.network);
  if (!guardianConsentRequired(cfg, input.sourceDomain)) {
    return { status: 'not_required' };
  }

  const age = await getWardAge(input.wardUserId);

  // On-behalf channels (voice/aggregator) have no guardian-OTP path, so a
  // minor or an age-unknown ward is blocked and must act in the app. `reason`
  // is for support triage; guardianGateFailure does not expose it.
  if (input.channel === 'external') {
    if (age !== null && !isMinor(age)) {
      return { status: 'not_required' };
    }
    return { status: 'external_minor_blocked', reason: age === null ? 'age_unknown' : 'minor' };
  }

  // Self channel: an age-unknown ward is not gated here.
  if (age === null || !isMinor(age)) {
    return { status: 'not_required' };
  }

  const scope =
    'guardian_action:' +
    [input.wardUserId, input.actionType, input.sourceItemId, input.targetItemId].join(':');

  if (!input.otp) {
    try {
      const contact = await getGuardianContactPlaintext(input.wardUserId);
      if (!contact) {
        throw new GuardianOtpError('NO_OTP_PROVIDER');
      }
      // Best-effort template vars; the OTP is sent even if either is null.
      const [parentName, providerOrgName] = await Promise.all([
        getGuardianNamePlaintext(input.wardUserId),
        resolveProviderServiceName(input.targetItemId, input.network),
      ]);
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
  wardUserId: string;
  network: string;
  sourceDomain: string;
  actionType: string;
  sourceItemId: string;
  targetItemId: string;
};

// Hashing the sorted (actionType, sourceItem, targetItem) set means the OTP
// matches only when the ward resubmits the same batch, with no stored batch id.
function bulkScope(wardUserId: string, network: string, items: BulkGateItem[]): string {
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
  return `guardian_action_bulk:${wardUserId}:${network}:${hash}`;
}

/**
 * Wards whose multi-row batch must be refused: bulk is turned off for
 * minors and their guardian gets OTPs by SMS. Looked up in parallel, and only
 * when the setting is off.
 */
async function wardsWithSmsGuardian(groups: Map<string, BulkGateItem[]>): Promise<Set<string>> {
  if (apiConfig.minor_bulk_actions_enabled) return new Set();
  const wards = [
    ...new Set([...groups.values()].filter((b) => b.length > 1).map((b) => b[0].wardUserId)),
  ];
  // A failed lookup counts as SMS: otherwise the route's fallback sends one OTP per row.
  const types = await Promise.all(
    wards.map((w) => getMinorGuardian(w).catch(() => 'lookup_failed' as const))
  );
  return new Set(
    wards.filter((_, i) => {
      const t = types[i];
      return t === 'lookup_failed' || t?.guardianContactType === 'phone';
    })
  );
}

/**
 * Bulk counterpart of {@link guardianActionGate}: one OTP (and one email
 * listing every provider org) per ward and network for the gated items of a
 * bulk submit, verified once for the whole group. Returns a `GateResult` per
 * item index, in the single gate's shape.
 *
 * Only items of a known minor on a gated domain appear in the map; the caller
 * runs the per-item gate for the rest (including age-unknown wards). A missing
 * guardian contact yields `no_provider`.
 */
export async function guardianBulkActionGate(args: {
  items: BulkGateItem[];
  stage?: 'initiate' | 'accept';
  otp?: string;
  /** request.log — where a failed OTP send is reported. */
  log?: GuardianOtpLog;
}): Promise<Map<number, GateResult>> {
  const results = new Map<number, GateResult>();

  const configCache = new Map<string, Awaited<ReturnType<typeof getNetworkConfigById>>>();
  const ageCache = new Map<string, number | null>();
  const getCfg = async (network: string) => {
    const hit = configCache.get(network);
    if (hit) return hit;
    const cfg = await getNetworkConfigById(network);
    configCache.set(network, cfg);
    return cfg;
  };
  const getAge = async (ward: string) => {
    if (ageCache.has(ward)) return ageCache.get(ward) ?? null;
    const age = await getWardAge(ward);
    ageCache.set(ward, age);
    return age;
  };

  // Grouped by ward and network: the scope and provider-name lookups are
  // network-scoped.
  const groups = new Map<string, BulkGateItem[]>();
  for (const item of args.items) {
    const cfg = await getCfg(item.network);
    if (!guardianConsentRequired(cfg, item.sourceDomain)) continue;
    const age = await getAge(item.wardUserId);
    if (age === null || !isMinor(age)) continue;
    const key = `${item.wardUserId}::${item.network}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }

  // Only an SMS guardian lacks a batch OTP template; email lists every org.
  const smsGuardianWards = await wardsWithSmsGuardian(groups);

  for (const bucket of groups.values()) {
    // One gated row: leave it to the per-action gate, which sends that action's own template.
    if (bucket.length === 1) continue;
    const { wardUserId, network } = bucket[0];
    const scope = bulkScope(wardUserId, network, bucket);
    const assign = (r: GateResult) => {
      for (const item of bucket) results.set(item.index, r);
    };

    if (bucket.length > 1 && smsGuardianWards.has(wardUserId)) {
      assign({ status: 'minor_bulk_blocked' });
      continue;
    }

    if (!args.otp) {
      try {
        const contact = await getGuardianContactPlaintext(wardUserId);
        if (!contact) throw new GuardianOtpError('NO_OTP_PROVIDER');
        const parentName = await getGuardianNamePlaintext(wardUserId);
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
    case 'minor_bulk_blocked':
      return new BulkItemFailure(
        'MINOR_BULK_ACTION_BLOCKED',
        'Under-18 accounts can send or accept one request at a time.',
      );
    default:
      return null; // not_required | verified → proceed
  }
}
