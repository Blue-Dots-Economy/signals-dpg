import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

type ItemRow = { ownerId: string; custodianOrgId: string | null; custodianCoordinatorId: string | null; birthYear: number | null; status: string };
type ContactRow = { phone: string | null; email: string | null; hasAccount: boolean };

const state = vi.hoisted(() => ({
  item: undefined as ItemRow | undefined,
  contacts: new Map<string, ContactRow>(),
}));

const insertLocalUser = vi.fn();
const createIdentity = vi.fn();
const deleteAccount = vi.fn(async (_id: string) => undefined);
const recordConsent = vi.fn();

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.item ? [state.item] : []) }) }) }) },
}));
vi.mock('@/services/auth/user_writer', () => ({ insertLocalUser }));
vi.mock('@/services/auth/participant_identity', () => ({ createParticipantKeycloakIdentity: createIdentity }));
vi.mock('@/services/participant_consent', () => ({ recordParticipantConsent: recordConsent }));
vi.mock('@/services/accounts/account_store', () => ({
  deleteAccount,
  readContactForAccount: async (contactId: string) => state.contacts.get(contactId) ?? null,
}));

const { createNamedContactAccounts, NAMED_CONTACT_CHANNEL } = await import('../named_contact_accounts');

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as FastifyBaseLogger;
const OWNER = '11111111-1111-4111-8111-111111111111';
const COORDINATOR = '22222222-2222-4222-8222-222222222222';
const notice = {
  itemId: 'itm-1',
  network: 'blue_dot',
  domain: 'provider',
  contacts: [{ role: 'hiring_manager', email: 'hm@example.com', contactId: 'c-1', linkId: 'link-1' }],
};

beforeEach(() => {
  vi.clearAllMocks();
  state.item = { ownerId: OWNER, custodianOrgId: 'org-1', custodianCoordinatorId: COORDINATOR, birthYear: null, status: 'live' };
  state.contacts = new Map([['c-1', { phone: '+919876543210', email: 'hm@example.com', hasAccount: false }]]);
  insertLocalUser.mockImplementation(async (input: { id: string }) => ({ ok: true, created: true, id: input.id }));
  createIdentity.mockResolvedValue({ ok: true, created: true });
});

describe('createNamedContactAccounts', () => {
  it('creates a participant account on the named contact, then its Keycloak identity, and records no consent', async () => {
    await createNamedContactAccounts(notice, log);

    expect(insertLocalUser).toHaveBeenCalledTimes(1);
    const [input] = insertLocalUser.mock.calls[0] ?? [];
    expect(input).toMatchObject({
      name: '',
      email: 'hm@example.com',
      phoneNumber: '+919876543210',
      emailVerified: false,
      phoneNumberVerified: false,
      actor: `account:${OWNER}`,
      extra: {
        onboardedVia: NAMED_CONTACT_CHANNEL,
        onboardedByOrgId: 'org-1',
        onboardedByCoordinatorId: COORDINATOR,
        onboardedByDefault: false,
        domains: ['provider'],
      },
    });
    expect(NAMED_CONTACT_CHANNEL).toBe('named_contact');
    expect(createIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ userId: input.id, email: 'hm@example.com', phoneNumber: '+919876543210' }),
    );
    expect(insertLocalUser.mock.invocationCallOrder[0]).toBeLessThan(createIdentity.mock.invocationCallOrder[0] ?? 0);
    expect(recordConsent).not.toHaveBeenCalled();
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it('puts the name the profile gives on the account and the Keycloak identity', async () => {
    await createNamedContactAccounts({ ...notice, contacts: [{ ...notice.contacts[0], name: 'Asha Rao' }] }, log);
    expect(insertLocalUser.mock.calls[0]?.[0]).toMatchObject({ name: 'Asha Rao' });
    expect(createIdentity).toHaveBeenCalledWith(expect.objectContaining({ name: 'Asha Rao' }));
  });

  it('leaves the owner org empty when the profile has no custodian', async () => {
    state.item = { ownerId: OWNER, custodianOrgId: null, custodianCoordinatorId: null, birthYear: null, status: 'live' };
    await createNamedContactAccounts(notice, log);
    expect(insertLocalUser.mock.calls[0]?.[0]).toMatchObject({ extra: { onboardedByOrgId: null, onboardedByCoordinatorId: null } });
  });

  it('creates nothing when the contact already has an account', async () => {
    state.contacts.set('c-1', { phone: '+919876543210', email: null, hasAccount: true });
    await createNamedContactAccounts(notice, log);
    expect(insertLocalUser).not.toHaveBeenCalled();
    expect(createIdentity).not.toHaveBeenCalled();
  });

  it('creates nothing for a minor profile, a retired one, or a missing one', async () => {
    state.item = { ownerId: OWNER, custodianOrgId: null, custodianCoordinatorId: null, birthYear: 2012, status: 'live' };
    await createNamedContactAccounts(notice, log);
    state.item = { ownerId: OWNER, custodianOrgId: null, custodianCoordinatorId: null, birthYear: null, status: 'retired' };
    await createNamedContactAccounts(notice, log);
    state.item = undefined;
    await createNamedContactAccounts(notice, log);
    expect(insertLocalUser).not.toHaveBeenCalled();
  });

  it('creates one account for a contact named in two roles', async () => {
    await createNamedContactAccounts(
      { ...notice, contacts: [...notice.contacts, { ...notice.contacts[0], role: 'contact_person', linkId: 'link-2' }] },
      log,
    );
    expect(insertLocalUser).toHaveBeenCalledTimes(1);
  });

  it('deletes the new local account when the Keycloak identity cannot be created, and does not throw', async () => {
    createIdentity.mockResolvedValue({ ok: false, code: 'IDENTITY_CONFLICT', message: 'taken' });
    await expect(createNamedContactAccounts(notice, log)).resolves.toBeUndefined();
    const id = insertLocalUser.mock.calls[0]?.[0].id;
    expect(deleteAccount).toHaveBeenCalledWith(id);
  });

  it('skips quietly when another writer created the account first', async () => {
    insertLocalUser.mockResolvedValue({ ok: false, code: 'IDENTITY_CONFLICT', message: 'taken' });
    await expect(createNamedContactAccounts(notice, log)).resolves.toBeUndefined();
    expect(createIdentity).not.toHaveBeenCalled();
  });

  it('never throws, so the profile write stays successful', async () => {
    insertLocalUser.mockRejectedValue(new Error('db down'));
    await expect(createNamedContactAccounts(notice, log)).resolves.toBeUndefined();
  });

  it('logs no contact values', async () => {
    createIdentity.mockResolvedValue({ ok: false, code: 'IDENTITY_CREATE_FAILED', message: 'down' });
    await createNamedContactAccounts(notice, log);
    const logged = JSON.stringify([vi.mocked(log.warn).mock.calls, vi.mocked(log.info).mock.calls]);
    expect(logged).not.toContain('hm@example.com');
    expect(logged).not.toContain('9876543210');
  });
});
