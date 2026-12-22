import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A child session's scope comes only from the session's stored identity row,
 * which `resolve_browser_session` re-checks against the verified token on
 * every request. No other code may set it, and nothing may take it from a
 * header, the query or the body, so a client can never choose its own scope.
 */
const API_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ROOTS = ['src', 'plugins'].map((dir) => join(API_ROOT, dir));
const SCOPE_WRITER = 'plugins/auth/resolve_browser_session.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

const files = ROOTS.flatMap((root) => sourceFiles(root)).map((path) => ({
  name: relative(API_ROOT, path),
  text: readFileSync(path, 'utf8'),
}));

describe('subject scope source', () => {
  it('scans the API source', () => {
    expect(files.some((f) => f.name === SCOPE_WRITER)).toBe(true);
  });

  it('only the browser-session resolver sets the scope', () => {
    const writers = files.filter((f) => /subject_scope\s*=(?!=)|subject_scope\s*:/.test(f.text)).map((f) => f.name);
    expect(writers).toEqual([SCOPE_WRITER]);
  });

  it('no route reads a scope from headers, query or body', () => {
    const fromInput = /\b(headers|query|body|params)\b[^;\n]*\b(subject_scope|subject_identity_id|subjectIdentityId)\b/;
    const scopeHeader = /['"`]x-(subject|identity|child|scope)[a-z-]*['"`]/i;
    const offenders = files
      .filter((f) => f.text.split('\n').some((line) => fromInput.test(line) || scopeHeader.test(line)))
      .map((f) => f.name);
    expect(offenders).toEqual([]);
  });
});
