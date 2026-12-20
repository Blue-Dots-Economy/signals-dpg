import type { ClientBase } from 'pg';

export declare class AccountCopyRefused extends Error {}

export declare function copyAccounts(
  client: ClientBase,
  opts: { piiKey?: string; log?: (message: string) => void },
): Promise<{ moved: number; stripped: { column: string; rows: number }[] }>;
