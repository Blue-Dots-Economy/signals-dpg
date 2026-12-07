/**
 * The "Powered by" line under the suggestion list, which Google's and Mappls'
 * terms require. Each provider supplies its own text from its folder; kept in
 * English because it stands in for the provider's logo.
 */
export function AttributionLine({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <div data-testid="map-attribution" className="px-3 py-1 text-right text-[11px] text-muted-foreground">
      {children}
    </div>
  );
}

/** No attribution, for a deployment whose provider is not configured. */
export function NoAttribution() {
  return null;
}
