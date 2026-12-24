import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Caller } from '@/services/authz/caller';

// The child-session branch of POST /items: who the profile is about is taken
// from the session, never from the body. Profile creation itself is mocked.
const callerState = vi.hoisted(() => ({ caller: { kind: 'none' } as Caller | { kind: 'none' } }));

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/authz/caller', () => ({ resolveCaller: () => callerState.caller }));
vi.mock('@/services/accounts/account_store', () => ({
  findAccountById: vi.fn(),
  findChildIdentityOfAccount: vi.fn(),
}));
vi.mock('@/services/idempotency_route', () => ({
  withIdempotencyKey:
    (_route: string, handler: (req: unknown, reply: unknown, scope: null) => unknown) =>
    async (req: unknown, reply: unknown) => {
      await handler(req, reply, null);
    },
}));
vi.mock('@/utils/served_domain_guard', () => ({ isServedDomainBinding: () => true }));
vi.mock('@/services/consent/account_consent_gate', () => ({ withdrawnConsentRefusal: vi.fn(async () => null) }));
vi.mock('../_item_create', () => ({
  createProfile: vi.fn(),
  mapCreateItemError: vi.fn(),
  selfCreateNeedsConsent: vi.fn(async () => true),
  subjectFieldsError: vi.fn(async () => null),
  subjectValuesError: vi.fn(async () => null),
}));

const { post_items } = await import('../post_items');
const { findChildIdentityOfAccount } = await import('@/services/accounts/account_store');
const { createProfile, selfCreateNeedsConsent } = await import('../_item_create');
const { withdrawnConsentRefusal } = await import('@/services/consent/account_consent_gate');

const GUARDIAN = '018f0000-0000-7000-8000-000000000010';
const MINOR_YEAR = new Date().getUTCFullYear() - 12;
const child: Caller = { kind: 'owner', account_id: GUARDIAN, subject_identity_id: 'ident-1' };

const body = (over: Record<string, unknown> = {}) => ({
  item_network: 'blue_dot',
  item_domain: 'student',
  item_type: 'profile_1.0',
  item_state: { name: 'Ada' },
  subject_birth_year: MINOR_YEAR,
  ...over,
});

async function post(payload: Record<string, unknown>) {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(post_items, { prefix: '/items' });
  return app.inject({ method: 'POST', url: '/items', payload });
}

beforeEach(() => {
  vi.clearAllMocks();
  callerState.caller = child;
});

describe('POST /items in a child session', () => {
  it('refuses a subject_contact in the body', async () => {
    const res = await post(body({ subject_contact: { phone: '+919812345678' } }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'SUBJECT_SCOPE_MISMATCH' });
    expect(createProfile).not.toHaveBeenCalled();
  });

  it('requires a birth year', async () => {
    const res = await post(body({ subject_birth_year: undefined }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'SUBJECT_BIRTH_YEAR_REQUIRED' });
  });

  it('refuses when the child row is not on the account or has no sign-in contact', async () => {
    expect((await post(body())).json()).toMatchObject({ error: 'SUBJECT_SCOPE_MISMATCH' });
    vi.mocked(findChildIdentityOfAccount).mockResolvedValueOnce({
      id: 'ident-1',
      userId: GUARDIAN,
      role: 'child',
      subjectContactId: null,
    } as never);
    expect((await post(body())).json()).toMatchObject({ error: 'SUBJECT_SCOPE_MISMATCH' });
    expect(findChildIdentityOfAccount).toHaveBeenCalledWith('ident-1', GUARDIAN);
  });

  it('creates a draft for the guardian linked to the child, recording no consent', async () => {
    vi.mocked(findChildIdentityOfAccount).mockResolvedValueOnce({
      id: 'ident-1',
      userId: GUARDIAN,
      role: 'child',
      subjectContactId: 'contact-child',
    } as never);
    // The response body is not under test here, so creation stops at a known refusal.
    vi.mocked(createProfile).mockResolvedValueOnce({ ok: false, reason: 'partition_failed' } as never);
    const res = await post(body({ consent: { category: 'profile_creation', version: 1 } }));
    expect(res.json()).toMatchObject({ error: 'PARTITION_SETUP_FAILED' });
    expect(selfCreateNeedsConsent).not.toHaveBeenCalled();
    expect(withdrawnConsentRefusal).toHaveBeenCalledWith(GUARDIAN, 'blue_dot');
    expect(vi.mocked(createProfile).mock.calls[0]?.[1]).toMatchObject({
      ownerId: GUARDIAN,
      consentUserId: GUARDIAN,
      consent: { kind: 'none' },
      subjectIdentity: { identityId: 'ident-1', contactId: 'contact-child' },
    });
  });
});
