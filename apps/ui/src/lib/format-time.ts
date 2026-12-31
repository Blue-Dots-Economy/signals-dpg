import { getRuntimeEnv } from '@/lib/runtime-env';
import { normalizeCountry } from '@/lib/geo/provider';

// Dates and times in the app's language through Intl, which covers all six (date-fns has no Odia).
// The deployment's country picks the date order ("29 Dec" in India), digits stay 0-9.
function locale(language: string): string {
  const raw = getRuntimeEnv('VITE_GEO_COUNTRY');
  const country = normalizeCountry(typeof raw === 'string' ? raw : undefined);
  const tag = country ? `${language}-${country}` : language;
  return `${tag}-u-nu-latn`;
}

/** "5:36 PM" / "5:36 pm" / "17:36", as the language writes a clock time. */
export function formatClock(date: Date, language: string): string {
  return new Intl.DateTimeFormat(locale(language), { hour: 'numeric', minute: '2-digit' }).format(date);
}

/** Day, short month and clock time, e.g. "29 Dec, 5:36 PM". */
export function formatDayTime(date: Date, language: string): string {
  return new Intl.DateTimeFormat(locale(language), {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

const UNITS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

/** "3 days ago" in the given language; under a minute reads as "now". */
export function formatTimeAgo(date: Date, language: string, now: number = Date.now()): string {
  const seconds = Math.round((date.getTime() - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale(language), { numeric: 'auto' });
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  }
  return rtf.format(0, 'second');
}
