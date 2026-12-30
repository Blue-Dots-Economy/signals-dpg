import { useTranslation } from 'react-i18next';
import { Label } from '@/components/ui/label';
import { BirthYearSelect } from '@/components/consent/u18/birth-year-select';
import { MINOR_MAX_AGE, birthYearFromAge } from '@/lib/guardian-consent';

/** Who a new profile is for: the signed-in person, or their child. */
export type ProfileSubject =
  | { kind: 'self' }
  | { kind: 'child'; birthYear: number | undefined };

export const SELF_SUBJECT: ProfileSubject = { kind: 'self' };

export function childSubject(birthYear?: number): ProfileSubject {
  return { kind: 'child', birthYear };
}

/** A child's profile still missing the year of birth. */
export function missingBirthYear(subject: ProfileSubject): boolean {
  return subject.kind === 'child' && subject.birthYear === undefined;
}

export interface ProfileSubjectFieldsProps {
  value: ProfileSubject;
  onChange: (next: ProfileSubject) => void;
  /** Show field errors (after a submit attempt). */
  showErrors: boolean;
  disabled?: boolean;
}

/**
 * "Who is this profile for?" on a domain where a child's profile needs a
 * parent or guardian. A child aged 18 or under has no account of their own:
 * the parent or guardian creates and manages the profile from their account,
 * and confirms it with a code sent to their own phone or email.
 */
export function ProfileSubjectFields({ value, onChange, showErrors, disabled }: Readonly<ProfileSubjectFieldsProps>) {
  const { t } = useTranslation();

  return (
    <fieldset className="mb-6 rounded-xl border p-4" disabled={disabled}>
      <legend className="px-1 text-sm font-semibold text-foreground">
        {t('profile.subject_legend', 'Who is this profile for?')}
      </legend>
      <div role="radiogroup" className="mt-2 flex flex-col gap-2 sm:flex-row sm:gap-6">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="profile-subject"
            checked={value.kind === 'self'}
            onChange={() => onChange(SELF_SUBJECT)}
          />
          {t('profile.subject_self', 'Me')}
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="profile-subject"
            checked={value.kind === 'child'}
            onChange={() => onChange(childSubject())}
          />
          {t('profile.subject_child', 'My child (18 or under)')}
        </label>
      </div>

      {value.kind === 'child' && (
        <div className="mt-4 flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            {t(
              'profile.subject_child_help',
              "You create and manage your child's profile from your account. We will send a code to your own phone or email to confirm.",
            )}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="child-birth-year">{t('profile.subject_child_birth_year', "Child's year of birth")}</Label>
            <BirthYearSelect
              ariaLabel={null}
              idPrefix="child-birth"
              initialYear={value.birthYear}
              maxAge={MINOR_MAX_AGE}
              onChange={(age) =>
                onChange({
                  ...value,
                  birthYear: age === undefined ? undefined : birthYearFromAge(age),
                })
              }
              error={showErrors && missingBirthYear(value) ? t('profile.subject_child_birth_year_required', "Pick your child's year of birth.") : null}
            />
          </div>
        </div>
      )}
    </fieldset>
  );
}
