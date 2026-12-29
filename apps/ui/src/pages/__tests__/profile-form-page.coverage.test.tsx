import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import type { RJSFSchema } from '@rjsf/utils';
import type { DotNetworkDomain, DotNetworkSchema } from '@/engine/types';
import type { CreateItemPayload, Item, UpdateItemPayload } from '@/lib/item-api';

// Coverage-focused companion to `profile-form-page.test.tsx` (PageShell/create/
// edit-of-draft consent) and `profile-form-page.landmarks.test.tsx` (a11y).
// This file exercises the paths those two don't reach:
//   • the loading / no-networks / unresolved-network guards
//   • edit-mode item-load outcomes (genuine miss → redirect, fetch error → toast)
//   • the multi-role picker (pick a role, step back to it, role narrowing)
//   • the form-validity gate (hint copy + consent tick reset)
//   • handleSubmit's failure branches (403 / 401 / 409 / generic, create + edit)
//   • the pre-create guardian OTP flow for a minor on a gated domain
//     (issue → verify → finalize, plus the 409/429/503/failure branches)

// ---- Fixtures -------------------------------------------------------------

const SCHEMA: RJSFSchema = {
  type: 'object',
  properties: {
    'Full Name': { type: 'string' },
    // Hidden unless Full Name is "show": a server error on it has nowhere to render.
    Licence: { type: 'string', 'x-show-if': { 'Full Name': ['show'] } } as RJSFSchema,
  },
  required: ['Full Name'],
};

const SEEKER: DotNetworkDomain = {
  id: 'seeker',
  description: 'Job seeker',
  item_schemas: { 'profile_1.0': SCHEMA },
};

const PROVIDER: DotNetworkDomain = {
  id: 'provider',
  description: 'Job provider',
  item_schemas: { 'provider_1.0': SCHEMA },
  profile_completion_prompt: {
    heading: 'Post your first job',
    body: 'Providers with a complete profile get more applicants.',
  },
};

// Same seeker domain, but minors must be guardian-verified here.
const GATED_SEEKER: DotNetworkDomain = { ...SEEKER, guardian_consent_required: true };

function buildNetwork(domains: DotNetworkDomain[]): DotNetworkSchema {
  return {
    id: 'blue_dot',
    display_name: 'Blue Dots',
    description: 'test network',
    schema_standard: '1.0',
    domains,
    actions: {},
  };
}

const CONSENT_CONFIG = {
  documents: {
    profile_creation: {
      current_version: 1,
      versions: [{ version: 1, statement: 'I consent to creating my profile.' }],
    },
  },
};

/** A non-axios rejection carrying a `response` — what the page's submit reads. */
function httpError(status: number, data: Record<string, unknown>): Error {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });
}

// ---- Mutable module state driven by each test ------------------------------

let currentNetwork: DotNetworkSchema = buildNetwork([SEEKER]);
let networksResult: { data: DotNetworkSchema[] | undefined; isError: boolean } = {
  data: [currentNetwork],
  isError: false,
};
let resolvedResult: { data: DotNetworkSchema | undefined; isError: boolean } = {
  data: currentNetwork,
  isError: false,
};
let editItemResult: {
  data: Item | null;
  isSuccess: boolean;
  isError: boolean;
  error: unknown;
} = { data: null, isSuccess: false, isError: false, error: null };
let consentConfigResult: { config: typeof CONSENT_CONFIG | null; isLoading: boolean } = {
  config: null,
  isLoading: false,
};
let paramsMock: { id?: string } = {};
let userDomainsResult: string[] = [];

/** Point both network hooks at `net` (they must agree, as in production). */
function useNetwork(net: DotNetworkSchema): void {
  currentNetwork = net;
  networksResult = { data: [net], isError: false };
  resolvedResult = { data: net, isError: false };
}

const getServedScope = vi.fn();
const getUserDomainsMock = vi.fn((): Promise<string[]> => Promise.resolve(userDomainsResult));
const navigateMock = vi.fn();
const signOutMock = vi.fn();

