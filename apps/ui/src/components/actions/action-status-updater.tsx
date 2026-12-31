import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { updaterConfigMessage } from './updater-config-message';
import { useQueryClient } from '@tanstack/react-query';
import { useIsMobile } from '@/hooks/use-mobile';
import {
  updateActionStatus,
  type Action,
  type UpdateActionStatusPayload,
} from '@/lib/action-api';
import { useGuardianOtpGate } from '@/hooks/use-guardian-otp-gate';
import { ActionModalHeader } from './action-modal-header';
import { ConsentCheckbox } from './consent-checkbox';
import { ExchangeConsentNotice } from './exchange-consent-notice';
import { GuardianOtpDialog } from './guardian-otp-dialog';
import { getActionDisplay } from '@/lib/action-display';
import {
  currentExchangeStatement,
  renderConsentStatement,
  renderExchangeConsentStatement,
} from '@/lib/consent-copy';
import { cn } from '@/lib/utils';
import { useNetworkConfig } from '@/hooks/use-network-config';
import { useExchangeActionsEnabled } from '@/hooks/use-exchange-actions-enabled';
import { interactionLookupNetwork } from '@/lib/profile-actions';
import { useConsentConfig } from '@/hooks/use-consent-config';
import { useNetworkTheme } from '@/theme/theme-provider';

