import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AdultConfirm } from './adult-confirm';

export interface GuardianOtpStepProps {
  /** Where the code went, masked. */
  sentTo: string;
  /** The young person and the guardian use the same phone or email. */
  shared: boolean;
  /** The API accepted the code; only the adult confirmation is left. */
  codeAccepted: boolean;
  /** The guardian's account has no known age, so they confirm they are an adult. */
  needsAdultConfirm: boolean;
  disabled?: boolean;
  onSubmit: (input: { otp?: string; adultConfirmed?: boolean }) => void;
}

/** The parent or guardian enters their code, and confirms they are an adult when asked. */
export function GuardianOtpStep({
  sentTo,
  shared,
  codeAccepted,
  needsAdultConfirm,
  disabled = false,
  onSubmit,
}: Readonly<GuardianOtpStepProps>) {
  const { t } = useTranslation();
  const [otp, setOtp] = useState('');
  const [adult, setAdult] = useState(false);
  const codeReady = codeAccepted || /^\d{6}$/.test(otp);
  const ready = codeReady && (!needsAdultConfirm || adult);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        onSubmit({
          ...(codeAccepted ? {} : { otp }),
          ...(needsAdultConfirm ? { adultConfirmed: true } : {}),
        });
      }}
    >
      <p className="text-sm text-muted-foreground">
        {shared
          ? t(
              'minor_signup.code_sent_shared',
              'We sent a code to {{sentTo}}, which you share with your parent or guardian. This code confirms your parent or guardian: they enter it here. A second code may be sent when you sign in.',
              { sentTo },
            )
          : t(
              'minor_signup.code_sent',
              'We sent a code to your parent or guardian at {{sentTo}}. Ask them to enter it here.',
              { sentTo },
            )}
      </p>

      {!codeAccepted && (
        <div className="space-y-1.5">
          <Label htmlFor="guardian-otp">{t('minor_signup.code_label', "Parent or guardian's code")}</Label>
          <Input
            id="guardian-otp"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={otp}
            disabled={disabled}
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
          />
        </div>
      )}

      {needsAdultConfirm && <AdultConfirm checked={adult} disabled={disabled} onChange={setAdult} />}

      <Button type="submit" className="w-full" disabled={disabled || !ready}>
        {t('minor_signup.confirm', 'Confirm')}
      </Button>
    </form>
  );
}
