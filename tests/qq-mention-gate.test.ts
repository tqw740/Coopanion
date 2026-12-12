import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WakeBus } from 'cortico/core/bus.ts';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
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

  it('replays recent group context and static images (excluding GIFs and stale events) on @-mention', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qq-gate-'));
    try {
      const store = new JsonlEventStore({ dataDir: dir, run: 'test-run' });
      const bus = new WakeBus({ quietGapMs: 5, minBatchAgeMs: 5, maxBatchAgeMs: 20, maxBatchSize: 20 });
      bus.setPaused(true);
      gateQqGroupMentions(bus, store);

      const stale = store.append({
        ts: '2026-12-03T11:30:00Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: 'old message',
        meta: { conv: { kind: 'group', id: 100 } },
      });
      const otherGroup = store.append({
        ts: '2026-12-03T11:58:00Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: 'other group',
        meta: { conv: { kind: 'group', id: 999 } },
      });
      const sticker = store.append({
        ts: '2026-12-03T11:58:30Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: 'gif sticker',
        meta: { conv: { kind: 'group', id: 100 } },
        blobs: [{ handle: 'log:b-gif', mime: 'image/gif', name: 'sticker.gif', fallbackText: 'sticker' }],
      });
      const photo1 = store.append({
        ts: '2026-12-03T11:59:00Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: 'first photo',
        meta: { conv: { kind: 'group', id: 100 } },
        blobs: [{ handle: 'log:b-png1', mime: 'image/png', name: 'p1.png', fallbackText: 'p1' }],
      });
      const photo2 = store.append({
        ts: '2026-12-03T11:59:20Z',
        source: 'qq',
        type: 'qq.image',
        origin: 'external',
        text: 'second photo',
        meta: { conv: { kind: 'group', id: 100 } },
        blobs: [{ handle: 'log:b-jpg2', mime: 'image/jpeg', name: 'p2.jpg', fallbackText: 'p2' }],
      });
      const mention1 = store.append({
        ts: '2026-12-03T12:00:00Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: '@Coo 看看上面两张图',
        meta: { conv: { kind: 'group', id: 100 } },
      });

      bus.push({ event: stale }, { trigger: 'debounce' });
      bus.push({ event: otherGroup }, { trigger: 'debounce' });
      bus.push({ event: sticker }, { trigger: 'debounce' });
      bus.push({ event: photo1 }, { trigger: 'debounce' });
      bus.push({ event: photo2 }, { trigger: 'debounce' });
      bus.push({ event: mention1 }, { trigger: 'flush' });

      const batch1 = bus.drainPending(() => true).map((item) => item.event!);
      expect(batch1.map((e) => e.cursor)).toEqual([sticker.cursor, photo1.cursor, photo2.cursor, mention1.cursor]);
      expect(batch1[0].blobs).toBeUndefined();
      expect(batch1[1].blobs?.map((b) => b.handle)).toEqual(['log:b-png1']);
      expect(batch1[2].blobs?.map((b) => b.handle)).toEqual(['log:b-jpg2']);

      // A second @-mention in the same group does not re-deliver events from batch1.
      const followUp = store.append({
        ts: '2026-12-03T12:01:00Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: '补充一句',
        meta: { conv: { kind: 'group', id: 100 } },
      });
      const mention2 = store.append({
        ts: '2026-12-03T12:01:10Z',
        source: 'qq',
        type: 'qq.message',
        origin: 'external',
        text: '@Coo 再看看',
        meta: { conv: { kind: 'group', id: 100 } },
      });
      bus.push({ event: followUp }, { trigger: 'debounce' });
      bus.push({ event: mention2 }, { trigger: 'flush' });

      const batch2 = bus.drainPending(() => true).map((item) => item.event!.cursor);
      expect(batch2).toEqual([followUp.cursor, mention2.cursor]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
