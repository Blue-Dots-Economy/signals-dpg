/**
 * The full consent notice for an action with another Blue Dots exchange,
 * read in the action dialog before its tick box unlocks, as the Terms and
 * Privacy gate does (`consent/consent-gate.tsx`). The dialog's own button
 * performs the action; this only gives the consent.
 */
import { useMemo, useRef } from 'react';
import { ArrowDown, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Markdown } from '@/components/consent/markdown';
import { ConsentProgressTracker } from '@/components/consent/consent-progress-tracker';
import { useReadProgress } from '@/components/consent/read-progress';

const SECTION_ID = 'exchange-notice';

interface ExchangeConsentNoticeProps {
  title: string;
  /** Markdown, placeholders already filled. */
  content: string;
  /** The tick-box label. */
  statement: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  id?: string;
  /** Shown in red under the box, e.g. after a submit without the tick. */
  error?: string;
}

export function ExchangeConsentNotice({
  title,
  content,
  statement,
  checked,
  onCheckedChange,
  id = 'consent-acknowledge',
  error,
}: Readonly<ExchangeConsentNoticeProps>) {
  const { t } = useTranslation();
  const readerRef = useRef<HTMLElement>(null);
  const docIds = useMemo(() => [SECTION_ID], []);
  const progress = useReadProgress(readerRef, docIds);
  const trackerDocs = useMemo(() => [{ id: SECTION_ID, cap: t('consent.cap_exchange_notice', 'Notice') }], [t]);
  // aria-disabled, not disabled: the box stays focusable so a screen-reader
  // user can find out why it cannot be ticked yet.
  const canTick = progress.allRead;
  const hintId = `${id}-hint`;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-ring ring-[3px] ring-ring/50 bg-muted/30 p-4">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <ConsentProgressTracker docs={trackerDocs} progress={progress} />
      <section
        ref={readerRef}
        data-testid="exchange-consent-reader"
        aria-label={t('consent.exchange_notice_label', 'Notice on sharing with another exchange')}
        tabIndex={0}
        className="relative max-h-72 overflow-y-auto rounded-md border border-border bg-background p-4"
      >
        <section data-consent-section={SECTION_ID}>
          <Markdown>{content}</Markdown>
        </section>
      </section>
      <p
        id={hintId}
        aria-live="polite"
        className={`flex items-center gap-1.5 text-xs ${canTick ? 'font-semibold text-success' : 'text-muted-foreground'}`}
      >
        {canTick ? (
          <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
        ) : (
          <ArrowDown className="h-3 w-3 shrink-0" aria-hidden="true" />
        )}
        {canTick ? t('consent.hint_done') : t('consent.hint_scroll')}
      </p>
      <div className="flex items-start gap-2">
        <Checkbox
          id={id}
          checked={checked}
          aria-disabled={!canTick}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : hintId}
          className="size-5 border-ring ring-2 ring-ring/50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          onCheckedChange={(value) => {
            // aria-disabled alone leaves the control operable.
            if (!canTick) return;
            onCheckedChange(value === true);
          }}
        />
        <Label htmlFor={id} className="text-sm font-medium cursor-pointer leading-snug">
          {statement}
        </Label>
      </div>
      {error && (
        <p id={`${id}-error`} className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
