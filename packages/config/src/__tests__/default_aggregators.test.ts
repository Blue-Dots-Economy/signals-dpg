import { describe, expect, it } from 'vitest';
import { parseDefaultAggregators } from '../default_aggregators';

const ORG = '11111111-1111-4111-8111-111111111111';
const COORD = '22222222-2222-4222-8222-222222222222';

describe('parseDefaultAggregators', () => {
  it('reads one default per domain', () => {
    const parsed = parseDefaultAggregators(` blue_dot/seeker=${ORG}:${COORD}, blue_dot/provider=${COORD}:${ORG},`);
    expect(parsed.get('blue_dot/seeker')).toEqual({ org_id: ORG, coordinator_id: COORD });
    expect(parsed.get('blue_dot/provider')).toEqual({ org_id: COORD, coordinator_id: ORG });
  });

  it('is empty when unset', () => {
    expect(parseDefaultAggregators('').size).toBe(0);
  });

  it.each([`blue_dot/seeker=${ORG}`, `seeker=${ORG}:${COORD}`, `blue_dot/seeker=org_1:${COORD}`, `blue_dot/seeker=${ORG}:x`])(
    'refuses %s',
    (entry) => expect(() => parseDefaultAggregators(entry)).toThrow('DEFAULT_AGGREGATORS'),
  );

  it('refuses a domain named twice', () => {
    const entry = `blue_dot/seeker=${ORG}:${COORD}`;
    expect(() => parseDefaultAggregators(`${entry},${entry}`)).toThrow('named twice');
  });
});
