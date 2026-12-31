import { describe, expect, it } from 'vitest';

import { newIdsOf } from '../old_org_id';

const ORG = '11111111-1111-4111-8111-111111111111';
const COORD = '22222222-2222-4222-8222-222222222222';

describe('newIdsOf', () => {
  it('reads the new organisation and coordinator ids', () => {
    const metadata = JSON.stringify({ aggregator_org_id: ORG, aggregator_coordinator_id: COORD, other: 1 });
    expect(newIdsOf(metadata)).toEqual({ org_id: ORG, coordinator_id: COORD });
  });

  it.each([
    ['no metadata', null],
    ['text that is not JSON', 'not json'],
    ['an array', '[]'],
    ['JSON null', 'null'],
    ['no coordinator id', JSON.stringify({ aggregator_org_id: ORG })],
    ['no organisation id', JSON.stringify({ aggregator_coordinator_id: COORD })],
    ['an organisation id that is not a uuid', JSON.stringify({ aggregator_org_id: 'org_x', aggregator_coordinator_id: COORD })],
    ['a coordinator id that is not a uuid', JSON.stringify({ aggregator_org_id: ORG, aggregator_coordinator_id: 7 })],
  ])('is null for %s', (_case, metadata) => {
    expect(newIdsOf(metadata)).toBeNull();
  });
});
