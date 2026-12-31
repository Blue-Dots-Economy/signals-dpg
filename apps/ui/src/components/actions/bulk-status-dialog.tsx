import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { updaterConfigMessage } from './updater-config-message';
import { toast } from 'sonner';
import {
  guardianOtpErrorOf,
  MINOR_BULK_ACTION_BLOCKED,
  type Action,
  type UpdateActionStatusPayload,
} from '@/lib/action-api';
import { BulkSingleError, bulkErrorMessages } from '@/lib/bulk';

/** Distinct failure reasons a partial bulk result lists. */
const MAX_REASONS_SHOWN = 3;
import { apiErrorMessage, isReadableServerMessage } from '@/lib/api-error';
import { useAuth } from '@/contexts/auth-context';
import { GuardianOtpDialog } from './guardian-otp-dialog';
import { MinorBulkNoteDialog } from './minor-bulk-note-dialog';
import { useUpdateActionStatusBulk } from '@/hooks/use-actions';
import { useNetworkConfig } from '@/hooks/use-network-config';
import { useExchangeActionsEnabled } from '@/hooks/use-exchange-actions-enabled';
import { interactionLookupNetwork } from '@/lib/profile-actions';
import { useConsentConfig } from '@/hooks/use-consent-config';
import { useNetworkTheme } from '@/theme/theme-provider';
import { ConsentCheckbox } from './consent-checkbox';
import {
  renderConsentStatementWithNoun,
  formatBatchCounterpartyNoun,
} from '@/lib/consent-copy';
import { ResponsiveDialog } from '@/components/ui/responsive-dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface BulkStatusDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: Action[];
  /** Target status: 'accepted' | 'rejected' | 'cancelled'. */
  targetStatus: string;
  /** Called after the bulk call settles, so the page can clear selection. */
  onSettled: (succeeded: number, total: number, failedIds: string[]) => void;
}

