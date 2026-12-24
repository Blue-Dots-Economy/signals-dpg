import z from 'zod';
import { ContactResolutionSchema, ProfileVerificationBlock } from '../admin/participant_decrypt';
import { CreatedItemResponse, VerifiedFieldsSchema } from './item_schemas';
import { ConsentRecord } from './consent_record_schemas';

/** A comma-separated query value as a trimmed list without empty entries. */
const commaList = (value: string): string[] =>
  value
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');

const commaEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z.string().transform(commaList).pipe(z.array(z.enum(values)));

export const ITEM_READ_MAX_IDS = 100;
export const ITEM_LIST_MAX_LIMIT = 100;

export const ItemReveal = z.enum(['private_state', 'contact']);
export type ItemReveal = z.infer<typeof ItemReveal>;

/** Query shared by `GET /items/{item_id}` (I2) and `GET /items` (I3), signals-dpg#1060. */
const ItemReadQueryBase = z.object({
  fields: z
    .string()
    .transform(commaList)
    .optional()
    .describe('Comma list of the top-level fields to return. `item_id` is always returned.'),
  reveal: commaEnum(['private_state', 'contact'] as const)
    .optional()
    .describe(
      'Private parts to return: `private_state` (the private fields of `item_state`) and `contact` ' +
        '(the owner contact). An org caller needs `profiles.view_pii`. Every reveal is audited.',
    ),
});

export const GetItemParams = z.object({ item_id: z.string().min(1) });
export type GetItemParams = z.infer<typeof GetItemParams>;

export const GetItemQuery = ItemReadQueryBase.extend({
  include: commaEnum(['verification', 'consent'] as const).optional(),
});
export type GetItemQuery = z.infer<typeof GetItemQuery>;

export const ListItemsQuery = ItemReadQueryBase.extend({
  include: commaEnum(['verification', 'consent', 'total'] as const).optional(),
  item_id: z
    .string()
    .transform(commaList)
    .pipe(z.array(z.string().min(1)).max(ITEM_READ_MAX_IDS))
    .optional()
    .describe(`Comma list of item ids, at most ${ITEM_READ_MAX_IDS}. An id the caller cannot see is absent.`),
  account_id: z.string().min(1).optional().describe('Items owned by this account (org callers).'),
  item_network: z.string().min(1).optional(),
  item_domain: z.string().min(1).optional(),
  item_type: z.string().min(1).optional(),
  lifecycle_status: commaEnum(['draft', 'live', 'paused', 'retired'] as const)
    .optional()
    .describe('Comma list. Omitted: every status but `retired`.'),
  limit: z.coerce.number().int().min(1).max(ITEM_LIST_MAX_LIMIT).default(20),
  cursor: z.string().min(1).optional(),
  sort: z.enum(['created_at', '-created_at']).default('-created_at'),
});
export type ListItemsQuery = z.infer<typeof ListItemsQuery>;

const FieldStateSchema = z.enum(['verified', 'check_again', 'not_checked', 'not_added']);

/** The verification block of an item read; the field detail comes only with `reveal=private_state`. */
export const ItemVerificationBlock = ProfileVerificationBlock.extend({
  fields: z
    .record(z.string(), z.object({ state: FieldStateSchema, required: z.boolean() }))
    .describe('Each shown verification detail: its state and whether it is required.'),
  current: z
    .record(z.string(), z.object({ hash: z.string(), required: z.boolean() }))
    .describe('Keyed hash of every filled, shown verification detail, for a save that ticks it.'),
  needs_review: z.boolean().describe('The coordinator has a detail to check: filled but not ticked, ticked and then edited, or filled and nothing checked yet.'),
  pending_recheck: z.array(z.string()).describe('Details ticked and then edited by the participant, waiting for the coordinator.'),
});
export type ItemVerificationBlock = z.infer<typeof ItemVerificationBlock>;

/**
 * One item as the read routes answer it. Private fields are masked in
 * `item_state` unless `reveal=private_state`; `reveal_failed` marks a row whose
 * private part could not be decrypted (it is returned masked). Every field
 * but `item_id` is optional because `fields=` may leave it out.
 */
export const ItemReadResponse = CreatedItemResponse.partial()
  .extend({
    item_id: z.string(),
    verified_fields: VerifiedFieldsSchema,
    contact: z
      .object({
        name: ContactResolutionSchema,
        email: ContactResolutionSchema,
        phone: ContactResolutionSchema,
      })
      .partial()
      .optional(),
    verification: ItemVerificationBlock.partial()
      .required({ status: true, verified_by: true, verified_at: true })
      .optional()
      .describe('Status only, unless `reveal=private_state`: the field detail is derived from private values.'),
    consent: z
      .object({
        profile_creation: z.boolean().describe('The latest profile consent record is a given one, at any version.'),
        record: ConsentRecord.nullable().optional().describe('The latest profile consent record; null when none.'),
      })
      .optional(),
    reveal_failed: z.literal(true).optional(),
  });
export type ItemReadResponse = z.infer<typeof ItemReadResponse>;

export const ItemListResponse = z.object({
  data: z.array(ItemReadResponse),
  next_cursor: z.string().optional(),
  total: z.number().int().optional(),
});
export type ItemListResponse = z.infer<typeof ItemListResponse>;
