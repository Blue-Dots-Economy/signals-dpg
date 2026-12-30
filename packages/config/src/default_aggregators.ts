import z from '@dpg/schemas';

/** The aggregator organisation and coordinator that own people who arrive on their own. */
export interface DefaultAggregator {
  org_id: string;
  coordinator_id: string;
}

const Entry = z
  .string()
  .regex(/^[^/=\s]+\/[^/=\s]+=[^:]+:[^:]+$/, 'expected <network>/<domain>=<organisation id>:<coordinator id>')
  .transform((entry) => {
    const [binding = '', ids = ''] = entry.split('=');
    const [org_id = '', coordinator_id = ''] = ids.split(':');
    return { binding, org_id, coordinator_id };
  })
  .pipe(z.object({ binding: z.string(), org_id: z.uuid(), coordinator_id: z.uuid() }));

/**
 * Parses `DEFAULT_AGGREGATORS`: comma-separated
 * `<network>/<domain>=<organisation id>:<coordinator id>`, both aggregator-dpg
 * ids. Throws on a malformed entry or a binding named twice, so a typo stops
 * startup instead of leaving people with no owner.
 */
export function parseDefaultAggregators(input: string): ReadonlyMap<string, DefaultAggregator> {
  const parsed = new Map<string, DefaultAggregator>();
  for (const raw of input.split(',').map((e) => e.trim()).filter((e) => e !== '')) {
    const entry = Entry.safeParse(raw);
    if (!entry.success) {
      throw new Error(`DEFAULT_AGGREGATORS: bad entry "${raw}": ${entry.error.issues[0]?.message ?? 'invalid'}`);
    }
    const { binding, org_id, coordinator_id } = entry.data;
    if (parsed.has(binding)) throw new Error(`DEFAULT_AGGREGATORS: "${binding}" is named twice`);
    parsed.set(binding, { org_id, coordinator_id });
  }
  return parsed;
}