const createItemMock = vi.fn(
  (_payload: CreateItemPayload): Promise<{ item_id: string; item_type: string; lifecycle_status?: string }> =>
    Promise.resolve({ item_id: 'new-1', item_type: 'profile_1.0' }),
);
const updateItemMock = vi.fn(
  (_itemId: string, _payload: UpdateItemPayload, _ifMatch: string): Promise<unknown> => Promise.resolve({}),
);
const getU18StatusMock = vi.fn(
  (_accountId: string): Promise<{ ageKnown: boolean; isMinor: boolean }> =>
    Promise.resolve({ ageKnown: true, isMinor: false }),
);
type AcceptArgs = {
  network: string;
  brand: string | null;
  item: { item_id: string; item_domain: string; item_type: string };
  version: number;
  isMinor: boolean;
  onDone: () => void;
};
const acceptMock = vi.fn((_args: AcceptArgs): Promise<void> => Promise.resolve());

// ---- Mocks ----------------------------------------------------------------

// PageShell → passthrough providing the single <main> + the bar title, so the
// page's own content is assertable without the real sidebar/top-bar.
vi.mock('@/components/layout/page-shell', () => ({
  PageShell: (p: {
    variant?: string;
    title?: string;
    children: React.ReactNode;
    footerSlot?: React.ReactNode;
  }) => (
    <div data-testid="shell" data-variant={p.variant}>
      <main id="main-content">
        {p.title ? <h1>{p.title}</h1> : null}
        {p.children}
      </main>
      {p.footerSlot}
    </div>
  ),
}));

// SchemaForm → a real <form id> so the action-bar's `type=submit
// form=profile-form` button submits, plus explicit validity controls so the
// invalid branch of the action bar is reachable.
let submittedData: Record<string, unknown> = { 'Full Name': 'Asha' };
vi.mock('@/components/forms/schema-form', () => ({
  SchemaForm: (p: {
    id?: string;
    onSubmit: (data: Record<string, unknown>) => void;
    onValidityChange?: (v: boolean) => void;
    serverErrors?: Record<string, string>;
    prefill?: Record<string, string>;
  }) => {
    React.useEffect(() => {
      p.onValidityChange?.(true);
    }, []);
    return (
      <form
        id={p.id}
        data-testid="schema-form"
        data-prefill={p.prefill && JSON.stringify(p.prefill)}
        onSubmit={(e) => {
          e.preventDefault();
          p.onSubmit(submittedData);
        }}
      >
        <button type="button" data-testid="form-invalid" onClick={() => p.onValidityChange?.(false)}>
          report invalid
        </button>
        <button type="button" data-testid="form-valid" onClick={() => p.onValidityChange?.(true)}>
          report valid
        </button>
        <output data-testid="server-errors">{JSON.stringify(p.serverErrors ?? null)}</output>
      </form>
    );
  },
}));

vi.mock('@/hooks/use-network-config', () => ({
  useNetworkConfigs: () => networksResult,
  useResolvedNetwork: () => resolvedResult,
}));

vi.mock('@/hooks/use-consent-config', () => ({
  useConsentConfig: () => consentConfigResult,
}));

vi.mock('@/hooks/use-profile-consent-accept', () => ({
  useProfileConsentAccept: () => ({
    accept: (args: AcceptArgs) => acceptMock(args),
    isPending: false,
    guardianActive: false,
  }),
}));

vi.mock('@/hooks/use-edit-item', () => ({
  useEditItem: () => editItemResult,
}));

vi.mock('@/hooks/use-my-items', () => ({
  useMyItems: () => ({ data: [] as Item[], isLoading: false, isFetched: true }),
}));

vi.mock('@/lib/active-profile', () => ({
  getStoredActiveProfileId: () => null,
  setStoredActiveProfileId: vi.fn(),
  clearStoredActiveProfileId: vi.fn(),
}));

vi.mock('@/lib/item-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/item-api')>()),
  createItem: (payload: CreateItemPayload) => createItemMock(payload),
  updateItem: (itemId: string, payload: UpdateItemPayload, ifMatch: string) =>
    updateItemMock(itemId, payload, ifMatch),
}));

vi.mock('@/theme/theme-provider', async () => {
  const { resolveTheme } = await import('@/theme/network-themes');
  return {
    useNetworkTheme: () => ({
      themeId: 'blue_dot',
      theme: resolveTheme('blue_dot'),
      brand: 'standard',
    }),
  };
});

/** Set to a child's scope to render the page in that child's own session (#1111). */
let sessionScope: { kind: 'child'; identity_id: string; label: string } | null = null;
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    user: { id: 'acc-1', email: 'a@example.com', phoneNumber: null, name: 'Asha', sessionScope },
    signOut: () => signOutMock(),
  }),
}));

