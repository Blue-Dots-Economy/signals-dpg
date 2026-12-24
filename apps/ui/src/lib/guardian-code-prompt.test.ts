import { describe, it, expect, vi } from 'vitest';
import { askGuardianCode, setGuardianCodePrompt, type GuardianCodeAsk } from './guardian-code-prompt';

const ask = (): GuardianCodeAsk => ({ reveal: false, send: async () => undefined });

describe('guardian-code-prompt (#1111)', () => {
  it('shows one dialog at a time: the next waits until the first settles', async () => {
    const releases: Array<() => void> = [];
    const prompt = vi.fn(() => new Promise<void>((r) => releases.push(r)));
    const off = setGuardianCodePrompt(prompt);
    const first = askGuardianCode(ask());
    const second = askGuardianCode(ask());
    await new Promise((r) => setTimeout(r, 0));
    expect(prompt).toHaveBeenCalledTimes(1);

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    releases[1]!();
    await expect(second).resolves.toBeUndefined();
    off();
  });

  it('a given-up dialog does not block the next', async () => {
    const prompt = vi.fn().mockRejectedValueOnce(new Error('closed')).mockResolvedValueOnce(undefined);
    const off = setGuardianCodePrompt(prompt);
    const first = askGuardianCode(ask());
    const second = askGuardianCode(ask());
    await expect(first).rejects.toThrow('closed');
    await expect(second).resolves.toBeUndefined();
    off();
  });

  it('when the dialog host goes away, waiting challenges fail instead of hanging', async () => {
    const noop = () => undefined;
    let release: () => void = noop;
    const off = setGuardianCodePrompt(() => new Promise<void>((r) => (release = r)));
    const first = askGuardianCode(ask());
    const second = askGuardianCode(ask());
    await vi.waitFor(() => expect(release).not.toBe(noop));
    off();
    release();
    await first;
    await expect(second).rejects.toThrow();
  });

  it('with no host mounted there is nothing to ask', () => {
    expect(askGuardianCode(ask())).toBeNull();
  });
});