export function BulkStatusDialog({
  open,
  onOpenChange,
  actions,
  targetStatus,
  onSettled,
}: BulkStatusDialogProps) {
  const { t } = useTranslation();
  const { signOut } = useAuth();
  const { mutateAsync, isPending } = useUpdateActionStatusBulk();
  const [remarks, setRemarks] = React.useState('');
  const [consentChecked, setConsentChecked] = React.useState(false);
  const [attempted, setAttempted] = React.useState(false);

  // A minor's bulk accept: gated rows return GUARDIAN_OTP_REQUIRED after one
  // OTP goes to the guardian. Their payloads are stashed and resubmitted with
  // that single code, one dialog for the batch.
  const [bulkGuardianChallenge, setBulkGuardianChallenge] = React.useState<{
    payloads: UpdateActionStatusPayload[];
    // Non-guardian failures from a mixed batch, reselected for retry once the
    // OTP dialog resolves.
    otherFailedIds?: string[];
    sentTo?: string;
  } | null>(null);

  const [minorBulkNoteOpen, setMinorBulkNoteOpen] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setRemarks('');
      setConsentChecked(false);
      setAttempted(false);
    }
  }, [open]);

  // Consent text from the first action's network config; a selection shares
  // one action_type.
  const first = actions[0] ?? null;
  const { data: networkConfig, isError: networkConfigFailed } = useNetworkConfig(
    first?.target_item_network ?? null,
  );

  const exchangeActionsOn = useExchangeActionsEnabled();
  const interaction = React.useMemo(() => {
    if (!networkConfig || !first) return null;
    const actionDef = networkConfig.actions?.[first.action_type];
    if (!actionDef) return null;
    return (
      (actionDef.interactions ?? []).find((i) => {
        const fromNet = i.from_network ?? networkConfig.id;
        const toNet = i.to_network ?? networkConfig.id;
        return (
          fromNet === interactionLookupNetwork(networkConfig, first.source_item_network, exchangeActionsOn) &&
          i.from_domain === first.source_item_domain &&
          toNet === interactionLookupNetwork(networkConfig, first.target_item_network, exchangeActionsOn) &&
          i.to_domain === first.target_item_domain
        );
      }) ?? null
    );
  }, [networkConfig, first, exchangeActionsOn]);

  const { config } = useConsentConfig();
  const { brand } = useNetworkTheme();

  const revealStatuses = interaction?.reveals_pii_on_status ?? [];
  const requiresConsent = revealStatuses.includes(targetStatus);
  const acceptDoc = first ? config?.actions?.[first.action_type]?.accept : undefined;
  const acceptVersion = acceptDoc?.versions.find((v) => v.version === acceptDoc.current_version);
  // Bulk accept shares details with the requesters, who may span domains, so
  // name every distinct source domain.
  const consentText = renderConsentStatementWithNoun(
    acceptVersion?.statement ?? '',
    formatBatchCounterpartyNoun(actions.map((a) => a.source_item_domain)),
  );

  const titleKey =
    targetStatus === 'accepted'
      ? 'actions.bulk_confirm_accept_title'
      : targetStatus === 'rejected'
        ? 'actions.bulk_confirm_reject_title'
        : targetStatus === 'completed'
          ? 'actions.bulk_confirm_complete_title'
          : 'actions.bulk_confirm_cancel_title';

  const handleConfirm = async () => {
    setAttempted(true);
    // Only accepting needs the network config: it says whether consent is asked.
    if (!networkConfig && targetStatus === 'accepted') return;
    if (requiresConsent && !consentChecked) {
      document.getElementById('consent-acknowledge')?.focus();
      return;
    }
    const ids = actions.map((a) => a.action_id);
    const sharedRemarks = remarks.trim();
    const payloads = ids.map((action_id) => ({
      action_id,
      action_status: targetStatus,
      ...(requiresConsent
        ? {
            consent: {
              acknowledged: true as const,
              version: acceptDoc?.current_version ?? 1,
              brand: brand === 'standard' ? null : brand,
            },
          }
        : sharedRemarks
          ? { remarks: sharedRemarks }
          : {}),
    }));

    try {
      const env = await mutateAsync({ payloads });
      if (env.summary.failed === 0) {
        toast.success(t('actions.bulk_done_all', { count: env.summary.succeeded }));
        onOpenChange(false);
        onSettled(env.summary.succeeded, env.summary.total, []);
        return;
      }

      const failedResults = env.results.filter((r) => r.status === 'error');
      // Minor with bulk turned off: no OTP was sent; keep the selection so
      // each request can be done on its own.
      if (failedResults.some((r) => (r as { error?: string }).error === MINOR_BULK_ACTION_BLOCKED)) {
        onOpenChange(false);
        onSettled(env.summary.succeeded, env.summary.total, failedResults.map((r) => ids[r.index]));
        setMinorBulkNoteOpen(true);
        return;
      }
      const guardianResults = failedResults.filter(
        (r) => guardianOtpErrorOf(r) === 'GUARDIAN_OTP_REQUIRED',
      );
      // GUARDIAN_OTP_REQUIRED means a code was already sent: open one dialog
      // for those rows instead of surfacing the error.
      if (guardianResults.length > 0) {
        const otherFailedIds = failedResults
          .filter((r) => guardianOtpErrorOf(r) !== 'GUARDIAN_OTP_REQUIRED')
          .map((r) => ids[r.index]);
        setBulkGuardianChallenge({
          payloads: guardianResults.map((r) => payloads[r.index]),
          otherFailedIds: otherFailedIds.length > 0 ? otherFailedIds : undefined,
          sentTo: (guardianResults[0] as { sent_to?: string }).sent_to,
        });
        onOpenChange(false); // the guardian OTP dialog owns the resubmit
        return;
      }

      const failedIds = ids.filter((_, i) =>
        failedResults.some((r) => r.index === i),
      );
      const reasons = bulkErrorMessages(env, MAX_REASONS_SHOWN).filter(isReadableServerMessage);
      toast.warning(
        t('actions.bulk_done_partial', {
          succeeded: env.summary.succeeded,
          total: env.summary.total,
        }),
        {
          description:
            reasons.length > 0
              ? t('actions.bulk_failed_reasons', 'Why some failed: {{reasons}}', { reasons: reasons.join('; ') })
              : t('actions.bulk_partial_reselected', 'The ones that failed are still selected so you can try again.'),
        },
      );
      onOpenChange(false);
      onSettled(env.summary.succeeded, env.summary.total, failedIds);
    } catch (err) {
      toast.error(t('actions.bulk_failed'), {
        description: apiErrorMessage(err, t),
      });
    }
  };

  const confirmDisabled = isPending || actions.length === 0;
  const configMessage = updaterConfigMessage(
    attempted && targetStatus === 'accepted',
    Boolean(networkConfig),
    networkConfigFailed,
    t,
  );

  // The guardian code resubmits the stashed payloads via
  // updateActionStatusBulk.
  const bulkGuardianOtpModal = (
    <GuardianOtpDialog
      open={!!bulkGuardianChallenge}
      onOpenChange={(next) => {
        if (!next) setBulkGuardianChallenge(null);
      }}
      sentTo={bulkGuardianChallenge?.sentTo}
      onLogout={() => {
        void signOut();
      }}
      onSubmitOtp={async (otp) => {
        const ch = bulkGuardianChallenge;
        if (!ch) return;
        const env2 = await mutateAsync({ payloads: ch.payloads, guardianOtp: otp });
        if (env2.summary.failed === 0) {
          const otherFailedIds = ch.otherFailedIds ?? [];
          const total = env2.summary.succeeded + otherFailedIds.length;
          setBulkGuardianChallenge(null);
          if (otherFailedIds.length > 0) {
            // Mixed batch: gated rows went through, others failed for a
            // non-guardian reason — keep those selected for a retry.
            toast.warning(
              t('actions.bulk_done_partial', { succeeded: env2.summary.succeeded, total }),
              { description: t('actions.bulk_partial_reselected', 'The ones that failed are still selected so you can try again.') },
            );
          } else {
            toast.success(t('actions.bulk_done_all', { count: env2.summary.succeeded }));
          }
          onSettled(env2.summary.succeeded, total, otherFailedIds);
          return;
        }
        // Still failing (wrong code, throttled): throw a classified error so
        // GuardianOtpDialog shows it inline and stays open.
        const failed = env2.results.find((r) => r.status === 'error') as
          | { error?: string; message?: string }
          | undefined;
        const code = guardianOtpErrorOf(failed) ?? failed?.error ?? 'UNKNOWN';
        throw new BulkSingleError(code, failed?.message ?? '', 422);
      }}
    />
  );

  return (
    <>
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && isPending) return; // don't allow dismiss mid-submit
        onOpenChange(next);
      }}
      title={t(titleKey, { count: actions.length })}
      contentClassName="sm:max-w-[480px]"
    >
      <div className="flex flex-col gap-0 overflow-y-auto p-6">
        <h2 className="text-lg font-bold">{t(titleKey, { count: actions.length })}</h2>
        <div className="py-4">
          {requiresConsent ? (
            <ConsentCheckbox
              text={consentText}
              checked={consentChecked}
              onCheckedChange={setConsentChecked}
              error={
                attempted && !consentChecked
                  ? t('actions.consent_required_error', 'Tick the box to agree before you confirm.')
                  : undefined
              }
            />
          ) : targetStatus === 'rejected' || targetStatus === 'cancelled' || targetStatus === 'completed' ? (
            <div className="space-y-2">
              <Label htmlFor="bulk-reason">{t('actions.bulk_reason_label')}</Label>
              <Textarea
                id="bulk-reason"
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                placeholder={t('actions.bulk_reason_placeholder')}
              />
            </div>
          ) : null}
        </div>
        {configMessage && (
          <p role="alert" className="mb-2 text-sm text-destructive sm:text-right">
            {configMessage}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleConfirm} disabled={confirmDisabled} className="min-w-[120px] font-semibold">
            {isPending ? t('actions.btn_updating') : t('actions.bulk_confirm_btn')}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
    {bulkGuardianOtpModal}
    <MinorBulkNoteDialog open={minorBulkNoteOpen} onOpenChange={setMinorBulkNoteOpen} />
    </>
  );
}