vi.mock('@/lib/served-binding', async (orig) => ({
  ...(await orig<typeof import('@/lib/served-binding')>()),
  getServedScope: () => getServedScope(),
}));

vi.mock('@/lib/user-api', () => ({
  getUserDomains: () => getUserDomainsMock(),
}));

vi.mock('@/lib/account-api', () => ({
  getAccountAge: (accountId: string) => getU18StatusMock(accountId),
  setAccountAge: async () => ({ isMinor: false }),
}));

vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
  useParams: () => paramsMock,
}));

// ---- Harness --------------------------------------------------------------

/** Radix marks the body `pointer-events: none` while a modal is open, which
 * user-event refuses to click through — this page's flows are dialog-driven. */
function ui() {
  return userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
}

async function renderPage(entry = '/profile/new') {
  const { ProfileFormPage } = await import('../profile-form-page');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        {/* Toaster FIRST: sonner drops a toast published before a Toaster has
            subscribed, and this page toasts from a mount effect (the edit-mode
            "not found" / load-error paths), whose effect would otherwise run
            before a later sibling's subscription. */}
        <Toaster />
        <ProfileFormPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function liveItem(lifecycle: 'draft' | 'live' = 'live'): Item {
  return {
    item_id: 'item-1',
    item_domain: 'seeker',
    item_type: 'profile_1.0',
    item_network: 'blue_dot',
    item_state: { 'Full Name': 'Asha' },
    lifecycle_status: lifecycle,
  } as unknown as Item;
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  useNetwork(buildNetwork([SEEKER]));
  editItemResult = { data: null, isSuccess: false, isError: false, error: null };
  consentConfigResult = { config: null, isLoading: false };
  paramsMock = {};
  userDomainsResult = [];
  sessionScope = null;
  getServedScope.mockReturnValue({ network: 'blue_dot', domains: ['seeker'] });
  createItemMock.mockResolvedValue({ item_id: 'new-1', item_type: 'profile_1.0' });
  updateItemMock.mockResolvedValue({});
  getU18StatusMock.mockResolvedValue({ ageKnown: true, isMinor: false });
  acceptMock.mockResolvedValue(undefined);
  // The page logs load/save failures via console.error — keep the output clean
  // while still asserting it happened where that's the documented behaviour.
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

// ---- Loading / terminal guards --------------------------------------------

describe('ProfileFormPage loading and no-network guards', () => {
  it('shows the schema-loading screen while the networks list is still in flight', async () => {
    networksResult = { data: undefined, isError: false };

    await renderPage();

    expect(await screen.findByText('Loading network schemas...')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-action-bar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('schema-form')).not.toBeInTheDocument();
  });

  it('reports "No networks available." when the networks list fails and nothing is served', async () => {
    networksResult = { data: undefined, isError: true };
    getServedScope.mockReturnValue(null);

    await renderPage();

    expect(await screen.findByText('No networks available.')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-action-bar')).not.toBeInTheDocument();
  });

  it('keeps a loading screen when the network id is known but its config has not resolved', async () => {
    resolvedResult = { data: undefined, isError: false };

    await renderPage();

    expect(await screen.findByText('Loading network schemas...')).toBeInTheDocument();
    expect(screen.queryByTestId('schema-form')).not.toBeInTheDocument();
  });

  it('edit mode shows the profile-loading screen until the item settles', async () => {
    paramsMock = { id: 'item-1' };
    editItemResult = { data: null, isSuccess: false, isError: false, error: null };

    await renderPage('/profile/item-1');

    expect(await screen.findByText('Loading profile...')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-action-bar')).not.toBeInTheDocument();
  });
});

// ---- Edit-mode item load outcomes -----------------------------------------

describe('ProfileFormPage edit-mode item load outcomes', () => {
  it('redirects home with a not-found toast when the item genuinely does not exist', async () => {
    paramsMock = { id: 'missing' };
    editItemResult = { data: null, isSuccess: true, isError: false, error: null };

    await renderPage('/profile/missing');

    expect(await screen.findByText('Profile not found')).toBeInTheDocument();
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/?network=blue_dot'));
  });

  it("leaves a parked child year alone on edit, for the next create in this tab", async () => {
    sessionStorage.setItem('pendingChildBirthYear', '2014');
    paramsMock = { id: 'item-1' };
    editItemResult = { data: null, isSuccess: false, isError: true, error: new Error('boom') };

    await renderPage('/profile/item-1');
    await screen.findByText("Couldn't load profile");

    expect(sessionStorage.getItem('pendingChildBirthYear')).toBe('2014');
    sessionStorage.removeItem('pendingChildBirthYear');
  });

  it('toasts (and logs) a load failure without redirecting, so the user can retry', async () => {
    paramsMock = { id: 'item-1' };
    editItemResult = { data: null, isSuccess: false, isError: true, error: new Error('boom') };

    await renderPage('/profile/item-1');

    expect(await screen.findByText("Couldn't load profile")).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('Failed to load profile:', expect.any(Error));
    // The load failed, so there is no schema-driven form to fill.
    expect(screen.queryByTestId('schema-form')).not.toBeInTheDocument();
  });
});

// ---- Role picker ----------------------------------------------------------

describe('ProfileFormPage role picker', () => {
  beforeEach(() => {
    useNetwork(buildNetwork([SEEKER, PROVIDER]));
    getServedScope.mockReturnValue(null);
  });

  it('lists the selectable roles and opens the picked role’s form with its completion prompt', async () => {
    await renderPage();

    expect(await screen.findByText('Choose your role on the network')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Job seeker/ })).toBeInTheDocument();
    expect(screen.queryByTestId('schema-form')).not.toBeInTheDocument();

    await ui().click(screen.getByRole('button', { name: /Job provider/ }));

    expect(
      await screen.findByRole('heading', { name: /create provider profile/i }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('schema-form')).toBeInTheDocument();
    // The per-domain #376 prompt wins over the generic i18n fallback.
    expect(screen.getByText('Post your first job')).toBeInTheDocument();
    expect(screen.getByText(/complete profile get more applicants/i)).toBeInTheDocument();
    expect(screen.queryByText('Complete your profile to get discovered')).not.toBeInTheDocument();
  });

  it('Cancel on a multi-role create form steps back to the picker instead of leaving the page', async () => {
    await renderPage();

    await ui().click(await screen.findByRole('button', { name: /Job seeker/ }));
    await screen.findByRole('heading', { name: /create seeker profile/i });

    await ui().click(screen.getByRole('button', { name: 'Cancel' }));

    expect(await screen.findByText('Choose your role on the network')).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('narrows the picker to the role persisted on the user and auto-selects it', async () => {
    userDomainsResult = ['provider'];

    await renderPage();

    expect(
      await screen.findByRole('heading', { name: /create provider profile/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Choose your role on the network')).not.toBeInTheDocument();
  });

  it('a single served domain skips the picker, and Cancel then leaves for home', async () => {
    getServedScope.mockReturnValue({ network: 'blue_dot', domains: ['seeker'] });

    await renderPage();

    expect(
      await screen.findByRole('heading', { name: /create seeker profile/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Choose your role on the network')).not.toBeInTheDocument();

    await ui().click(screen.getByRole('button', { name: 'Cancel' }));

    expect(navigateMock).toHaveBeenCalledWith('/?network=blue_dot');
  });
});

// ---- Validity gate --------------------------------------------------------

describe('ProfileFormPage validity gate', () => {
  it('an invalid form hides consent, keeps Submit enabled, and re-validating clears the tick', async () => {
    consentConfigResult = { config: CONSENT_CONFIG, isLoading: false };

    await renderPage();

    const submit = await screen.findByRole('button', { name: 'Save & publish' });
    expect(submit).toBeEnabled();
    expect(screen.getByText('All required fields complete')).toBeInTheDocument();

    // Unticked: the click says what to do under the box and creates nothing.
    await ui().click(submit);
    expect(createItemMock).not.toHaveBeenCalled();
    expect(await screen.findByText('Tick the box to agree before you continue.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /agree/i })).toHaveAttribute('aria-invalid', 'true');

    await ui().click(await screen.findByRole('checkbox', { name: /agree/i }));
    expect(screen.queryByText('Tick the box to agree before you continue.')).toBeNull();

    fireEvent.click(screen.getByTestId('form-invalid'));

    expect(
      await screen.findByText('Please fill in all the required fields to continue.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /agree/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save & publish' })).toBeEnabled();

    fireEvent.click(screen.getByTestId('form-valid'));

    // Consent comes back UNTICKED — going invalid resets the acknowledgement.
    const tick = await screen.findByRole('checkbox', { name: /agree/i });
    expect(tick).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Save & publish' })).toBeEnabled();
  });
});

// ---- Submit failure branches ---------------------------------------------

describe('ProfileFormPage submit failures', () => {
  async function submitCreate() {
    const btn = await screen.findByRole('button', { name: 'Create Profile' });
    await waitFor(() => expect(btn).toBeEnabled());
    await ui().click(btn);
  }

  it('a 403 UNSERVED_DOMAIN_BINDING surfaces the server message inline', async () => {
    createItemMock.mockRejectedValue(
      httpError(403, {
        error: 'UNSERVED_DOMAIN_BINDING',
        message: 'seeker is not served on this instance',
      }),
    );

    await renderPage();
    await submitCreate();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Role not available on this instance');
    expect(alert).toHaveTextContent('seeker is not served on this instance');
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('a 401 sends the user to login carrying the current path as the redirect target', async () => {
    createItemMock.mockRejectedValue(httpError(401, { error: 'UNAUTHORIZED' }));

    await renderPage('/profile/new');
    await submitCreate();

    await waitFor(() =>
      expect(navigateMock).toHaveBeenCalledWith('/auth/login?redirect=%2Fprofile%2Fnew'),
    );
    expect(await screen.findByText('Please sign in to continue')).toBeInTheDocument();
  });

  it('a 409 ITEM_ALREADY_EXISTS explains the profile already exists', async () => {
    createItemMock.mockRejectedValue(
      httpError(409, {
        error: 'ITEM_ALREADY_EXISTS',
        message: 'An item with the same type and id already exists',
      }),
    );

    await renderPage();
    await submitCreate();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Profile already exists');
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('a 422 PROFILE_LIMIT_REACHED toasts the cap message, not "already exists"', async () => {
    // Every 409 used to render the duplicate copy, so a participant at the cap
    // was told they "already have a profile for this role" — wrong, and it hid
    // the one instruction that works (#737). A toast, because the banner sits
    // at the top of the form, out of sight of the Save button (#927).
    createItemMock.mockRejectedValue(
      httpError(422, {
        code: 'profile_limit_reached',
        error: 'PROFILE_LIMIT_REACHED',
        limit_type: 'total',
        message: 'This account has reached its profile limit. Retire any profile to add another.',
      }),
    );

    await renderPage();
    await submitCreate();

    expect(
      await screen.findByText('This account has reached its profile limit. Retire any profile to add another.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Profile already exists')).toBeNull();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('a 409 with no recognised code falls through to the server message', async () => {
    // REQUIRED_FIELD_LOCKED_WHILE_LIVE and ITEM_RETIRED are both 409s off this
    // same call; neither is a duplicate, so neither may claim that copy.
    createItemMock.mockRejectedValue(
      httpError(409, {
        error: 'ITEM_RETIRED',
        message: 'This profile is retired and can no longer be edited',
      }),
    );

    await renderPage();
    await submitCreate();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This profile is retired and can no longer be edited');
    expect(alert).not.toHaveTextContent('Profile already exists');
  });

  it('a server failure shows the create-failed title with a human message, not the raw server text', async () => {
    createItemMock.mockRejectedValue(httpError(500, { message: 'database unavailable' }));

    await renderPage();
    await submitCreate();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't create your profile");
    expect(alert).toHaveTextContent('Something went wrong on our side. Please try again in a moment.');
    expect(alert).not.toHaveTextContent('database unavailable');
  });

  it('a readable 4xx message from the server is shown as is', async () => {
    createItemMock.mockRejectedValue(httpError(409, { error: 'ITEM_RETIRED', message: 'This profile is retired and can no longer be edited' }));

    await renderPage();
    await submitCreate();

    expect(await screen.findByRole('alert')).toHaveTextContent('This profile is retired and can no longer be edited');
  });

  it('a problem body names the bad fields in errors[]: they go to the form fields, with no banner', async () => {
    createItemMock.mockRejectedValue(
      httpError(422, {
        code: 'invalid_item_state',
        error: 'INVALID_ITEM_STATE',
        message: 'Invalid item_state',
        errors: [{ code: 'invalid', pointer: '/item_state/Full Name', detail: 'Please enter a valid Full Name.' }],
      }),
    );

    await renderPage();
    await submitCreate();

    await waitFor(() =>
      expect(screen.getByTestId('server-errors')).toHaveTextContent('{"Full Name":"Please enter a valid Full Name."}'),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('server field errors go to the form fields, with no banner', async () => {
    createItemMock.mockRejectedValue(
      httpError(400, {
        error: 'INVALID_ITEM_STATE',
        message: 'Invalid item_state: Full Name: Please enter a valid Full Name.',
        fields: { 'Full Name': 'Please enter a valid Full Name.' },
      }),
    );

    await renderPage();
    await submitCreate();

    await waitFor(() =>
      expect(screen.getByTestId('server-errors')).toHaveTextContent('{"Full Name":"Please enter a valid Full Name."}'),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Invalid item_state/)).toBeNull();
  });

  it('a server field the form does not show is reported in the banner, not dropped', async () => {
    createItemMock.mockRejectedValue(
      httpError(400, {
        error: 'INVALID_ITEM_STATE',
        message: 'Invalid item_state: email: is not an allowed field',
        fields: { email: 'is not an allowed field' },
      }),
    );

    await renderPage();
    await submitCreate();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't create your profile");
    expect(alert).toHaveTextContent('Some saved details cannot be changed in this form (email).');
  });

  it('a server error on a field its show-if rule hides goes to the banner', async () => {
    createItemMock.mockRejectedValue(
      httpError(400, {
        error: 'INVALID_ITEM_STATE',
        message: 'Invalid item_state: Licence: is required',
        fields: { Licence: 'is required' },
      }),
    );

    await renderPage();
    await submitCreate();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some saved details cannot be changed in this form (Licence).',
    );
  });

  it('a failing edit shows the update-failed title with the generic description', async () => {
    paramsMock = { id: 'item-1' };
    // A stored value that differs from what the form submits, so the save is sent.
    const item = { ...liveItem('live'), item_state: { 'Full Name': 'Ravi' } } as Item;
    editItemResult = { data: item, isSuccess: true, isError: false, error: null };
    updateItemMock.mockRejectedValue(httpError(500, {}));

    await renderPage('/profile/item-1');

    const btn = await screen.findByRole('button', { name: 'Update' });
    await waitFor(() => expect(btn).toBeEnabled());
    await ui().click(btn);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't update your profile");
    expect(alert).toHaveTextContent('Something went wrong on our side. Please try again in a moment.');
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

// ---- Pre-create guardian OTP (a child's profile on a gated domain) --------

describe("ProfileFormPage — a child's profile is signed off after it is created (signals-dpg#1061)", () => {
  const CHILD_YEAR = new Date().getFullYear() - 12;

  beforeEach(() => {
    useNetwork(buildNetwork([GATED_SEEKER]));
    getServedScope.mockReturnValue({ network: 'blue_dot', domains: ['seeker'] });
    consentConfigResult = { config: CONSENT_CONFIG, isLoading: false };
    getU18StatusMock.mockResolvedValue({ ageKnown: true, isMinor: false });
    submittedData = { 'Full Name': 'Asha' };
    // The child's year parked at sign-up opens the form on "My child".
    sessionStorage.setItem('pendingChildBirthYear', String(CHILD_YEAR));
  });

  afterEach(() => {
    sessionStorage.removeItem('pendingChildBirthYear');
  });

  async function tickConsent() {
    expect(await screen.findByRole('radio', { name: /my child/i })).toBeChecked();
    await ui().click(await screen.findByRole('checkbox', { name: /agree/i }));
  }

  it('creates the draft with no inline consent, then asks for the guardian sign-off', async () => {
    await renderPage();
    await tickConsent();

    // Ticking sends nothing: it explains the code comes after creating.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(/we will send a one-time code to your own phone or email/i)).toBeInTheDocument();

    await ui().click(screen.getByRole('button', { name: 'Save & publish' }));

    await waitFor(() => expect(createItemMock).toHaveBeenCalledTimes(1));
    expect(createItemMock.mock.calls[0][0]).toMatchObject({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      subject_birth_year: CHILD_YEAR,
    });
    expect(createItemMock.mock.calls[0][0]).not.toHaveProperty('consent');
    expect(createItemMock.mock.calls[0][0]).not.toHaveProperty('subject_contact');
    await waitFor(() => expect(acceptMock).toHaveBeenCalledTimes(1));
    expect(acceptMock.mock.calls[0][0]).toMatchObject({
      network: 'blue_dot',
      brand: null,
      item: { item_id: 'new-1', item_domain: 'seeker', item_type: 'profile_1.0' },
      version: 1,
      isMinor: true,
    });
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/?network=blue_dot'));
  });

  it("names the child's year field for screen readers", async () => {
    await renderPage();
    expect(
      await screen.findByRole('combobox', { name: "Child's year of birth" }),
    ).toBeInTheDocument();
  });

  it("asks for no contact of its own: the child's contact is the profile's", async () => {
    useNetwork(buildNetwork([{ ...GATED_SEEKER, contact_fields: { email: 'mail' } }]));
    submittedData = { 'Full Name': 'Asha', mail: 'kid@example.org' };
    await renderPage();
    await screen.findByRole('radio', { name: /my child/i });
    expect(screen.queryByLabelText(/child's (phone|email)/i)).toBeNull();
    await tickConsent();
    await ui().click(screen.getByRole('button', { name: 'Save & publish' }));

    await waitFor(() => expect(createItemMock).toHaveBeenCalledTimes(1));
    expect(createItemMock.mock.calls[0][0]).toMatchObject({
      item_state: { mail: 'kid@example.org' },
      subject_birth_year: CHILD_YEAR,
      subject_contact: { email: 'kid@example.org' },
    });
  });

  it('a profile for "Me" records consent inline and asks for no sign-off', async () => {
    await renderPage();
    await ui().click(await screen.findByRole('radio', { name: /^me$/i }));
    await ui().click(await screen.findByRole('checkbox', { name: /agree/i }));

    await ui().click(screen.getByRole('button', { name: 'Save & publish' }));

    await waitFor(() => expect(createItemMock).toHaveBeenCalledTimes(1));
    expect(createItemMock.mock.calls[0][0]).not.toHaveProperty('subject_birth_year');
    expect(createItemMock.mock.calls[0][0]).toMatchObject({
      consent: { category: 'profile_creation', version: 1, brand: null },
    });
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('asks the account holder their own year of birth first when none is stored', async () => {
    getU18StatusMock.mockResolvedValue({ ageKnown: false, isMinor: false });
    await renderPage();

    expect(await screen.findByRole('heading', { name: 'What is your year of birth?' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Your own year of birth' })).toBeInTheDocument();
    await waitFor(() => expect(getU18StatusMock).toHaveBeenCalledWith('acc-1'));
  });

  it('a child with no year yet cannot be ticked: the year comes first', async () => {
    sessionStorage.removeItem('pendingChildBirthYear');
    await renderPage();
    await ui().click(await screen.findByRole('radio', { name: /my child/i }));
    await ui().click(await screen.findByRole('checkbox', { name: /agree/i }));

    expect(screen.getByRole('checkbox', { name: /agree/i })).not.toBeChecked();
  });
});

describe("ProfileFormPage in a child's own session (#1111)", () => {
  const CHILD_YEAR = new Date().getFullYear() - 14;

  beforeEach(() => {
    sessionScope = { kind: 'child', identity_id: 'c-1', label: 'Asha' };
    useNetwork(buildNetwork([GATED_SEEKER]));
    consentConfigResult = { config: CONSENT_CONFIG, isLoading: false };
    // Parked by this child's minor sign-up, for their session only.
    sessionStorage.setItem('pendingChildBirthYear', JSON.stringify({ year: CHILD_YEAR, for: 'Asha' }));
  });

  afterEach(() => {
    sessionStorage.removeItem('pendingChildBirthYear');
  });

  it('hides the subject contact, prefills the birth year and creates with it, with no pre-create code', async () => {
    await renderPage();

    expect(await screen.findByRole('combobox', { name: /your year of birth/i })).toHaveTextContent(String(CHILD_YEAR));
    expect(screen.queryByRole('radio', { name: /my child/i })).toBeNull();
    expect(screen.queryByLabelText(/child's (mobile|phone|email)/i)).toBeNull();

    // No consent tick: the parent or guardian confirms, signed in as themselves.
    expect(screen.queryByRole('checkbox', { name: /agree/i })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    await ui().click(await screen.findByRole('button', { name: 'Create Profile' }));

    await waitFor(() => expect(createItemMock).toHaveBeenCalledTimes(1));
    expect(createItemMock.mock.calls[0][0]).toMatchObject({ subject_birth_year: CHILD_YEAR });
    expect(createItemMock.mock.calls[0][0]).not.toHaveProperty('consent');
    expect(createItemMock.mock.calls[0][0]).not.toHaveProperty('subject_contact');
    expect(acceptMock).not.toHaveBeenCalled();
    // Routes a child session cannot call are not asked.
    expect(getU18StatusMock).not.toHaveBeenCalled();
    expect(getUserDomainsMock).not.toHaveBeenCalled();
  });

  it('a new profile kept as a draft says a parent or guardian confirms it', async () => {
    createItemMock.mockResolvedValue({ item_id: 'new-1', item_type: 'profile_1.0', lifecycle_status: 'draft' });
    await renderPage();
    await ui().click(await screen.findByRole('button', { name: 'Create Profile' }));

    expect(await screen.findByText(/ask them to sign in as themselves/i)).toBeInTheDocument();
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('editing a draft saves it with no consent step (closed to this session) and says the guardian confirms it', async () => {
    paramsMock = { id: 'item-1' };
    const item = { ...liveItem('draft'), item_domain: GATED_SEEKER.id, item_state: { 'Full Name': 'Ravi' } } as Item;
    editItemResult = { data: item, isSuccess: true, isError: false, error: null };
    updateItemMock.mockResolvedValue({ lifecycle_status: 'draft' });

    await renderPage('/profile/item-1/edit');

    const btn = await screen.findByRole('button', { name: 'Update' });
    expect(screen.queryByRole('checkbox', { name: /agree/i })).toBeNull();
    await waitFor(() => expect(btn).toBeEnabled());
    await ui().click(btn);

    await waitFor(() => expect(updateItemMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/ask them to sign in as themselves/i)).toBeInTheDocument();
    expect(acceptMock).not.toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalled();
  });

  it("does not take a year parked for a sibling, or the guardian's", async () => {
    sessionStorage.setItem('pendingChildBirthYear', JSON.stringify({ year: CHILD_YEAR, for: 'Ravi' }));
    await renderPage();
    await ui().click(await screen.findByRole('button', { name: 'Create Profile' }));
    expect(await screen.findByText(/add your year of birth/i)).toBeInTheDocument();
    expect(sessionStorage.getItem('pendingChildBirthYear')).not.toBeNull();
  });

  it('asks for the year when none was kept from sign-up', async () => {
    sessionStorage.removeItem('pendingChildBirthYear');
    await renderPage();
    await ui().click(await screen.findByRole('button', { name: 'Create Profile' }));

    expect(await screen.findByText(/add your year of birth/i)).toBeInTheDocument();
    expect(createItemMock).not.toHaveBeenCalled();
  });
});

describe('ProfileFormPage — the contact starts as the account holder (#1249)', () => {
  const CONTACT_SEEKER: DotNetworkDomain = { ...GATED_SEEKER, contact_fields: { name: 'Full Name' } };
  const suggested = () => screen.getByTestId('schema-form').getAttribute('data-prefill');

  beforeEach(() => {
    useNetwork(buildNetwork([CONTACT_SEEKER]));
    consentConfigResult = { config: CONSENT_CONFIG, isLoading: false };
  });

  it("suggests the account's details for \"Me\" and takes them back for a child", async () => {
    await renderPage();
    await screen.findByRole('radio', { name: /my child/i });
    expect(suggested()).toBe(JSON.stringify({ 'Full Name': 'Asha' }));

    await ui().click(screen.getByRole('radio', { name: /my child/i }));
    expect(suggested()).toBeNull();
  });

  it("suggests nothing in a child's own session", async () => {
    sessionScope = { kind: 'child', identity_id: 'c-1', label: 'Asha' };
    await renderPage();
    await screen.findByTestId('schema-form');
    expect(suggested()).toBeNull();
  });

  it('suggests nothing when editing a saved profile', async () => {
    paramsMock = { id: 'item-1' };
    editItemResult = { data: liveItem(), isSuccess: true, isError: false, error: null };
    await renderPage('/profile/item-1');
    await screen.findByTestId('schema-form');
    expect(suggested()).toBeNull();
  });
});
