import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { NO_NETWORK, takeRefusedConnections } from './no_network_guard';

// vitest.unit.setup.ts installs the guard for every unit test. Each case here
// drains what it provoked, or the setup's afterEach would fail it.
describe('unit tests never reach the network', () => {
  it('refuses a TCP connection at once, as a Redis or Postgres client would open', async () => {
    const socket = connect({ host: '127.0.0.1', port: 6370 });
    const error = await new Promise<Error>((resolve) => socket.once('error', resolve));

    expect(error.message).toContain(NO_NETWORK);
    expect(error.message).toContain('127.0.0.1:6370');
    expect(takeRefusedConnections()).toEqual(['127.0.0.1:6370']);
  });

  it('refuses fetch without logging', async () => {
    const logged = vi.spyOn(console, 'error');

    const failure = await fetch('http://localhost:2742/health').catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect(String(failure instanceof Error ? failure.cause : '')).toContain(NO_NETWORK);
    expect(logged).not.toHaveBeenCalled();
    expect(takeRefusedConnections()).toEqual(['localhost:2742']);
    logged.mockRestore();
  });

  it('lets a test reach a server it started itself', async () => {
    const server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = address !== null && typeof address === 'object' ? (address satisfies AddressInfo).port : 0;

    const res = await fetch(`http://127.0.0.1:${port}/`);

    expect(await res.text()).toBe('ok');
    expect(takeRefusedConnections()).toEqual([]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
