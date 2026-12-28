import * as React from 'react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RJSFSchema } from '@rjsf/utils';
import type { DotActionSchema } from '@/engine/types';
import { useIsMobile } from '@/hooks/use-mobile';
import { SchemaForm } from '@/components/forms/schema-form';
import { resolveRefs } from '@/engine/schema/resolve-schema';
import { ActionModalHeader } from './action-modal-header';
import { ConsentCheckbox } from './consent-checkbox';
import { ExchangeConsentNotice } from './exchange-consent-notice';
import { getActionDisplay } from '@/lib/action-display';
import { ACTION_CONSENT_SENTINEL } from '@/lib/action-api';
import {
  currentExchangeStatement,
  renderConsentStatement,
  renderExchangeConsentStatement,
} from '@/lib/consent-copy';
import { cn } from '@/lib/utils';
import { useConsentConfig } from '@/hooks/use-consent-config';
import { useNetworkTheme } from '@/theme/theme-provider';

import {
  Dialog,
  DialogContent,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';

import {
  Drawer,
  DrawerContent,
} from '@/components/ui/drawer';

interface ActionModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actionSchema: DotActionSchema;
  onSubmit: (formData: Record<string, unknown>) => void;
  loading?: boolean;
  /** Values to re-seed the form with, e.g. after a failed submit. Must be stable. */
  initialData?: Record<string, unknown>;
  /**
   * Minor ward on a guardian-gated domain: ticking the consent submits, so
   * ActionHandler's guardian confirm and OTP flow starts without a separate
   * Confirm.
   */
  minor?: boolean;
  /** The server's per-field messages from the last failed submit. */
  serverErrors?: Record<string, string>;
  /**
   * The exchange holding the target, when it is a copy of another exchange's
   * record: the dialog then asks for the `exchange_initiate` statement, always.
   */
  exchange?: string | null;
}

const ACTION_FORM_ID = 'action-requirement-form';
const CONSENT_ID = 'consent-acknowledge';

// Subtitle i18n keys per known action; others use
// actions.modal_subtitle_fallback with the action title.
const ACTION_SUBTITLE_KEYS: Record<string, string> = {
  connect: 'actions.modal_subtitle_connect',
  accept: 'actions.modal_subtitle_accept',
  reject: 'actions.modal_subtitle_reject',
  cancel: 'actions.modal_subtitle_cancel',
  complete: 'actions.modal_subtitle_complete',
};

