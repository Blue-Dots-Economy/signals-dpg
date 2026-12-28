import { describe, expect, it, vi } from 'vitest';
import axios from 'axios';

// An unmocked request used to reach happy-dom's real network stack. Its
// ECONNREFUSED was logged a moment later, sometimes after the test file had
// finished, which ended a green run with "Closing rpc while onUserConsoleLog
// was pending". setup.ts refuses such requests at once and without a log.
describe('unit tests never reach the network', () => {
  it('refuses fetch at once without logging', async () => {
    const error = vi.spyOn(console, 'error');
    await expect(fetch('http://localhost:2742/api/v1/auth/config')).rejects.toThrow(/no network in unit tests/);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('refuses an XMLHttpRequest (axios) at once without logging', async () => {
    const error = vi.spyOn(console, 'error');
    await expect(axios.get('http://localhost:2742/api/v1/auth/config')).rejects.toThrow(/no network in unit tests/);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
