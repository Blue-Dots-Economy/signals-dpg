import { redis } from '@api/db/secondary/redis';

/** The Redis key of the pending minor sign-up waiting on a login with this `sub`. */
export const minorLinkKey = (sub: string): string => `minorlink:${sub}`;

/** Whether a minor sign-up is waiting on a login with this `sub`. */
export async function hasPendingMinorLink(sub: string): Promise<boolean> {
  return (await redis.exists(minorLinkKey(sub))) > 0;
}
