import { describe, expect, it } from 'vitest';
import { WakeBus } from 'cortico/core/bus.ts';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { gateQqGroupMentions } from '../core/companion.ts';

function envelope(cursor: number, overrides: Partial<EventEnvelope>): EventEnvelope {
  return {
    cursor,
    ts: '2026-12-03T12:00:00Z',
    source: 'qq',
    type: 'qq.message',
    origin: 'external',
    text: 'hello',
    ...overrides,
  };
}

describe('gateQqGroupMentions', () => {
  it('drops non-@ group events and passes @-mentions, private chats and other sources', () => {
    const bus = new WakeBus({ quietGapMs: 5, minBatchAgeMs: 5, maxBatchAgeMs: 20, maxBatchSize: 10 });
    bus.setPaused(true);
    gateQqGroupMentions(bus);

    bus.push({ event: envelope(1, { meta: { conv: { kind: 'group', id: 100 } } }) }, { trigger: 'debounce' });
    bus.push({ event: envelope(2, { type: 'qq.poke', meta: { conv: { kind: 'group', id: 100 } } }) }, { trigger: 'debounce' });
    expect(bus.pending()).toBe(0);

    bus.push({ event: envelope(3, { meta: { conv: { kind: 'private', id: 200 } } }) }, { trigger: 'debounce' });
    bus.push({ event: envelope(4, { source: 'desktop-pet', type: 'desktop-pet.message' }) }, { trigger: 'debounce' });
    bus.push({ event: envelope(5, { meta: { conv: { kind: 'group', id: 100 } } }) }, { trigger: 'flush' });

    const delivered = bus.drainPending(() => true).map((item) => item.event?.cursor);
    expect(delivered).toEqual([3, 4, 5]);
  });
});
