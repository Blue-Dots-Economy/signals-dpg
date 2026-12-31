import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/runtime-env', () => ({ getRuntimeEnv: (key: string) => (key === 'VITE_GEO_COUNTRY' ? 'IN' : undefined) }));

const { formatClock, formatDayTime, formatTimeAgo } = await import('@/lib/format-time');
const d = new Date(2026, 11, 29, 17, 36);

describe('format-time', () => {
  it('writes the date in the language, in the deployment country order, with 0-9 digits', () => {
    expect(formatDayTime(d, 'en')).toMatch(/^29 Dec, 5:36/);
    expect(formatDayTime(d, 'kn')).toContain('ಡಿಸೆಂ');
    expect(formatDayTime(d, 'mr')).toMatch(/^29 /);
    expect(formatClock(d, 'en')).toMatch(/5:36/);
  });

  it('says how long ago in the language', () => {
    const now = d.getTime() + 3 * 24 * 3600 * 1000;
    expect(formatTimeAgo(d, 'en', now)).toBe('3 days ago');
    expect(formatTimeAgo(d, 'hi', now)).toBe('3 दिन पहले');
    expect(formatTimeAgo(new Date(now - 10_000), 'en', now)).toBe('now');
  });
});
