import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Info } from 'lucide-react';
import { BirthYearSelect } from '@/components/consent/u18/birth-year-select';

export interface SignupDobStepProps {
  /** Called with the derived age on Continue. No API call. */
  onSubmit: (age: number) => void;
  /** True when an existing user is backfilling a missing DOB; switches the heading copy. */
  existing?: boolean;
}

/**
 * Birth-year step used only by the legacy OTP login page (`OtpLoginPage`),
 * whose OTP endpoints the API does not serve; the Keycloak panel does not use
 * it. Collects the age only; the caller shows a minor the hand-over notice.
 */
export function SignupDobStep({ onSubmit, existing = false }: SignupDobStepProps) {
  const { t } = useTranslation();
  const [age, setAge] = React.useState<number | undefined>(undefined);
  const [error, setError] = React.useState<string | null>(null);

  return (
    <div className="flex flex-col gap-6">
      <h2 className="text-2xl font-bold text-foreground">
        {existing
          ? t('auth.dob_title_existing', 'Please confirm your birth year')
          : t('auth.signup_dob_title', 'To create an account, please provide')}
      </h2>

      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (age !== undefined) {
            onSubmit(age);
            return;
          }
          setError(t('form.error_required', '{{label}} is required.', { label: t('auth.dob_label_year', 'Birth year') }));
          document.getElementById('signup-dob-year')?.focus();
        }}
      >
        <div className="space-y-2">
          <label htmlFor="signup-dob-year" className="text-base font-semibold">
            {t('auth.signup_dob_label_ym', 'Select your birth year')}
          </label>
          <BirthYearSelect
            idPrefix="signup-dob"
            error={error}
            onChange={(next) => {
              setAge(next);
              setError(null);
            }}
          />
        </div>

        <button
          type="submit"
          className="flex w-full items-center justify-center gap-2 rounded-md py-3 text-sm font-semibold transition-all disabled:opacity-60 bg-brand-cta h-12"
        >
          {t('auth.signup_dob_continue', 'Continue')}
          <ArrowRight className="h-4 w-4" />
        </button>

        <div className="rounded-lg border border-border bg-muted/50 p-4">
          <div className="mb-1 flex items-center gap-2">
            <Info className="h-4 w-4 text-muted-foreground" />
            <p className="text-sm font-semibold">{t('auth.signup_dob_how_title', 'How it works')}</p>
          </div>
          <p className="text-sm text-muted-foreground">
            {t(
              'auth.signup_dob_how_desc',
              'Pick your year of birth. If you are 19 or older, you go on to create your account. If you are 18 or under, a parent or guardian signs in with their own phone or email and creates your profile.',
            )}
          </p>
        </div>
      </form>
    </div>
  );
}
