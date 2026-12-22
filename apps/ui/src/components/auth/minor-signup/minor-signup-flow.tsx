import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { OctagonX } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { apiErrorMessage, codeMessage, readApiError } from '@/lib/api-error';
import {
  confirmMinorSignupGuardian,
  startMinorSignup,
  type AuthIdentifier,
  type LoginChannel,
} from '@/lib/auth-api';
import { ChildNameStep } from './child-name-step';
import { GuardianContactStep } from './guardian-contact-step';
import { GuardianOtpStep } from './guardian-otp-step';

export interface MinorSignupFlowProps {
  /** The young person's own phone or email from the sign-up form. */
  minor: AuthIdentifier;
  initialName: string;
  birthYear: number;
  network: string;
  domain: string;
  channels: LoginChannel[];
  /** Hands off to sign-in once the guardian has confirmed. */
  onSignIn: () => void;
  /** Back to the start, so a parent or guardian can sign in instead. */
  onRestart: () => void;
}

type Step =
  | { kind: 'name' }
  | { kind: 'guardian'; name: string }
  | { kind: 'code'; sentTo: string; shared: boolean; codeAccepted: boolean; needsAdultConfirm: boolean }
  | { kind: 'done'; loginHint: string }
  /** Minor sign-in is turned off on this deployment (`MINOR_SESSIONS_DISABLED`). */
  | { kind: 'unavailable' };

/**
 * Minor sign-up copy that differs from the same code elsewhere: here the
 * reader is the young person, not the guardian, and the codes are about this
 * sign-up rather than an ordinary one.
 */
const MINOR_SIGNUP_MESSAGES: Readonly<Record<string, readonly [key: string, english: string]>> = {
  GUARDIAN_MUST_BE_ADULT: [
    'minor_signup.guardian_must_be_adult',
    'This parent or guardian cannot confirm your sign-up, because their account belongs to someone aged 18 or under. Ask an adult parent or guardian to use their own phone number or email.',
  ],
  SIGNUP_RATE_LIMITED: ['minor_signup.error_signup_rate_limited', "Too many sign-ups for this phone number or email today. Please try again tomorrow."],
  OTP_REQUIRED: ['minor_signup.error_otp_required', "Enter the code that was sent."],
  INVALID_OTP: ['minor_signup.error_invalid_otp', "That code is wrong or has expired. Check it and try again."],
  OTP_PROVIDER_UNAVAILABLE: ['minor_signup.error_otp_provider_unavailable', "We could not send a code right now. Please try again later."],
};

export function minorSignupErrorMessage(err: unknown, t: TFunction): string {
  const code = readApiError(err).code;
  const entry = code ? MINOR_SIGNUP_MESSAGES[code] : undefined;
  return entry ? t(entry[0], entry[1]) : apiErrorMessage(err, t);
}

/**
 * Sign-up for someone aged 18 or under (#1111): their name, then their parent
 * or guardian's phone or email, then the guardian's code. Nothing is created
 * until the guardian's code is accepted; the young person then signs in with
 * their own phone or email (or the shared one).
 */
export function MinorSignupFlow({
  minor,
  initialName,
  birthYear,
  network,
  domain,
  channels,
  onSignIn,
  onRestart,
}: Readonly<MinorSignupFlowProps>) {
  const { t } = useTranslation();
  const [step, setStep] = useState<Step>({ kind: 'name' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fail = (err: unknown) => {
    if (readApiError(err).code === 'MINOR_SESSIONS_DISABLED') setStep({ kind: 'unavailable' });
    else setError(minorSignupErrorMessage(err, t));
  };

  const sendCode = async (name: string, guardian: AuthIdentifier) => {
    setBusy(true);
    setError(null);
    try {
      const res = await startMinorSignup({
        minor,
        minorName: name,
        minorBirthYear: birthYear,
        guardian,
        network,
        domain,
      });
      setStep({ kind: 'code', sentTo: res.guardianSentTo, shared: res.shared, codeAccepted: false, needsAdultConfirm: false });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (input: { otp?: string; adultConfirmed?: boolean }) => {
    if (step.kind !== 'code') return;
    setBusy(true);
    setError(null);
    try {
      const res = await confirmMinorSignupGuardian(input);
      setStep({ kind: 'done', loginHint: res.loginHint });
    } catch (err) {
      // The code was accepted; only the adult declaration is missing, so the
      // retry sends the tick and no code.
      if (readApiError(err).code === 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED') {
        setStep({ ...step, codeAccepted: true, needsAdultConfirm: true });
      } else {
        fail(err);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="minor-signup">
      {error && (
        <Alert variant="destructive">
          <OctagonX className="size-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {step.kind === 'name' && (
        <ChildNameStep initialName={initialName} disabled={busy} onSubmit={(name) => setStep({ kind: 'guardian', name })} />
      )}
      {step.kind === 'guardian' && (
        <GuardianContactStep
          minor={minor}
          channels={channels}
          disabled={busy}
          onSubmit={(guardian) => {
            void sendCode(step.name, guardian);
          }}
        />
      )}
      {step.kind === 'code' && (
        <GuardianOtpStep
          sentTo={step.sentTo}
          shared={step.shared}
          codeAccepted={step.codeAccepted}
          needsAdultConfirm={step.needsAdultConfirm}
          disabled={busy}
          onSubmit={(input) => {
            void confirm(input);
          }}
        />
      )}
      {step.kind === 'unavailable' && <MinorSignupUnavailable onRestart={onRestart} />}
      {step.kind === 'done' && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t(
              'minor_signup.done',
              'Your parent or guardian has confirmed. Now sign in with {{hint}} to finish.',
              { hint: step.loginHint },
            )}
          </p>
          <Button type="button" className="w-full" onClick={onSignIn}>
            {t('minor_signup.sign_in', 'Sign in to finish')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Minor sign-up is off on this instance (`MINOR_SESSIONS_DISABLED`). */
export function MinorSignupUnavailable({ onRestart }: Readonly<{ onRestart: () => void }>) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4" role="status">
      <p className="text-sm text-muted-foreground">{codeMessage('MINOR_SESSIONS_DISABLED', t)}</p>
      <Button type="button" className="w-full" onClick={onRestart}>
        {t('u18.guardian_sign_in', 'Sign in as a parent or guardian')}
      </Button>
    </div>
  );
}
