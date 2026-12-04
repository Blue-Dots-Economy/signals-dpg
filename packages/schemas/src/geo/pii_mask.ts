/**
 * Whether a value looks masked by the API's read-time PII masking ("M***",
 * "+91-XX-XXXX-X123"). Geocoding such a value wastes quota and returns
 * nonsense, so callers skip it.
 */
export function looksLikePIIMask(value: string): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (/\*{3,}/.test(trimmed)) return true;
  if (/X{3,}/.test(trimmed)) return true;
  const maskChars = trimmed.match(/[*X]/g)?.length ?? 0;
  return maskChars / trimmed.length >= 0.4;
}
