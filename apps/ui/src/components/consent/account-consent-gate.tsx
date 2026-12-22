import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConsentModal } from '@/components/consent/consent-modal';
import { AccountGateError } from '@/components/consent/account-gate-error';
import {
  loadOutstandingConsent,
  recordGateConsent,
  reloadMatchesStale,
  type OutstandingConsent,
} from '@/lib/consent-gate';

export interface AccountConsentGateProps {
  outstanding: OutstandingConsent;
  /** Called once every document is recorded, or nothing is owed any more. */
  onDone: () => void;
  onSignOut: () => void;
}

/**
 * The terms/privacy gate for a signed-in account. Each accepted document is
 * recorded with `POST /consent-records` at the version shown.
 *
 * A 409 `CONSENT_VERSION_STALE` means a document changed while it was on
 * screen: the documents are read again and shown, but only when they now
 * carry the version the 409 named; otherwise asking again would loop, so the
 * blocking error shows instead. Any other failure also shows the blocking
 * error, with Retry and Sign out: the person never lands unrecorded.
 */
export function AccountConsentGate({ outstanding, onDone, onSignOut }: Readonly<AccountConsentGateProps>) {
  const { t } = useTranslation();
  const [current, setCurrent] = React.useState(outstanding);
  const [failed, setFailed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  // State lags a fast double press; the ref does not, so one press is one write.
  const inFlight = React.useRef(false);

  const run = async (step: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await step();
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const showReloaded = (next: OutstandingConsent | null) => {
    if (!next) {
      onDone();
      return;
    }
    setFailed(false);
    setCurrent(next);
  };

  const accept = () =>
    run(async () => {
      const result = await recordGateConsent(current.pendingConsent);
      if (result.kind === 'recorded') {
        onDone();
        return;
      }
      const next = await loadOutstandingConsent(current.pendingConsent.network, current.pendingConsent.brand);
      if (!reloadMatchesStale(next, result)) {
        setFailed(true);
        return;
      }
      if (next) toast.info(t('consent.version_changed', 'This document was just updated. Please read it again.'));
      showReloaded(next);
    });

  const retry = () =>
    run(async () => {
      showReloaded(await loadOutstandingConsent(current.pendingConsent.network, current.pendingConsent.brand));
    });

  if (failed) {
    return <AccountGateError busy={busy} onRetry={() => void retry()} onSignOut={onSignOut} />;
  }

  return (
    <ConsentModal
      // A new document set remounts the modal, so the reading progress restarts.
      key={current.pendingConsent.items.map((i) => `${i.category}:${i.version}`).join(',')}
      open={true}
      mode="gate"
      initialTab="privacy"
      config={current.config}
      variant={current.variant}
      busy={busy}
      onSignOut={onSignOut}
      onAccept={() => {
        void accept();
      }}
    />
  );
}
