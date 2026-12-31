import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { apiErrorMessage, readApiError } from '@/lib/api-error';
import { queryKeys } from '@/lib/query-keys';
import { withProfileDecision, type ProfileConsentDecisions } from '@/hooks/use-profile-consent-status';
import { guardianSignOff, recordConsent, staleConsentVersion } from '@/lib/consent-api';
import { isGuardianConsentRequiredDomain } from '@/lib/guardian-consent';
import type { DotNetworkSchema } from '@/engine/types';

export type ProfileConsentAcceptArgs = {
  network: string;
  brand: string | null;
  item: { item_id: string; item_domain: string; item_type: string };
  version: number;
  /** The profile is a child's (`subject_is_minor` on the owner's read). */
  isMinor: boolean;
  /** Called after consent is recorded and caches updated. */
  onDone: () => void;
};

export interface UseProfileConsentAcceptResult {
  accept: (args: ProfileConsentAcceptArgs) => Promise<void>;
  isPending: boolean;
  /** True while a guardian sign-off is in flight, so the shared guardian code
   * dialog is (or is about to be) on screen. A consumer with its own blocking
   * modal gates on `!guardianActive` so the two don't stack. */
  guardianActive: boolean;
}

/**
 * Shared profile-creation consent flow (signals-dpg#1061).
 *
 * - The owner's own profile, or a child's on an ungated domain:
 *   `POST /consent-records` with `profile_creation`.
 * - A child's profile on a guardian-gated domain: `POST /guardian-sign-offs`.
 *   The API answers 428 and sends a code to the signed-in guardian; the app's
 *   one guardian code dialog (`GuardianCodeHost`) asks for it and the request
 *   is sent again with the code.
 *
 * A 409 `CONSENT_VERSION_STALE` means the statement changed while it was on
 * screen: the consent config is refetched so the prompt shows the current
 * version, and the person is asked again. The gate reads
 * `guardian_consent_required` from the cached network config and fails closed
 * (treats the domain as gated) when it is not cached.
 */
export function useProfileConsentAccept(): UseProfileConsentAcceptResult {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [isPending, setIsPending] = React.useState(false);
  const [guardianActive, setGuardianActive] = React.useState(false);

  // Seeds the profile-consent set directly (not invalidate) so the accepted
  // profile shows in the same render the caller closes the prompt, and
  // refreshes my-items (draft → live leaves the list stale).
  const recordAndFinish = (args: ProfileConsentAcceptArgs, forChild: boolean, serverMessage?: string) => {
    queryClient.setQueryData<ProfileConsentDecisions>(
      queryKeys.profileConsent(args.network),
      (prev) => withProfileDecision(prev, args.item.item_id, 'given'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.myItems(args.network) });
    // A message comes only when the live profile limit kept it in draft; its English is not shown.
    if (serverMessage) {
      toast.warning(t('profile.toast_saved_as_draft', 'Saved as draft'), {
        description: t(
          'profile.live_limit_draft_desc',
          'You have reached the limit of live profiles, so this one stays a draft. Pause or retire a live profile to publish it.',
        ),
      });
    } else {
      toast.success(
        forChild
          ? t('profile.guardian_consent_recorded', "Consent recorded — your child's profile is now live")
          : t('profile.consent_recorded', 'Consent recorded — your profile is now live'),
      );
    }
    args.onDone();
  };

  const isGated = (args: ProfileConsentAcceptArgs): boolean => {
    if (!args.isMinor) return false;
    const netConfig = queryClient.getQueryData<DotNetworkSchema>(queryKeys.networkConfig(args.network));
    return netConfig ? isGuardianConsentRequiredDomain(netConfig, args.item.item_domain) : true;
  };

  const accept = async (args: ProfileConsentAcceptArgs) => {
    const brand = args.brand ? { brand: args.brand } : {};
    const gated = isGated(args);
    setIsPending(true);
    setGuardianActive(gated);
    try {
      if (gated) {
        const res = await guardianSignOff({
          item_id: args.item.item_id,
          network: args.network,
          ...brand,
          statements: [{ category: 'profile_creation', version: args.version }],
        });
        recordAndFinish(args, true, res.message);
        return;
      }
      const res = await recordConsent({
        network: args.network,
        ...brand,
        category: 'profile_creation',
        item_id: args.item.item_id,
        version: args.version,
      });
      recordAndFinish(args, false, res.message);
    } catch (err) {
      // The caller keeps its prompt open to retry.
      if (staleConsentVersion(err) !== null) {
        void queryClient.invalidateQueries({ queryKey: ['consent-config'] });
        toast.info(t('consent.version_changed', 'This document was just updated. Please read it again.'));
        return;
      }
      // The guardian closed the code dialog: nothing to report.
      if (readApiError(err).code === 'GUARDIAN_OTP_REQUIRED') return;
      toast.error(apiErrorMessage(err, t, t('profile.error_generic_desc')));
    } finally {
      setIsPending(false);
      setGuardianActive(false);
    }
  };

  return { accept, isPending, guardianActive };
}
