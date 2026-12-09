import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { FeatureConfigSchema, type FeatureConfig } from '@dpg/schemas';

export type LoadFeatureConfigOptions = {
  source: 'local' | 'remote';
  networkLocalFile: string;
};

/**
 * Loads the per-domain feature settings (`config.json`) that sit beside `network.json`.
 *
 * Returns `null` when there is no file (every feature off) or in remote mode.
 * Throws on a file that exists but is not valid JSON or does not match the schema.
 */
export async function loadFeatureConfig(opts: LoadFeatureConfigOptions): Promise<FeatureConfig | null> {
  if (opts.source !== 'local') return null;
  const path = join(dirname(resolve(process.cwd(), opts.networkLocalFile)), 'config.json');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
  return FeatureConfigSchema.parse(JSON.parse(text));
}
