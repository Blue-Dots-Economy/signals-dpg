import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PhoneInput, isAcceptedPhone, storedPhone } from '@/components/auth/phone-input';
import { BirthYearSelect } from '@/components/consent/u18/birth-year-select';
import { MINOR_MAX_AGE, birthYearFromAge } from '@/lib/guardian-consent';

/** Who a new profile is for: the signed-in person, or their child. */
export type ProfileSubject =
  | { kind: 'self' }
  | { kind: 'child'; birthYear: number | undefined; phone: string; email: string };

export const SELF_SUBJECT: ProfileSubject = { kind: 'self' };

export function childSubject(birthYear?: number): ProfileSubject {
  return { kind: 'child', birthYear, phone: '', email: '' };
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Field problems for the child's details, by field; empty when ready to send. */
export function subjectErrors(subject: ProfileSubject): { birthYear?: true; phone?: true; email?: true } {
  if (subject.kind === 'self') return {};
  return {
    ...(subject.birthYear === undefined ? { birthYear: true as const } : {}),
    ...(subject.phone && !isAcceptedPhone(subject.phone) ? { phone: true as const } : {}),
    ...(subject.email && !EMAIL_SHAPE.test(subject.email.trim()) ? { email: true as const } : {}),
  };
}

/** The create-body fields for a child's profile; empty for the person's own. */
export function subjectPayload(
  subject: ProfileSubject,
): { subject_birth_year?: number; subject_contact?: { phone?: string; email?: string } } {
  if (subject.kind === 'self' || subject.birthYear === undefined) return {};
  const phone = (subject.phone && storedPhone(subject.phone)) || undefined;
  const email = subject.email.trim() || undefined;
  return {
    subject_birth_year: subject.birthYear,
    ...(phone || email ? { subject_contact: { ...(phone ? { phone } : {}), ...(email ? { email } : {}) } } : {}),
  };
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
  const errors = showErrors ? subjectErrors(value) : {};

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
              error={errors.birthYear ? t('profile.subject_child_birth_year_required', "Pick your child's year of birth.") : null}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="child-phone">{t('profile.subject_child_phone', "Child's phone number (optional)")}</Label>
            <PhoneInput
              id="child-phone"
              value={value.phone}
              onChange={(phone) => onChange({ ...value, phone })}
              invalid={errors.phone === true}
              describedBy={errors.phone ? 'child-phone-error' : undefined}
            />
            {errors.phone && (
              <p id="child-phone-error" className="text-sm text-destructive">
                {t('profile.subject_child_phone_invalid', 'Enter a valid phone number, or leave it empty.')}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="child-email">{t('profile.subject_child_email', "Child's email (optional)")}</Label>
            <Input
              id="child-email"
              type="email"
              value={value.email}
              onChange={(e) => onChange({ ...value, email: e.target.value })}
              aria-invalid={errors.email === true}
              aria-describedby={errors.email ? 'child-email-error' : undefined}
            />
            {errors.email && (
              <p id="child-email-error" className="text-sm text-destructive">
                {t('profile.subject_child_email_invalid', 'Enter a valid email, or leave it empty.')}
              </p>
            )}
          </div>
        </div>
      )}
    </fieldset>
  );
}
