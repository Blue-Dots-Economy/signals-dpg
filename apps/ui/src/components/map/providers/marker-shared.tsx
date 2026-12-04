import type { LucideIcon } from 'lucide-react';
import { getRuntimeEnv } from '@/lib/runtime-env';
import { getIconForDomain } from '../domain-icons';
import type { DomainCount } from '../cluster-breakdown';

// Popup zIndex. Runtime-env so it can be raised per deploy (config.js) without
// a rebuild; default 1,000,000, which a cluster only reaches near a million
// pins. Read at render, not module load, so a late config.js still applies.
const DEFAULT_POPUP_Z_INDEX = 1_000_000;
export function resolvePopupZIndex(): number {
  const n = Number(getRuntimeEnv('VITE_MAP_POPUP_Z_INDEX'));
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_POPUP_Z_INDEX;
}

/** Zoom cap for a cluster click. */
export const CLUSTER_CLICK_MAX_ZOOM = 20;
// Cluster-click zoom animation duration (ms), tunable per deploy via runtime
// config; default 2000, 0 = instant.
function resolveClusterZoomAnimMs(): number {
  const raw = getRuntimeEnv('VITE_MAP_CLUSTER_ZOOM_ANIM_MS');
  if (raw == null || String(raw).trim() === '') return 2000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 2000;
}
export const CLUSTER_ZOOM_ANIM_MS = resolveClusterZoomAnimMs();

/**
 * Resolves a CSS custom property to an rgb/hex string for the generated
 * cluster HTML. The theme stores `--primary` as `oklch(...)`; a canvas
 * `fillStyle` round-trip normalizes it.
 */
export function resolveThemeColor(varName: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const probe = document.createElement('span');
  probe.style.color = `var(${varName})`;
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  document.body.removeChild(probe);
  if (!computed) return fallback;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return computed;
  ctx.fillStyle = fallback;
  ctx.fillStyle = computed; // canvas normalizes oklch → rgb if supported
  return ctx.fillStyle;
}

function bubbleSize(count: number): number {
  if (count < 10) return 38;
  if (count < 100) return 44;
  return 50;
}

/**
 * The cluster bubble: the total in a `--primary` circle and, for several
 * domains, a row of per-domain chips. `offsetY` shifts it for providers that
 * anchor marker content bottom-centre.
 */
export function ClusterBubble({
  count,
  breakdown,
  primary,
  offsetY,
}: Readonly<{
  count: number;
  breakdown: DomainCount[];
  primary: string;
  offsetY?: string;
}>) {
  const size = bubbleSize(count);
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        ...(offsetY ? { transform: `translateY(${offsetY})` } : {}),
      }}
    >
      <div
        className="dpg-cluster-count"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: `${size}px`,
          height: `${size}px`,
          background: primary,
          color: '#ffffff',
          border: '2px solid #ffffff',
          borderRadius: 9999,
          boxShadow: '0 1px 4px rgba(0,0,0,0.35)',
          font: '600 14px ui-sans-serif,system-ui,sans-serif',
        }}
      >
        {count}
      </div>
      {breakdown.length > 1 && (
        <div style={{ display: 'flex', gap: 4, marginTop: -8 }}>
          {breakdown.map((b) => {
            const Icon = getIconForDomain(b.domain);
            return (
              <span
                key={b.domain}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: 9999,
                  padding: '2px 7px 2px 5px',
                  font: '600 11px ui-sans-serif,system-ui,sans-serif',
                  color: '#1e293b',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.18)',
                  lineHeight: 1,
                }}
              >
                <Icon size={11} color={primary} strokeWidth={2.4} />
                <span>{b.count}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** An item pin: the marker image in a white circle, else the icon in a `--primary` circle. */
export function PinContent({ icon: Icon, image }: Readonly<{ icon: LucideIcon; image: string | null }>) {
  return image ? (
    <div
      className="flex items-center justify-center overflow-hidden rounded-full border-2 border-white bg-white shadow-md"
      style={{ width: 30, height: 30 }}
    >
      <img src={image} alt="" className="h-full w-full object-cover" />
    </div>
  ) : (
    <div
      className="flex items-center justify-center rounded-full border-2 border-white bg-primary text-primary-foreground shadow-md"
      style={{ width: 30, height: 30 }}
    >
      <Icon size={16} strokeWidth={2.5} />
    </div>
  );
}
