import { z } from 'zod';
import { LocaleCode } from '../network_labels';

/** `GET /api/v1/networks/{network_id}/labels` (signals-dpg#809). */
export const NetworkLabelsParams = z.object({
  network_id: z
    .string()
    .regex(/^[a-z0-9_]+$/, 'expected a network id such as blue_dot')
    .meta({ description: 'The network id from network.json, e.g. `blue_dot`.' }),
});
export type NetworkLabelsParams = z.infer<typeof NetworkLabelsParams>;

export const NetworkLabelsResponse = z
  .object({
    network_id: z.string(),
    locale: LocaleCode.meta({ description: 'The language the labels are in; also sent as `Content-Language`.' }),
    // Built server-side from validated files; declared loosely because OpenAPI has no component for the recursion.
    labels: z.record(z.string(), z.unknown()).meta({
      description:
        'The network\'s labels in `locale`, shaped like network.json: `network`, `domains.<domain>`, ' +
        '`schemas.<domain>/<item_type>` (title, description, sections, properties.<field>.{title,description,placeholder,enum}) ' +
        'and `actions.<action>`. Untranslated entries carry the English text.',
    }),
  });
export type NetworkLabelsResponse = z.infer<typeof NetworkLabelsResponse>;
