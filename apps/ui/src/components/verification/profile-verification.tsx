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

interface VerificationBannerProps {
  verification: OwnVerification | undefined;
  requiredFields: readonly string[];
  labelOf: (field: string) => string;
  onGoToField: (field: string) => void;
}

/** The one status banner above the participant's form; nothing once verified with nothing sent back. */
export function VerificationBanner({ verification, requiredFields, labelOf, onGoToField }: Readonly<VerificationBannerProps>) {
  const { t } = useTranslation();
  if (!verification || verification.status === 'not_applicable') return null;
  const pending = verification.status === 'pending';
  const missing = pending ? verification.missing_required : [];
  const recheck = verification.pending_recheck;
  if (!pending && recheck.length === 0) return null;

  let heading = t('verification.waiting_title');
  let body = t('verification.waiting_desc_ticks');
  if (missing.length > 0) {
    body = t('verification.waiting_desc_missing');
  } else if (recheck.length > 0) {
    heading = t('verification.sent_title');
    body = t('verification.sent_desc', { fields: recheck.map((field) => labelOf(field)).join(', '), count: recheck.length });
    if (recheck.some((field) => requiredFields.includes(field))) body = `${body} ${t('verification.sent_desc_required')}`;
  }

  return (
    <div role="note" className="mb-5 rounded-xl border border-primary/20 bg-primary/10 p-4">
      <p className="text-sm font-semibold text-foreground">{heading}</p>
      <p className="mt-1 text-sm text-muted-foreground">{body}</p>
      {missing.length > 0 && (
        <ul className="mt-3 flex flex-col gap-2">
          {missing.map((field) => (
            <li key={field}>
              <button
                type="button"
                onClick={() => onGoToField(field)}
                className="group flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2.5 text-left"
              >
                <span className="min-w-0 text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{labelOf(field)}</span>
                <span className="shrink-0 whitespace-nowrap text-sm font-semibold text-primary underline-offset-4 group-hover:underline group-focus-visible:underline">
                  {t('verification.go_to_field')} <span aria-hidden="true">→</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Scrolls a form field into view and puts the cursor in it. */
export function focusFormField(field: string) {
  const id = `root_${field}`;
  const prefix = id.replaceAll(/["\\]/g, (char) => '\\' + char);
  const target = document.getElementById(id) ?? document.querySelector<HTMLElement>(`[id^="${prefix}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const focusable = target.matches(FOCUSABLE) ? target : target.querySelector<HTMLElement>(FOCUSABLE);
  if (focusable) {
    focusable.focus({ preventScroll: true });
    return;
  }
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

const FOCUSABLE = 'input:not([type="hidden"]), select, textarea, button, [tabindex]:not([tabindex="-1"])';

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
    pendingRecheck: verification?.pending_recheck ?? [],
    profilePending: verification?.status === 'pending',
  };
}
