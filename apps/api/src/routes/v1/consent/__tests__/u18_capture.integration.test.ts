import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { db } from '@api/db/postgres/drizzle_config';
import { getAccountAge } from '@/services/account_age';
import { buildU18TestApp, seedU18TestUser } from './u18_test_helpers';

// The age step and status after #1095: a minor's age is stored and their
// session ends; the guardian sign-up and capture routes are gone.
let ctx: Awaited<ReturnType<typeof buildU18TestApp>>;
let adult: Awaited<ReturnType<typeof seedU18TestUser>>;

beforeAll(async () => {
  ctx = await buildU18TestApp();
  adult = await seedU18TestUser();
});
afterAll(async () => {
  await adult.close();
  await ctx.close();
});

const status = async (rawKey: string) =>
  ctx.app.inject({
    method: 'GET', url: `/api/v1/consent/u18/status?network=${ctx.network}`,
    headers: { 'x-api-key': rawKey },
  });

describe('U18 age step (integration)', () => {
  it('stores a minor age and reports isMinor:true', async () => {
    const res = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/dob',
      headers: { 'x-api-key': ctx.rawKey },
      payload: { network: ctx.network, age: 14 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ isMinor: true });
    expect(await getAccountAge(ctx.userId, db)).toBe(14);
  });

  it('status carries only the age facts', async () => {
    const res = await status(ctx.rawKey);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ hasBirthData: true, isMinor: true });
  });

  it('stores an adult age and reports isMinor:false', async () => {
    const res = await ctx.app.inject({
      method: 'POST', url: '/api/v1/consent/u18/dob',
      headers: { 'x-api-key': adult.rawKey },
      payload: { network: ctx.network, age: 40 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ isMinor: false });
    expect((await status(adult.rawKey)).json()).toEqual({ hasBirthData: true, isMinor: false });
  });

  it.each([
    ['POST', '/api/v1/consent/u18/guardian'],
    ['POST', '/api/v1/consent/u18/guardian/verify'],
    ['POST', '/api/v1/consent/u18/signup/guardian'],
    ['POST', '/api/v1/consent/u18/signup/guardian/verify'],
  ] as const)('%s %s is gone (404)', async (method, url) => {
    const res = await ctx.app.inject({ method, url, headers: { 'x-api-key': adult.rawKey }, payload: {} });
    expect(res.statusCode).toBe(404);
  });
});
