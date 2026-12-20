const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `value` can be an account id. Account-id columns are uuid, so anything else matches no row. */
export function isAccountId(value: string): boolean {
  return UUID_RE.test(value);
}
