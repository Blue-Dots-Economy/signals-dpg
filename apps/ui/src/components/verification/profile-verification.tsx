import { useTranslation } from 'react-i18next';
import { Clock, ShieldCheck } from 'lucide-react';
import type { EnabledVerificationSettings } from '@dpg/schemas/feature_config';
import type { VerificationFormContext } from '@/components/forms/custom-field-template';
import type { Item } from '@/lib/item-api';
import { cn } from '@/lib/utils';

export type OwnVerification = NonNullable<Item['verification']>;

const statusKey = (status: OwnVerification['status']) =>
  status === 'verified' ? 'verification.status_verified' : 'verification.status_pending';

/** The status pill under the profile form's title; nothing when verification does not apply. */
export function ProfileVerificationPill({ verification }: Readonly<{ verification: OwnVerification | undefined }>) {
  const { t } = useTranslation();
  if (!verification || verification.status === 'not_applicable') return null;
  const verified = verification.status === 'verified';
  return (
    <span
      className={cn(
        'mt-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold',
        verified ? 'bg-white text-green-700' : 'bg-white/20 text-white ring-1 ring-white/30',
      )}
    >
      {verified ? <ShieldCheck className="size-3" aria-hidden="true" /> : <Clock className="size-3" aria-hidden="true" />}
      {t(statusKey(verification.status))}
    </span>
  );
}

/** The icon-only status beside a profile in the side menu, with its text for screen readers. */
export function ProfileVerificationIcon({ verification }: Readonly<{ verification: OwnVerification | undefined }>) {
  const { t } = useTranslation();
  if (!verification || verification.status === 'not_applicable') return null;
  const verified = verification.status === 'verified';
  const label = t(statusKey(verification.status));
  return (
    <span
      title={label}
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-full',
        verified
          ? 'bg-green-100 text-green-700 dark:bg-green-500/20 dark:text-green-300'
          : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
      )}
    >
      {verified ? <ShieldCheck className="size-2.5" aria-hidden="true" /> : <Clock className="size-2.5" aria-hidden="true" />}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** The note above the form while the participant's profile is pending verification. */
export function PendingVerificationNote({ verification }: Readonly<{ verification: OwnVerification | undefined }>) {
  const { t } = useTranslation();
  if (verification?.status !== 'pending') return null;
  return (
    <div role="note" className="mb-5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">
      <p className="text-sm font-semibold">{t('verification.pending_title')}</p>
      <p className="mt-0.5 text-xs">{t('verification.pending_desc')}</p>
    </div>
  );
}

/** What the form's fields need to label, tick and warn: the required fields and each verified field's saved value. */
export function buildVerificationFormContext(
  settings: EnabledVerificationSettings | null,
  verification: OwnVerification | undefined,
  itemState: Record<string, unknown> | undefined,
): VerificationFormContext | undefined {
  if (!settings) return undefined;
  return {
    requiredFields: settings.fields.required,
    verifiedValues: Object.fromEntries((verification?.verified_fields ?? []).map((field) => [field, itemState?.[field]])),
  };
}
