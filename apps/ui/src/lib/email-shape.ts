/**
 * `local@rest` with an inner dot in `rest`. Scanned with string operations
 * because the equivalent regex backtracks super-linearly.
 */
export function hasEmailShape(value: string): boolean {
  if (/\s/.test(value)) return false;
  const at = value.indexOf('@');
  if (at < 1 || value.includes('@', at + 1)) return false;
  const rest = value.slice(at + 1);
  const dot = rest.indexOf('.', 1);
  return dot !== -1 && dot < rest.length - 1;
}
