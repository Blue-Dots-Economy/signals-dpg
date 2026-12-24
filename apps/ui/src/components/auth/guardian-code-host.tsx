import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuardianOtpDialog } from '@/components/actions/guardian-otp-dialog';
import { toast } from 'sonner';
import { setGuardianCodePrompt, type GuardianCodeAsk } from '@/lib/guardian-code-prompt';
import { onSessionScopeRefused } from '@/lib/auth-events';
import { codeMessage } from '@/lib/api-error';

/** One id, so a burst of refusals replaces the notice instead of stacking it. */
const SESSION_SCOPE_NOTICE_ID = 'session-scope-not-allowed';

interface OpenAsk {
  ask: GuardianCodeAsk;
  done: () => void;
  cancel: () => void;
}

/**
 * The dialog behind every guardian-code challenge in a child's own session
 * (#1111). Mounted once; the api-client asks through `guardian-code-prompt`.
 * A refused code stays in the dialog with its message; any other answer to
 * the resend closes it and goes to the caller. Closing it gives up, and the
 * original request fails as it was.
 *
 * It also shows the fallback notice for any request closed to a child's own
 * session (403 `SESSION_SCOPE_NOT_ALLOWED`): ask a parent or guardian.
 */
export function GuardianCodeHost() {
  const { t } = useTranslation();
  const [open, setOpen] = useState<OpenAsk | null>(null);
  const openRef = useRef<OpenAsk | null>(null);
  openRef.current = open;

  useEffect(
    () =>
      setGuardianCodePrompt(
        (ask) =>
          new Promise<void>((resolve, reject) => {
            setOpen({
              ask,
              done: () => {
                setOpen(null);
                resolve();
              },
              cancel: () => {
                setOpen(null);
                reject(new Error('Guardian code not given'));
              },
            });
          }),
      ),
    [],
  );

  useEffect(
    () =>
      onSessionScopeRefused(() =>
        toast.info(codeMessage('SESSION_SCOPE_NOT_ALLOWED', t), { id: SESSION_SCOPE_NOTICE_ID }),
      ),
    [t],
  );

  // A prompt left open on unmount must not hang its request forever.
  useEffect(() => () => openRef.current?.cancel(), []);

  if (!open) return null;
  const { ask } = open;
  return (
    <GuardianOtpDialog
      open
      onOpenChange={(next) => {
        if (!next) open.cancel();
      }}
      purpose={{ kind: ask.reveal ? 'own_reveal' : 'own_change' }}
      sentTo={ask.sentTo}
      title={t('u18.child_code_title', 'Your parent or guardian needs to approve this')}
      description={
        ask.sentTo
          ? t('u18.child_code_desc_sent_to', {
              sentTo: ask.sentTo,
              defaultValue: 'We sent a code to your parent or guardian at {{sentTo}}. Enter it below.',
            })
          : t('u18.child_code_desc', 'We sent a code to your parent or guardian. Enter it below.')
      }
      onSubmitOtp={async (otp) => {
        await ask.send(otp);
        open.done();
      }}
    />
  );
}
