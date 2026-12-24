/**
 * One sign-in can be several people (#1111): the account holder and each
 * child signed in as themselves share the account id, so anything a browser
 * keeps per person is keyed by the child's identity id instead. The account
 * holder keeps the keys from before, so nothing stored earlier is lost.
 *
 * Module state, set by `AuthProvider` whenever the signed-in person changes,
 * because the storage helpers are called outside React.
 */
let identityId: string | null = null;

export function setStorageIdentity(next: string | null): void {
  identityId = next;
}

export function personKey(base: string): string {
  return identityId ? `${base}@${identityId}` : base;
}
