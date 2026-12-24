import { useTranslation } from 'react-i18next';
import { Label } from '@/components/ui/label';
import { BirthYearSelect } from '@/components/consent/u18/birth-year-select';
import { MINOR_MAX_AGE, birthYearFromAge } from '@/lib/guardian-consent';

export interface OwnBirthYearFieldProps {
  value: number | undefined;
  onChange: (birthYear: number | undefined) => void;
  showError: boolean;
  disabled?: boolean;
}

/**
 * A child's own year of birth, for a profile they create in their own session
 * (#1111). Every profile there is about the child, so the API needs the year.
 */
export function OwnBirthYearField({ value, onChange, showError, disabled }: Readonly<OwnBirthYearFieldProps>) {
  const { t } = useTranslation();
  return (
    <div className="mb-4 space-y-1.5">
      <Label htmlFor="own-birth-year">{t('profile.own_birth_year', 'Your year of birth')}</Label>
      <BirthYearSelect
        ariaLabel={null}
        idPrefix="own-birth"
        initialYear={value}
        maxAge={MINOR_MAX_AGE}
        disabled={disabled}
        onChange={(age) => onChange(age === undefined ? undefined : birthYearFromAge(age))}
        error={showError && value === undefined ? t('errors.subject_birth_year_required') : null}
      />
    </div>
  );
}
