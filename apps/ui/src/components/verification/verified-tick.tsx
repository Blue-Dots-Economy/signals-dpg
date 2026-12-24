import { useTranslation } from 'react-i18next';
import { CircleCheck } from 'lucide-react';

/** The green tick beside a detail the person's coordinator has verified. */
export function VerifiedTick() {
  const { t } = useTranslation();
  const label = t('verification.status_verified');
  return (
    <span title={label} className="ml-1 inline-flex align-[-2px] text-green-600 dark:text-green-400">
      <CircleCheck className="size-3.5" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
