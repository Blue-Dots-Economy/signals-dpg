/**
 * The "Powered by" line the provider's terms require next to its search
 * results. Kept in English: these stand in for the providers' logos.
 */
function AttributionLine({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <div data-testid="map-attribution" className="px-3 py-1 text-right text-[11px] text-muted-foreground">
      {children}
    </div>
  );
}

/** Google Places attribution. */
export function GoogleAttribution() {
  return <AttributionLine>Powered by Google</AttributionLine>;
}

/** Mappls attribution (MapmyIndia API branding guidelines). */
export function MapplsAttribution() {
  return <AttributionLine>Powered by MapmyIndia</AttributionLine>;
}

/** OpenStreetMap licence notice for Photon results. */
export function OsmAttribution() {
  return (
    <AttributionLine>
      ©{' '}
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="underline">
        OpenStreetMap
      </a>{' '}
      contributors
    </AttributionLine>
  );
}

/** No attribution, for a deployment whose provider is not configured. */
export function NoAttribution() {
  return null;
}