import {
  Dialog,
  DialogContent,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

import {
  Drawer,
  DrawerContent,
} from '@/components/ui/drawer';

import { useUpdateActionStatus, actionKeys } from '@/hooks/use-actions';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api-error';

interface ActionStatusUpdaterProps {
  action: Action | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The status the user intends to transition to, pre-selected by the action-card button. */
  suggestedStatus?: string;
}

export function ActionStatusUpdater({
  action,
  open,
  onOpenChange,
  suggestedStatus,
}: ActionStatusUpdaterProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const queryClient = useQueryClient();
  const { mutate: updateStatus, isPending } = useUpdateActionStatus();

  const successTitleByStatus: Record<string, string> = {
    accepted: t('actions.toast_status_accepted_title'),
    rejected: t('actions.toast_status_rejected_title'),
    completed: t('actions.toast_status_completed_title'),
    cancelled: t('actions.toast_status_cancelled_title'),
  };

  // An update that returns GUARDIAN_OTP_REQUIRED is stashed and replayed with
  // the guardian's code.
  const gate = useGuardianOtpGate<UpdateActionStatusPayload>(async (payload, otp) => {
    await updateActionStatus(payload, otp);
    void queryClient.invalidateQueries({ queryKey: actionKeys.all });
    toast.success(successTitleByStatus[payload.action_status] ?? t('actions.toast_status_accepted_title'), {
      description: t('actions.toast_updated_desc'),
    });
    onOpenChange(false);
  });

  const statusLabels: Record<string, string> = {
    accepted: t('actions.status_label_accepted'),
    rejected: t('actions.status_label_rejected'),
    completed: t('actions.status_label_completed'),
    cancelled: t('actions.status_label_cancelled'),
  };

  const STATUS_SUBTITLES: Record<string, string> = {
    accepted: t('actions.status_subtitle_accepted'),
    rejected: t('actions.status_subtitle_rejected'),
    cancelled: t('actions.status_subtitle_cancelled'),
    completed: t('actions.status_subtitle_completed'),
  };

  const targetStatus = suggestedStatus ?? '';
  const [consentChecked, setConsentChecked] = React.useState(false);
  const [remarks, setRemarks] = React.useState('');
  const [attempted, setAttempted] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setConsentChecked(false);
      setRemarks('');
      setAttempted(false);
      gate.setChallenge(null);
    }
  }, [open]);

  // Resolved from the network config, so consent fields need no prop drilling.
  const { data: networkConfig, isError: networkConfigFailed } = useNetworkConfig(
    action?.target_item_network ?? null,
  );

  const exchangeActionsOn = useExchangeActionsEnabled();
  const interaction = React.useMemo(() => {
    if (!networkConfig || !action) return null;
    const actionDef = networkConfig.actions?.[action.action_type];
    if (!actionDef) return null;
    return (
      (actionDef.interactions ?? []).find((i) => {
        const fromNet = i.from_network ?? networkConfig.id;
        const toNet = i.to_network ?? networkConfig.id;
        const fromItems = i.from_items ?? [];
        const toItems = i.to_items ?? [];
        return (
          fromNet === interactionLookupNetwork(networkConfig, action.source_item_network, exchangeActionsOn) &&
          i.from_domain === action.source_item_domain &&
          (fromItems.length === 0 || fromItems.includes(action.source_item_type)) &&
          toNet === interactionLookupNetwork(networkConfig, action.target_item_network, exchangeActionsOn) &&
          i.to_domain === action.target_item_domain &&
          (toItems.length === 0 || toItems.includes(action.target_item_type))
        );
      }) ?? null
    );
  }, [networkConfig, action, exchangeActionsOn]);

  // Reset when the resolved interaction changes (e.g. the network config loads
  // after opening), so a stale consentChecked cannot bypass a newly required
  // consent.
  React.useEffect(() => {
    setConsentChecked(false);
    setRemarks('');
  }, [interaction]);

  const { config } = useConsentConfig();
  const { brand } = useNetworkTheme();

  if (!action) return null;

  const revealStatuses = interaction?.reveals_pii_on_status ?? [];
  // A response to another exchange's request (any status but cancel) always
  // carries the exchange_accept consent, not only a status that reveals PII.
  const exchangeResponse =
    Boolean(action.exchange) && Boolean(action.ownership_roles?.includes('received')) && targetStatus !== 'cancelled';
  const requiresConsent = exchangeResponse || revealStatuses.includes(targetStatus);
  const actionDocs = config?.actions?.[action.action_type];
  const acceptDoc = actionDocs?.accept;
  const acceptVersion = acceptDoc?.versions.find((v) => v.version === acceptDoc.current_version);
  const exchangeDoc = exchangeResponse ? currentExchangeStatement(actionDocs, 'exchange_accept') : null;
  // Accept stage: the accepter shares details with whoever initiated the
  // request, so the counterparty noun is the source (requester) domain. A
  // missing statement shows empty, as for accept.
  const consentText =
    exchangeResponse && action.exchange
      ? renderExchangeConsentStatement(exchangeDoc?.statement ?? '', action.source_item_domain, action.exchange)
      : renderConsentStatement(acceptVersion?.statement ?? '', action.source_item_domain);
  const consentVersion = (exchangeResponse ? exchangeDoc?.version : acceptDoc?.current_version) ?? 1;
  // The full notice, when the config has one, is read before the tick.
  const exchangeNotice =
    exchangeResponse && action.exchange && exchangeDoc?.notice
      ? {
          title: renderExchangeConsentStatement(exchangeDoc.notice.title, action.source_item_domain, action.exchange),
          content: renderExchangeConsentStatement(exchangeDoc.notice.content, action.source_item_domain, action.exchange),
        }
      : null;
  const consentError =
    attempted && !consentChecked
      ? t('actions.consent_required_error', 'Tick the box to agree before you confirm.')
      : undefined;

  const handleSubmit = () => {
    setAttempted(true);
    // Without the config we cannot tell whether consent is required; the
    // message under the buttons says so.
    // Only accepting needs the network config: it says whether consent is asked.
    if (!networkConfig && targetStatus === 'accepted') return;
    if (requiresConsent && !consentChecked) {
      document.getElementById('consent-acknowledge')?.focus();
      return;
    }
    if (!targetStatus) {
      toast.error(t('actions.toast_no_status_title'), {
        description: t('actions.toast_no_status_desc'),
      });
      return;
    }

    const payload: UpdateActionStatusPayload = {
      action_id: action.action_id,
      action_status: targetStatus,
      ...(requiresConsent
        ? {
            consent: {
              acknowledged: true as const,
              version: consentVersion,
              brand: brand === 'standard' ? null : brand,
            },
          }
        : remarks.trim()
          ? { remarks: remarks.trim() }
          : {}),
    };

    updateStatus(payload, {
      onSuccess: () => {
        toast.success(successTitleByStatus[targetStatus] ?? t('actions.toast_status_accepted_title'), {
          description: t('actions.toast_updated_desc'),
        });
        onOpenChange(false);
      },
      onError: (error: Error) => {
        // A minor ward needs guardian confirmation: open the OTP challenge
        // instead of an error toast. The form hides while the challenge is
        // open; closing it here would unmount the OTP dialog with it.
        if (gate.captureIfGuardianRequired(error, payload)) return;
        toast.error(t('actions.toast_update_failed', { message: apiErrorMessage(error, t) }));
      },
    });
  };

  const formContent = (
    <div className="space-y-4">
      {requiresConsent && exchangeNotice ? (
        <ExchangeConsentNotice
          title={exchangeNotice.title}
          content={exchangeNotice.content}
          statement={consentText}
          checked={consentChecked}
          onCheckedChange={setConsentChecked}
          error={consentError}
        />
      ) : requiresConsent ? (
        <ConsentCheckbox
          text={consentText}
          checked={consentChecked}
          onCheckedChange={setConsentChecked}
          error={consentError}
        />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="action-remarks">{t('actions.remarks_label')}</Label>
          <Textarea
            id="action-remarks"
            value={remarks}
            onChange={(e) => setRemarks(e.target.value)}
            placeholder={t('actions.remarks_placeholder')}
          />
        </div>
      )}
    </div>
  );

  // Header band from the target status, else the action type.
  const headerKey = targetStatus || action.action_type || 'connect';
  const display = getActionDisplay(headerKey);
  const actionLabel = statusLabels[targetStatus] ?? display.label;
  const subtitle = STATUS_SUBTITLES[targetStatus] ?? t('actions.updater_subtitle_fallback', { actionType: action.action_type ?? 'action' });

  const header = (
    <ActionModalHeader
      actionKey={headerKey}
      title={targetStatus ? t('actions.updater_title_with_status', { actionLabel }) : t('actions.updater_title_default')}
      description={subtitle}
      fromDomain={action.source_item_domain}
      toDomain={action.target_item_domain}
      domains={networkConfig?.domains}
    />
  );

  const configMessage = updaterConfigMessage(
    attempted && targetStatus === 'accepted',
    Boolean(networkConfig),
    networkConfigFailed,
    t,
  );

  const footer = (
    <div className="space-y-2">
      {configMessage && (
        <p role="alert" className="text-sm text-destructive sm:text-right">
          {configMessage}
        </p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
          {t('common.cancel')}
        </Button>
        <Button
          onClick={handleSubmit}
          disabled={isPending}
          className={cn('min-w-[120px] font-semibold shadow-sm', display.buttonClass)}
        >
          {isPending ? t('actions.btn_updating') : t('actions.btn_submit')}
        </Button>
      </div>
    </div>
  );

  const guardianOtpDialog = (
    <GuardianOtpDialog
      open={!!gate.challenge}
      onOpenChange={(o) => {
        if (o) return;
        gate.setChallenge(null);
        onOpenChange(false);
      }}
      onSubmitOtp={gate.submitOtp}
      purpose={{ kind: 'accept' }}
      sentTo={gate.sentTo}
    />
  );

  if (isMobile) {
    return (
      <>
        <Drawer open={open && !gate.challenge} onOpenChange={onOpenChange}>
          <DrawerContent className="max-h-[90dvh] overflow-hidden p-0">
            <div className="px-6 pt-6">{header}</div>
            <div className="px-6 pb-4 overflow-y-auto">{formContent}</div>
            <div className="border-t px-6 py-4">{footer}</div>
          </DrawerContent>
        </Drawer>
        {guardianOtpDialog}
      </>
    );
  }

  return (
    <>
      <Dialog open={open && !gate.challenge} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-[520px] max-h-[90dvh] overflow-y-auto gap-0 p-6">
          {header}
          <div className="py-4">{formContent}</div>
          {footer}
        </DialogContent>
      </Dialog>
      {guardianOtpDialog}
    </>
  );
}
