import * as React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ageFromBirthYear } from '@/lib/guardian-consent';
import { InlineFieldError, fieldErrorAria } from '@/components/forms/inline-field-error';

export interface BirthYearSelectProps {
  /** Emits `currentYear - birthYear`, or undefined until a year is picked. */
  onChange: (age: number | undefined) => void;
  disabled?: boolean;
  idPrefix?: string;
  /** Shown in red under the select, linked for screen readers. */
  error?: string | null;
  /** Year picked when the select first renders. */
  initialYear?: number;
  /** Lists only years for this age or younger (a child's birth year). */
  maxAge?: number;
  /**
   * The select's accessible name. Defaults to "Birth year". Pass `null` when a
   * visible `<Label htmlFor>` names it: an `aria-label` would override that.
   */
  ariaLabel?: string | null;
}

const NOW = new Date();
const CURRENT_YEAR = NOW.getFullYear();
// Current year back 120 years; the server re-validates the range.
const YEARS = Array.from({ length: 121 }, (_, i) => CURRENT_YEAR - i);

/**
 * Birth-year capture for U18 gating. Month and day are never collected, so a
 * boundary-year person (age 18) counts as a minor, which is fail-closed.
 *
 * The app Select rather than a native `<select>`, whose 121-option popup the
 * browser sizes to the full window height.
 */
export function BirthYearSelect({
  onChange,
  disabled,
  idPrefix = 'birth-year',
  error,
  initialYear,
  maxAge,
  ariaLabel,
}: Readonly<BirthYearSelectProps>) {
  const { t } = useTranslation();
  const [year, setYear] = React.useState<string>(initialYear === undefined ? '' : String(initialYear));
  const years = maxAge === undefined ? YEARS : YEARS.filter((y) => CURRENT_YEAR - y <= maxAge);

  return (
    <>
    <Select
      value={year}
      disabled={disabled}
      onValueChange={(value) => {
        setYear(value);
        onChange(value ? ageFromBirthYear(Number(value), NOW) : undefined);
      }}
    >
      <SelectTrigger
        id={`${idPrefix}-year`}
        aria-label={ariaLabel === null ? undefined : (ariaLabel ?? t('auth.dob_label_year', 'Birth year'))}
        {...fieldErrorAria(`${idPrefix}-year-error`, error)}
        className="h-11 w-full"
      >
        <SelectValue placeholder={t('auth.dob_year_placeholder', 'Year')} />
      </SelectTrigger>
      {/* `position="popper"` so `max-h-56` bounds the list; Radix's default
          item-aligned mode grows to fill the window. */}
      <SelectContent position="popper" className="max-h-56">
        {years.map((y) => (
          <SelectItem key={y} value={String(y)}>
            {y}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
    <InlineFieldError id={`${idPrefix}-year-error`} message={error} />
    </>
  );
}
