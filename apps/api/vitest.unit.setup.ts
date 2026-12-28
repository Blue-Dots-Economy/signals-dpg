import Redis from 'ioredis';
import { afterAll, afterEach, vi } from 'vitest';
import { installNoNetworkGuard, NO_NETWORK, takeRefusedConnections } from './src/__tests__/no_network_guard';

// Unit tests only; integration tests keep their real Postgres and Redis.
installNoNetworkGuard();

// The shared client connects as soon as it is imported, so any test whose
// imports reach it opened a connection. This one connects only when a command
// is sent, and never retries; a test that sends one fails below. A test that
// mocks this module itself replaces it.
vi.mock('./db/secondary/redis', () => ({
  redis: new Redis({ lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null }),
}));

function failOnRefused(): void {
  const refused = takeRefusedConnections();
  if (refused.length > 0) {
    throw new Error(`${NO_NETWORK}. Refused: ${[...new Set(refused)].join(', ')}`);
  }
}

afterEach(failOnRefused);
afterAll(failOnRefused);
