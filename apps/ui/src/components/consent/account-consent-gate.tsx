import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConsentModal } from '@/components/consent/consent-modal';
import { loadOutstandingConsent, recordGateConsent, type OutstandingConsent } from '@/lib/consent-gate';

export interface AccountConsentGateProps {
  outstanding: OutstandingConsent;
  /** Called once the documents are recorded, or the write failed (asked again next sign-in). */
  onDone: () => void;
}

/**
 * The terms/privacy gate after sign-in. Each accepted document is recorded
 * with `POST /consent-records` at the version shown. A 409
 * `CONSENT_VERSION_STALE` means a document changed while it was on screen:
 * the current documents are read again and shown, and the person is asked
 * again. Any other failure is non-fatal: the user lands and is asked again
 * next sign-in.
 */
export function AccountConsentGate({ outstanding, onDone }: Readonly<AccountConsentGateProps>) {
  const { t } = useTranslation();
  const [current, setCurrent] = React.useState(outstanding);
  const [busy, setBusy] = React.useState(false);

  const accept = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await recordGateConsent(current.pendingConsent);
      if (result === 'recorded') {
        onDone();
        return;
      }
      const next = await loadOutstandingConsent(current.pendingConsent.network, current.pendingConsent.brand);
      if (!next) {
        onDone();
        return;
      }
      toast.info(t('consent.version_changed', 'This document was just updated. Please read it again.'));
      setCurrent(next);
    } catch {
      toast.error(t('auth.toast_consent_persist_error'));
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConsentModal
      // A new document set remounts the modal, so the reading progress restarts.
      key={current.pendingConsent.items.map((i) => `${i.category}:${i.version}`).join(',')}
      open={true}
      mode="gate"
      initialTab="privacy"
      config={current.config}
      variant={current.variant}
      onAccept={() => {
        void accept();
      }}
    />
  );
}
