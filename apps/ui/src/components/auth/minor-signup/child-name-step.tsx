import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { InlineFieldError, fieldErrorAria } from '@/components/forms/inline-field-error';

export interface ChildNameStepProps {
  /** The name typed on the sign-up form, offered for confirmation. */
  initialName: string;
  disabled?: boolean;
  onSubmit: (name: string) => void;
}

/**
 * The young person's own name. It is how the parent or guardian, and the
 * "Who is using the app?" chooser, tell children on one account apart.
 */
export function ChildNameStep({ initialName, disabled = false, onSubmit }: Readonly<ChildNameStepProps>) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  const [attempted, setAttempted] = useState(false);
  const error = attempted && !name.trim() ? t('form.error_required', '{{label}} is required.', { label: t('minor_signup.name_label', 'Your name') }) : null;

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (name.trim()) onSubmit(name.trim());
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="minor-name">{t('minor_signup.name_label', 'Your name')}</Label>
        <Input
          id="minor-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="name"
          disabled={disabled}
          {...fieldErrorAria('minor-name-error', error)}
        />
        <InlineFieldError id="minor-name-error" message={error} />
        <p className="text-xs text-muted-foreground">
          {t('minor_signup.name_hint', 'Your parent or guardian will see this name on their account.')}
        </p>
      </div>
      <Button type="submit" className="w-full" disabled={disabled}>
        {t('minor_signup.continue', 'Continue')}
      </Button>
    </form>
  );
}
