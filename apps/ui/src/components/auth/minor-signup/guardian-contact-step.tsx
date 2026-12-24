import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { PhoneInput } from '@/components/auth/phone-input';
import { InlineFieldError, fieldErrorAria } from '@/components/forms/inline-field-error';
import { isValidPhoneNumber, type AuthIdentifier, type LoginChannel } from '@/lib/auth-api';
import { hasEmailShape } from '@/lib/email-shape';

export interface GuardianContactStepProps {
  /** The young person's own phone or email, for the "we share it" choice. */
  minor: AuthIdentifier;
  channels: LoginChannel[];
  disabled?: boolean;
  onSubmit: (guardian: AuthIdentifier) => void;
}

/**
 * The parent or guardian's phone or email. When the young person uses their
 * parent's phone or email, both are the same and one code proves it.
 */
export function GuardianContactStep({ minor, channels, disabled = false, onSubmit }: Readonly<GuardianContactStepProps>) {
  const { t } = useTranslation();
  const [shared, setShared] = useState(false);
  const [channel, setChannel] = useState<LoginChannel>(channels[0] ?? 'phone');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [email, setEmail] = useState('');
  const [attempted, setAttempted] = useState(false);

  const isPhone = channel === 'phone';
  const valid = isPhone ? isValidPhoneNumber(phoneNumber) : hasEmailShape(email.trim());
  const invalidKey = isPhone ? 'auth.toast_invalid_phone_desc' : 'auth.toast_invalid_email_desc';
  const error = attempted && !shared && !valid ? t(invalidKey) : null;
  const minorIsPhone = Boolean(minor.phoneNumber);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (shared) return onSubmit(minor);
        if (!valid) return;
        onSubmit(isPhone ? { phoneNumber } : { email: email.trim() });
      }}
    >
      <p className="text-sm text-muted-foreground">
        {t(
          'minor_signup.guardian_intro',
          'Because you are 18 or under, a parent or guardian confirms your sign-up. We will send them a code.',
        )}
      </p>

      <div className="flex items-start gap-2">
        <Checkbox
          id="minor-shared"
          checked={shared}
          disabled={disabled}
          onCheckedChange={(v) => setShared(v === true)}
        />
        <Label htmlFor="minor-shared" className="text-sm font-normal leading-snug">
          {minorIsPhone
            ? t('minor_signup.shared_phone', 'My parent or guardian uses this same phone number')
            : t('minor_signup.shared_email', 'My parent or guardian uses this same email')}
        </Label>
      </div>

      {!shared && (
        <>
          {channels.length > 1 && (
            <div className="flex rounded-full border border-border bg-muted p-1 text-sm">
              {channels.map((c) => (
                <button
                  key={c}
                  type="button"
                  disabled={disabled}
                  onClick={() => setChannel(c)}
                  className={[
                    'flex-1 rounded-full py-1.5 font-medium transition-colors capitalize',
                    channel === c ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                  ].join(' ')}
                >
                  {c}
                </button>
              ))}
            </div>
          )}
          {isPhone ? (
            <div className="space-y-1.5">
              <Label htmlFor="guardian-phone">{t('minor_signup.guardian_phone', "Parent or guardian's mobile number")}</Label>
              <PhoneInput
                id="guardian-phone"
                value={phoneNumber}
                onChange={setPhoneNumber}
                disabled={disabled}
                invalid={Boolean(error)}
                describedBy="guardian-contact-error"
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="guardian-email">{t('minor_signup.guardian_email', "Parent or guardian's email")}</Label>
              <Input
                id="guardian-email"
                type="email"
                value={email}
                disabled={disabled}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="off"
                {...fieldErrorAria('guardian-contact-error', error)}
              />
            </div>
          )}
          <InlineFieldError id="guardian-contact-error" message={error} />
        </>
      )}

      <Button type="submit" className="w-full" disabled={disabled}>
        {t('minor_signup.send_code', 'Send the code')}
      </Button>
    </form>
  );
}
