import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { setAccountAge } from '@/lib/account-api';
import { BirthYearSelect } from '@/components/consent/u18/birth-year-select';
import { apiErrorMessage, readApiError } from '@/lib/api-error';
import { isMinorFromAge } from '@/lib/guardian-consent';

export interface DobStepProps {
  /** The signed-in account the age is recorded on. */
  accountId: string;
  /** Called once the year has been recorded, with whether the account holder is a minor. */
  onResolved: (isMinor: boolean) => void;
}

/**
 * The signed-in account holder's own year of birth, stored once. A year that
 * makes them 18 or under is confirmed first: the API refuses a minor's age on
 * an account and the person is signed out, so a parent who picked their
 * child's year by mistake would be turned away.
 */
export function DobStep({ accountId, onResolved }: DobStepProps) {
  const { t } = useTranslation();
  const [age, setAge] = React.useState<number | undefined>(undefined);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmingMinor, setConfirmingMinor] = React.useState(false);
  const label = t('u18.own_year_label', 'Your own year of birth');

  const send = async (value: number) => {
    setIsSubmitting(true);
    try {
      const result = await setAccountAge(accountId, value);
      onResolved(result.isMinor);
    } catch (err) {
      if (readApiError(err).status === 400) {
        setError(t('u18.dob_error_invalid', 'That birth year looks invalid.'));
      } else {
        toast.error(
          apiErrorMessage(err, t, t('u18.dob_error_generic', "Couldn't save your birth year. Please try again.")),
        );
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (age === undefined) {
      setError(t('form.error_required', '{{label}} is required.', { label }));
      document.getElementById('u18-dob-year')?.focus();
      return;
    }
    if (isMinorFromAge(age)) {
      setConfirmingMinor(true);
      return;
    }
    void send(age);
  };

  if (confirmingMinor && age !== undefined) {
    return (
      <div className="flex flex-col gap-4" role="alertdialog" aria-labelledby="u18-dob-confirm">
        <p id="u18-dob-confirm" className="text-sm text-foreground">
          {t(
            'u18.own_year_confirm_minor',
            "You entered a year that makes you 18 or under. People aged 18 or under can't have their own account. Is this your own year of birth?",
          )}
        </p>
        <Button type="button" disabled={isSubmitting} className="w-full" onClick={() => void send(age)}>
          {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('u18.own_year_confirm_yes', "Yes, it's my own year")}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={isSubmitting}
          className="w-full"
          onClick={() => {
            setConfirmingMinor(false);
            setAge(undefined);
          }}
        >
          {t('u18.own_year_confirm_no', 'No, change it')}
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="space-y-1.5">
        <Label htmlFor="u18-dob-year">{label}</Label>
        <BirthYearSelect
          idPrefix="u18-dob"
          ariaLabel={null}
          disabled={isSubmitting}
          error={error}
          onChange={(next) => {
            setAge(next);
            setError(null);
          }}
        />
      </div>
      <Button type="submit" disabled={isSubmitting} className="w-full">
        {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
        {t('u18.dob_continue', 'Continue')}
      </Button>
    </form>
  );
}