export function ActionModal({
  open,
  onOpenChange,
  actionSchema,
  onSubmit,
  loading = false,
  initialData,
  minor = false,
  serverErrors,
  exchange = null,
}: ActionModalProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [resolvedSchema, setResolvedSchema] = React.useState<RJSFSchema | null>(null);
  const { config } = useConsentConfig();
  const { brand } = useNetworkTheme();
  const actionType = actionSchema.action_type;
  const actionDocs = config?.actions?.[actionType];
  const initDoc = actionDocs?.initiate;
  const initVersion = initDoc?.versions.find((v) => v.version === initDoc.current_version);
  // On a copy the exchange statement stands in for the initiate one; a config
  // without it shows an empty statement, as a missing initiate does.
  const exchangeDoc = exchange ? currentExchangeStatement(actionDocs, 'exchange_initiate') : null;
  // Initiate stage: the actor shares details with the item they're connecting
  // to, so the counterparty noun is the target domain.
  const consentText = exchange
    ? renderExchangeConsentStatement(exchangeDoc?.statement ?? '', actionSchema.to_domain, exchange)
    : renderConsentStatement(initVersion?.statement ?? '', actionSchema.to_domain);
  // The full notice, when the config has one, is read before the tick.
  const exchangeNotice =
    exchange && exchangeDoc?.notice
      ? {
          title: renderExchangeConsentStatement(exchangeDoc.notice.title, actionSchema.to_domain, exchange),
          content: renderExchangeConsentStatement(exchangeDoc.notice.content, actionSchema.to_domain, exchange),
        }
      : null;
  const consentRequired = exchange !== null || (actionSchema.reveals_pii_on_status?.length ?? 0) > 0;
  const [consentChecked, setConsentChecked] = useState(false);
  const [consentAttempted, setConsentAttempted] = useState(false);
  // Read at submit time: a minor's tick submits in the same event, before state updates.
  const consentRef = React.useRef(false);

  React.useEffect(() => {
    if (!open) return;

    setConsentChecked(false);
    consentRef.current = false;
    setConsentAttempted(false);

    const reqSchema = actionSchema.requirement_schema;
    if (!reqSchema) {
      setResolvedSchema(null);
      return;
    }

    if ('$ref' in reqSchema && typeof reqSchema.$ref === 'string') {
      resolveRefs(reqSchema as RJSFSchema)
        .then(setResolvedSchema)
        .catch(() => setResolvedSchema(null));
    } else {
      setResolvedSchema(reqSchema as RJSFSchema);
    }
  }, [open, actionSchema]);

  const submitPayload = (formData: Record<string, unknown>) => {
    const payload: Record<string, unknown> = { ...formData };
    if (consentRequired) {
      payload[ACTION_CONSENT_SENTINEL] = {
        acknowledged: true as const,
        version: (exchange ? exchangeDoc?.version : initDoc?.current_version) ?? 1,
        brand: brand === 'standard' ? null : brand,
      };
    }
    onSubmit(payload);
  };

  // Confirm: a missing tick shows its message under the consent box instead.
  const handleSubmit = (formData: Record<string, unknown>) => {
    if (consentRequired && !consentRef.current) {
      setConsentAttempted(true);
      document.getElementById(CONSENT_ID)?.focus();
      return;
    }
    submitPayload(formData);
  };

  // Minor: the consent tick submits, via the form's native submit when there
  // is a form so validation runs.
  const handleMinorConsentTick = () => {
    const formEl = document.getElementById(ACTION_FORM_ID) as HTMLFormElement | null;
    if (resolvedSchema && formEl) {
      formEl.requestSubmit();
    } else submitPayload({});
  };

  const consentError =
    consentAttempted && !consentChecked
      ? t('actions.consent_required_error', 'Tick the box to agree before you confirm.')
      : undefined;
  const onConsentChange = (v: boolean) => {
    consentRef.current = v;
    setConsentChecked(v);
    if (v && minor) handleMinorConsentTick();
  };

  const formContent = (
    <>
      {resolvedSchema ? (
        <SchemaForm
          id={ACTION_FORM_ID}
          schema={resolvedSchema}
          formData={initialData}
          hideSubmit
          disabled={loading}
          onSubmit={handleSubmit}
          {...(serverErrors ? { serverErrors } : {})}
        />
      ) : (
        <p className="text-muted-foreground text-sm">{t('actions.modal_no_form')}</p>
      )}
      {consentRequired && exchangeNotice && (
        <ExchangeConsentNotice
          title={exchangeNotice.title}
          content={exchangeNotice.content}
          statement={consentText}
          id={CONSENT_ID}
          checked={consentChecked}
          error={consentError}
          onCheckedChange={onConsentChange}
        />
      )}
      {consentRequired && !exchangeNotice && (
        <ConsentCheckbox
          text={consentText}
          id={CONSENT_ID}
          checked={consentChecked}
          error={consentError}
          onCheckedChange={onConsentChange}
        />
      )}
    </>
  );

  const confirmButtonProps = resolvedSchema
    ? { type: 'submit' as const, form: ACTION_FORM_ID }
    : { type: 'button' as const, onClick: () => handleSubmit({}) };

  const actionKey = actionSchema.action_type ?? 'connect';
  const display = getActionDisplay(actionKey);
  const actionTitle = display.label;
  // The consent card frames the action, so the generic subtitle is dropped.
  const subtitleKey = ACTION_SUBTITLE_KEYS[actionKey.toLowerCase()];
  const subtitle = consentRequired
    ? undefined
    : subtitleKey
      ? t(subtitleKey)
      : t('actions.modal_subtitle_fallback', { actionTitle });

  const header = (
    <ActionModalHeader
      actionKey={actionKey}
      title={actionTitle}
      description={subtitle}
      fromDomain={actionSchema.from_domain}
      toDomain={actionSchema.to_domain}
    />
  );

  const footer = (
    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <Button
        variant="outline"
        onClick={() => onOpenChange(false)}
        disabled={loading}
      >
        {t('common.cancel')}
      </Button>
      <Button
        {...confirmButtonProps}
        disabled={loading}
        className={cn('min-w-[120px] font-semibold shadow-sm', display.buttonClass)}
      >
        {loading ? t('actions.modal_processing') : t('actions.modal_confirm')}
      </Button>
    </div>
  );

  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="max-h-[90dvh] overflow-hidden p-0">
          <div className="px-6 pt-6">{header}</div>
          <div className="px-6 pb-4 overflow-y-auto">{formContent}</div>
          <div className="border-t px-6 py-4">{footer}</div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Fixed header and footer with a scrolling body, so a long consent
          statement does not push Cancel/Confirm off screen. */}
      <DialogContent className="sm:max-w-[520px] max-h-[90dvh] overflow-hidden gap-0 p-0 flex flex-col">
        <div className="px-6 pt-6">{header}</div>
        <div className="px-6 py-4 overflow-y-auto">{formContent}</div>
        <div className="px-6 pb-6">{footer}</div>
      </DialogContent>
    </Dialog>
  );
}
