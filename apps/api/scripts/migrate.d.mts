export declare const HOLD_BEFORE_TAG: string;

export declare function runMigrations(opts: {
  url: string;
  piiKey?: string;
  log?: (message: string) => void;
  stopBefore?: string;
}): Promise<void>;
