import * as React from 'react';
import axios from 'axios';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api-error';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import {
  acceptProfileConsent,
  issueProfileConsentOtp,
  verifyProfileConsentOtp,
  type ProfileConsentOtpItemRef,
} from '@/lib/consent-api';
import { isGuardianConsentRequiredDomain } from '@/lib/guardian-consent';
import { GuardianOtpDialog } from '@/components/actions/guardian-otp-dialog';
import { useAuth } from '@/contexts/auth-context';
import type { DotNetworkSchema } from '@/engine/types';

export type ProfileConsentAcceptArgs = {
  network: string;
  brand: string | null;
  item: { item_id: string; item_domain: string; item_type: string };
  version: number;
  /** The profile is a child's (`subject_is_minor` on the owner's read). */
  isMinor: boolean;
  /** Called after consent is recorded and caches updated (adult self-accept,
   * or a successful guardian OTP). */
  onDone: () => void;
};

export interface UseProfileConsentAcceptResult {
  accept: (args: ProfileConsentAcceptArgs) => Promise<void>;
  /** Render once in the tree: hosts the guardian-OTP dialog. */
  dialogs: React.ReactNode;
  isPending: boolean;
  /** True while a guardian dialog is open. A consumer with its own blocking
   * modal gates on `!guardianActive` so the two don't stack. */
  guardianActive: boolean;
}

/** Kept so the later OTP success (in the dialog) can run the same cache updates. */
interface GuardianPending {
  ref: ProfileConsentOtpItemRef;
  onDone: () => void;
}

/**
 * Shared profile-creation consent accept flow.
 *
 * - The owner's own profile, or a child's on an ungated domain:
 *   `acceptProfileConsent`, cache updates, `onDone()`.
 * - A child's profile on a guardian-gated domain: issue a guardian OTP to the
 *   signed-in owner's own verified contact and open `GuardianOtpDialog`.
 *
 * The gate reads `guardian_consent_required` from the cached network config and
 * fails closed (treats the domain as gated) when it is not cached.
 */
export function useProfileConsentAccept(): UseProfileConsentAcceptResult {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { signOut } = useAuth();
  const [isPending, setIsPending] = React.useState(false);
  const [guardian, setGuardian] = React.useState<GuardianPending | null>(null);
  const [guardianSentTo, setGuardianSentTo] = React.useState<string | undefined>(undefined);

  // Seeds the profile-consent set directly (not invalidate) so the accepted
  // profile shows in the same render the caller closes the prompt, and
  // refreshes my-items (draft → live leaves the list stale). Shared by both
  // branches, so the success toast fires exactly once per acceptance.
  const recordAndFinish = React.useCallback(
    (network: string, itemId: string, onDone: () => void, forChild: boolean, liveLimitMessage?: string) => {
      queryClient.setQueryData<Set<string>>(
        queryKeys.profileConsent(network),
        (prev) => new Set([...(prev ?? []), itemId]),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.myItems(network) });
      // The live profile limit kept it in draft: never claim it is live.
      if (liveLimitMessage) {
        toast.warning(t('profile.toast_saved_as_draft'), { description: liveLimitMessage });
      } else {
        toast.success(
          forChild
            ? t('profile.guardian_consent_recorded', "Consent recorded — your child's profile is now live")
            : t('profile.consent_recorded', 'Consent recorded — your profile is now live'),
        );
      }
      onDone();
    },
    [queryClient, t],
  );

  // Issues a child's profile_creation guardian OTP to the owner's own contact.
  const issueOtp = React.useCallback(
    async (pending: GuardianPending) => {
      try {
        const { otpSent, sent_to } = await issueProfileConsentOtp(pending.ref);
        if (otpSent) {
          setGuardianSentTo(sent_to);
          setGuardian(pending);
        } else {
          // Accepted but no code sent: say so rather than leave the user stuck.
          toast.error(
            t(
              'u18.guardian_error_otp_unavailable',
              "Guardian confirmation isn't available on this instance right now.",
            ),
          );
        }
      } catch (err) {
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (status === 429) {
          toast.error(
            t('u18.guardian_error_rate_limited', 'Too many attempts. Please try again shortly.'),
          );
        } else if (status === 503) {
          toast.error(
            t(
              'u18.guardian_error_otp_unavailable',
              "Guardian confirmation isn't available on this instance right now.",
            ),
          );
        } else {
          toast.error(apiErrorMessage(err, t, t('profile.error_generic_desc')));
        }
      }
    },
    [t],
  );

  const accept = React.useCallback(
    async (args: ProfileConsentAcceptArgs) => {
      const ref: ProfileConsentOtpItemRef = {
        network: args.network,
        brand: args.brand,
        item_domain: args.item.item_domain,
        item_type: args.item.item_type,
        item_id: args.item.item_id,
      };
      setIsPending(true);
      try {
        if (args.isMinor) {
          // A minor's profile_creation consent is guardian-given on a gated
          // domain. Fail closed when the network config isn't cached.
          const netConfig = queryClient.getQueryData<DotNetworkSchema>(
            queryKeys.networkConfig(args.network),
          );
          const gated = netConfig
            ? isGuardianConsentRequiredDomain(netConfig, args.item.item_domain)
            : true;
          if (gated) {
            await issueOtp({ ref, onDone: args.onDone });
            return;
          }
        }
        // The owner's own profile, or an ungated domain: the owner accepts.
        try {
          const res = await acceptProfileConsent({
            network: args.network,
            brand: args.brand,
            item_domain: args.item.item_domain,
            item_type: args.item.item_type,
            item_id: args.item.item_id,
            version: args.version,
          });
          recordAndFinish(args.network, args.item.item_id, args.onDone, false, res?.message);
        } catch (err) {
          // The caller keeps its prompt open to retry.
          toast.error(apiErrorMessage(err, t, t('profile.error_generic_desc')));
        }
      } finally {
        setIsPending(false);
      }
    },
    [issueOtp, queryClient, recordAndFinish, t],
  );

  const dialogs = (
    <>
      <GuardianOtpDialog
        open={!!guardian}
        onOpenChange={(open) => {
          if (!open) setGuardian(null);
        }}
        purpose={{ kind: 'profile' }}
        sentTo={guardianSentTo}
        onLogout={() => {
          void signOut();
        }}
        onSubmitOtp={async (otp) => {
          const pending = guardian;
          if (!pending) return;
          // Throws on an invalid/expired code; GuardianOtpDialog shows the
          // inline error and stays open, so do not catch here.
          const res = await verifyProfileConsentOtp({ ...pending.ref, otp });
          recordAndFinish(pending.ref.network, pending.ref.item_id, pending.onDone, true, res?.message);
          setGuardian(null);
        }}
      />
    </>
  );

  return { accept, dialogs, isPending, guardianActive: !!guardian };
}
