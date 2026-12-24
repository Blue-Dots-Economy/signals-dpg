import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';

export interface AdultConfirmProps {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * The parent or guardian's declaration that they are an adult. Asked only
 * when their account has no known age (422 `GUARDIAN_ADULT_CONFIRMATION_REQUIRED`).
 */
export function AdultConfirm({ checked, disabled = false, onChange }: Readonly<AdultConfirmProps>) {
  const { t } = useTranslation();
  return (
    <div className="flex items-start gap-2 rounded-lg border border-border p-3">
      <Checkbox id="guardian-adult" checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor="guardian-adult" className="text-sm font-normal leading-snug">
        {t(
          'minor_signup.adult_confirm',
          'I am the parent or guardian, and I confirm I am an adult (over 18).',
        )}
      </Label>
    </div>
  );
}
