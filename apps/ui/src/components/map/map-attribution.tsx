/**
 * The attribution under the suggestion list, which Google's and Mappls' terms
 * require. Each provider supplies its own content from its folder; text stays
 * in English because it stands in for the provider's logo.
 */
export function AttributionLine({
  children,
  align = 'right',
}: Readonly<{ children: React.ReactNode; align?: 'right' | 'center' }>) {
  const alignClass = align === 'center' ? 'text-center' : 'text-right';
  return (
    <div data-testid="map-attribution" className={`px-3 py-1 ${alignClass} text-[11px] text-muted-foreground`}>
      {children}
    </div>
  );
}

/** No attribution, for a deployment whose provider is not configured. */
export function NoAttribution() {
  return null;
}
