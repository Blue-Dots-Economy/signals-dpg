import { describe, expect, it } from 'vitest';
import { assertStatusDefined, cancelStatusesOf, mayAnswerWith } from '../status_order';

const statusList = (...list: string[]) => ({ properties: { status: { type: 'string', enum: list } } });
const APPLY = {
  event_schema: statusList('created', 'submitted', 'accepted', 'completed', 'rejected', 'cancelled'),
  metric_categories: { create: ['created', 'submitted'], accept: ['accepted'], reject: ['rejected'], cancel: ['cancelled'] },
};
/** An interaction whose network groups no statuses. */
const UNGROUPED = { event_schema: statusList('created', 'accepted', 'completed', 'rejected', 'cancelled') };
/** A network with its own words, which counts `completed` as an accept. */
const RENAMED = {
  event_schema: statusList('sent', 'shortlisted', 'completed', 'declined'),
  metric_categories: { create: ['sent'], accept: ['shortlisted', 'completed'], reject: ['declined'], cancel: ['withdrawn'] },
};

describe('mayAnswerWith', () => {
  const answers = ['created', 'accepted', 'completed', 'rejected'];

  it.each([
    ['created', ['accepted', 'rejected']],
    ['submitted', ['accepted', 'rejected']],
    ['a word no list names', ['accepted', 'rejected']],
    ['accepted', ['completed']],
    ['completed', []],
    ['rejected', []],
    ['cancelled', []],
  ])('from %s allows only %j', (from, allowed) => {
    expect(answers.filter((to) => mayAnswerWith(APPLY, from, to))).toEqual(allowed);
    expect(answers.filter((to) => mayAnswerWith(UNGROUPED, from, to))).toEqual(allowed);
  });

  it("follows the network's own words", () => {
    expect(mayAnswerWith(RENAMED, 'sent', 'shortlisted')).toBe(true);
    expect(mayAnswerWith(RENAMED, 'sent', 'completed')).toBe(false);
    expect(mayAnswerWith(RENAMED, 'shortlisted', 'completed')).toBe(true);
    expect(mayAnswerWith(RENAMED, 'shortlisted', 'declined')).toBe(false);
    expect(mayAnswerWith(RENAMED, 'declined', 'shortlisted')).toBe(false);
  });
});

it("allows a network's own middle step, once, and an answer after it", () => {
  const network = { event_schema: statusList('created', 'shortlisted', 'accepted', 'rejected') };
  expect(mayAnswerWith(network, 'created', 'shortlisted')).toBe(true);
  expect(mayAnswerWith(network, 'shortlisted', 'shortlisted')).toBe(false);
  expect(mayAnswerWith(network, 'shortlisted', 'accepted')).toBe(true);
  expect(mayAnswerWith(network, 'shortlisted', 'created')).toBe(false);
});

describe('assertStatusDefined', () => {
  it('refuses a word the network does not define', () => {
    expect(() => assertStatusDefined(APPLY, 'banana')).toThrow(expect.objectContaining({ errorCode: 'ACTION_STATUS_UNKNOWN' }));
    expect(() => assertStatusDefined(APPLY, 'accepted')).not.toThrow();
  });

  it('takes a status named only in a group', () => {
    expect(() => assertStatusDefined(RENAMED, 'withdrawn')).not.toThrow();
  });

  it.each([{}, { properties: { status: { type: 'string' } } }])('checks nothing when the network lists none (%j)', (event_schema) => {
    expect(() => assertStatusDefined({ event_schema }, 'anything')).not.toThrow();
  });
});

it('reads `cancelled` as the withdrawal when the network groups no statuses', () => {
  expect(cancelStatusesOf(UNGROUPED)).toEqual(['cancelled']);
  expect(cancelStatusesOf(RENAMED)).toEqual(['withdrawn']);
});
