import { z } from 'zod';
import { ConsentRecord } from './consent_record_schemas';

/**
 * The accounts resource (`/api/v1/accounts`): find-or-create by contact,
 * look-up by contact in a POST body, read and update one account. Responses
 * carry ids and status only, never contact details or profile fields.
 */

/** Account-level consent a caller records with a new or existing account. */
export const AccountConsent = z.object({
  type: z.enum(['platform_terms', 'privacy']),
  // The document version the person was shown; it must be the current one.
  version: z.number().int().min(1),
});
export type AccountConsent = z.infer<typeof AccountConsent>;

// The phone is checked in the handler (`+<country code><number>`, one of the
// deployment's countries), so a bad number is a 422 rather than a schema 400.
const Phone = z.string().min(1);

export const CreateAccountBody = z.object({
  phone_number: Phone.optional().describe('Required when no account exists for the contact yet.'),
  email: z.email().optional(),
  name: z.string().min(1),
  age: z.number().int().min(0).max(120).optional(),
  channel: z.enum(['bulk', 'link', 'voice', 'self']),
  source_id: z.string().min(1).optional(),
  network: z.string().min(1),
  domain: z.string().min(1),
  consents: z.array(AccountConsent).max(2).optional(),
});
export type CreateAccountBody = z.infer<typeof CreateAccountBody>;

/** A profile the account owns that the caller may see: ids and status only. */
export const HeldItem = z.object({
  item_id: z.uuid(),
  item_network: z.string(),
  item_domain: z.string(),
  item_type: z.string(),
  lifecycle_status: z.string(),
  verification_status: z.string(),
});
export type HeldItem = z.infer<typeof HeldItem>;

export const AccountSummary = z.object({
  account_id: z.uuid(),
  terms_accepted: z.boolean().describe('Terms and privacy accepted at account level, at any version.'),
  contact_verified: z.boolean().describe('The phone or the email has been verified by a sign-in.'),
  held_items: z
    .array(HeldItem)
    .describe("An org caller sees only the profiles in its custody; the owner sees all of theirs. Newest first."),
});
export type AccountSummary = z.infer<typeof AccountSummary>;

/**
 * `GET /accounts/{account_id}`: the summary, without the account flags when the
 * caller is a child's own session (those flags are the guardian's).
 */
export const AccountRead = AccountSummary.extend({
  terms_accepted: AccountSummary.shape.terms_accepted
    .optional()
    .describe("Terms and privacy accepted at account level, at any version. Absent in a child's own session."),
  contact_verified: AccountSummary.shape.contact_verified
    .optional()
    .describe("The phone or the email has been verified by a sign-in. Absent in a child's own session."),
  age_known: z.boolean().optional().describe("An age is recorded for the account. Absent in a child's own session."),
  is_minor: z.boolean().optional().describe("The recorded age is under 18. Absent in a child's own session."),
  consent: z
    .array(ConsentRecord)
    .optional()
    .describe("With `include=consent`: the latest account-level consent record per key. Absent in a child's own session."),
});
export type AccountRead = z.infer<typeof AccountRead>;

/** `GET /users/{user_id}`: `AccountRead` with the declared domains. */
export const UserRead = AccountRead.extend({
  domains: z
    .array(z.string())
    .optional()
    .describe("The domains the account has declared; the profile form offers these. Absent in a child's own session."),
});
export type UserRead = z.infer<typeof UserRead>;

export const CreateAccountResponse = AccountSummary.extend({
  created: z.boolean().describe('true when this call created the account (201), false when it found it (200).'),
});
export type CreateAccountResponse = z.infer<typeof CreateAccountResponse>;

export const SearchAccountsBody = z.object({
  phone_number: Phone.optional(),
  email: z.email().optional(),
  network: z.string().min(1).optional().describe('Only held profiles in this network.'),
  domain: z.string().min(1).optional().describe('Only held profiles in this domain.'),
});
export type SearchAccountsBody = z.infer<typeof SearchAccountsBody>;

export const SearchAccountsResponse = z.object({
  data: z.array(AccountSummary).max(1).describe('The account for the contact, or none.'),
});
export type SearchAccountsResponse = z.infer<typeof SearchAccountsResponse>;

export const AccountParams = z.object({ account_id: z.string().min(1) });
export type AccountParams = z.infer<typeof AccountParams>;

export const GetAccountQuery = z.object({
  include: z.enum(['consent']).optional().describe('`consent` adds the latest account-level consent records.'),
});
export type GetAccountQuery = z.infer<typeof GetAccountQuery>;

export const UserParams = z.object({ user_id: z.string().min(1) });
export type UserParams = z.infer<typeof UserParams>;

export const PatchAccountBody = z
  .object({
    age: z.number().int().min(0).max(120).optional(),
    domains: z
      .array(z.string().min(1))
      .min(1)
      .max(1)
      .optional()
      .describe(
        'Declares this domain for the account. A domain already declared is kept once, and none is removed. One per request; the owner only.',
      ),
  })
  .strict()
  .refine((body) => body.age !== undefined || body.domains !== undefined, { message: 'send age or domains' });
export type PatchAccountBody = z.infer<typeof PatchAccountBody>;
