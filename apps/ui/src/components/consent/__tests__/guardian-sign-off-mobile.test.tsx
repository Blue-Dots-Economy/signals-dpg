/**
 * The u18 profile sign-off on a phone, end to end through the real API
 * client (signals-dpg#1061): a guardian confirms their child's profile, the
 * API asks for a code (428), the shared guardian code drawer collects it, and
 * the same request goes again with the code. Only the HTTP transport is
 * faked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';

vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock('@/lib/bff-session', () => ({
  getCsrfToken: () => 'csrf',
  fetchBffSession: vi.fn(async () => ({ authenticated: true })),
}));

interface Sent {
  url: string;
  otp: string | undefined;
  idempotencyKey: string | undefined;
  body: unknown;
}
const sent: Sent[] = [];
let answer: (config: InternalAxiosRequestConfig) => { status: number; data: unknown };

const adapter: AxiosAdapter = async (config) => {
  const headers = config.headers;
  sent.push({
    url: config.url ?? '',
    otp: headers.get('x-guardian-otp')?.toString(),
    idempotencyKey: headers.get('Idempotency-Key')?.toString(),
    body: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
  });
  const { status, data } = answer(config);
  const response = { status, statusText: '', headers: {}, config, data };
  if (status >= 400) {
    const { AxiosError } = await import('axios');
    throw new AxiosError(`HTTP ${status}`, String(status), config, null, response);
  }
  return response;
};

vi.mock('axios', async (orig) => {
  const actual = await orig<typeof import('axios')>();
  const create: typeof actual.default.create = (cfg) => actual.default.create({ ...cfg, adapter });
  return { ...actual, default: { ...actual.default, create, isAxiosError: actual.default.isAxiosError } };
});

const { GuardianCodeHost } = await import('@/components/auth/guardian-code-host');
const { useProfileConsentAccept } = await import('@/hooks/use-profile-consent-accept');
const { toast } = await import('sonner');

function SignOffButton({ onDone }: { onDone: () => void }) {
  const { accept } = useProfileConsentAccept();
  return (
    <button
      type="button"
      onClick={() => {
        void accept({
          network: 'blue_dot',
          brand: null,
          item: { item_id: '11111111-1111-4111-8111-111111111111', item_domain: 'seeker', item_type: 'profile_1.0' },
          version: 2,
          isMinor: true,
          onDone,
        });
      }}
    >
      confirm for my child
    </button>
  );
}

function renderFlow(onDone = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <GuardianCodeHost />
      <SignOffButton onDone={onDone} />
    </QueryClientProvider>,
  );
  return onDone;
}

async function typeCode(code: string) {
  const first = (await screen.findAllByRole('textbox'))[0]!;
  await userEvent.click(first);
  await userEvent.keyboard(code);
}

beforeEach(() => {
  sent.length = 0;
  vi.clearAllMocks();
  answer = (config) =>
    config.headers.get('x-guardian-otp')
      ? { status: 201, data: { records: [] } }
      : { status: 428, data: { error: 'GUARDIAN_OTP_REQUIRED', sent_to: '+91******3210' } };
});

describe('guardian sign-off on mobile (u18)', () => {
  it('asks for the code in the drawer and sends the same request again with it', async () => {
    const onDone = renderFlow();

    await userEvent.click(screen.getByRole('button', { name: 'confirm for my child' }));

    // The drawer opens with the guardian copy and where the code went.
    expect(await screen.findByText(/enter the code to confirm for your child/i)).toBeInTheDocument();
    expect(screen.getByText(/\+91\*\*\*\*\*\*3210/)).toBeInTheDocument();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: '/api/v1/guardian-sign-offs', otp: undefined });

    await typeCode('123456');

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(sent).toHaveLength(2);
    expect(sent[1]!.otp).toBe('123456');
    // Same body and the same Idempotency-Key: one sign-off, however often it is sent.
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    expect(sent[0]!.body).toEqual({
      item_id: '11111111-1111-4111-8111-111111111111',
      network: 'blue_dot',
      statements: [{ category: 'profile_creation', version: 2 }],
    });
    expect(toast.success).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(/enter the code to confirm for your child/i)).toBeNull());
  });

  it('a wrong code keeps the drawer open for another try', async () => {
    answer = (config) => {
      const otp = config.headers.get('x-guardian-otp');
      if (!otp) return { status: 428, data: { error: 'GUARDIAN_OTP_REQUIRED' } };
      return otp === '999999'
        ? { status: 201, data: { records: [] } }
        : { status: 403, data: { error: 'GUARDIAN_OTP_INVALID' } };
    };
    const onDone = renderFlow();

    await userEvent.click(screen.getByRole('button', { name: 'confirm for my child' }));
    await typeCode('000000');
    expect(await screen.findByText(/incorrect code/i)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();

    await typeCode('999999');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('closing the drawer leaves the profile as a draft, with no error', async () => {
    const onDone = renderFlow();

    await userEvent.click(screen.getByRole('button', { name: 'confirm for my child' }));
    await screen.findByText(/enter the code to confirm for your child/i);
    await act(async () => {
      await userEvent.keyboard('{Escape}');
    });

    await waitFor(() => expect(screen.queryByText(/enter the code to confirm for your child/i)).toBeNull());
    expect(onDone).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });

  it('a statement that changed on screen (409) is shown again, not an error', async () => {
    answer = (config) =>
      config.headers.get('x-guardian-otp')
        ? { status: 409, data: { error: 'CONSENT_VERSION_STALE', current_version: 3 } }
        : { status: 428, data: { error: 'GUARDIAN_OTP_REQUIRED' } };
    const onDone = renderFlow();

    await userEvent.click(screen.getByRole('button', { name: 'confirm for my child' }));
    await typeCode('123456');

    await waitFor(() => expect(toast.info).toHaveBeenCalled());
    expect(onDone).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
