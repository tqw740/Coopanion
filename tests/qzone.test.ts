import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { calculateGtk, QzoneWorld } from '../core/qzone.ts';

const dirs: string[] = [];

function tempStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coo-qzone-'));
  dirs.push(dir);
  return join(dir, 'qzone.json');
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('calculateGtk', () => {
  it('computes g_tk from p_skey and falls back to skey', () => {
    expect(calculateGtk('uin=o10001; p_skey=abc')).toBe('193485963');
    expect(calculateGtk('uin=o10001; skey=@123')).toBe('2088828635');
  });
});

describe('QzoneWorld', () => {
  it('enforces cooldown and daily cap across posts and resets on the next day', async () => {
    let now = Date.parse('2026-12-03T10:00:00+08:00');
    let fetchCalls = 0;
    const world = new QzoneWorld(
      { enabled: true, minIntervalMinutes: 30, maxPerDay: 2 },
      {
        stateFile: tempStateFile(),
        readEndpoint: () => ({ wsUrl: 'ws://127.0.0.1:3001', token: 'tok' }),
        timezone: () => 'Asia/Shanghai',
        language: () => 'zh',
        now: () => now,
        onebotCall: async (_ep, action) => {
          if (action === 'get_login_info') return { user_id: 123456 };
          if (action === 'get_cookies') return { cookies: 'uin=o123456; p_skey=testkey' };
          return {};
        },
        fetchFn: (async () => {
          fetchCalls++;
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        }) as typeof fetch,
      },
    );

    expect(await world.executeTool('qzone_status', {})).toContain('今日已发 0/2 条');
    expect(await world.executeTool('qzone_post', { content: '第一条说说' })).toContain('今日第 1/2 条');
    expect(fetchCalls).toBe(1);

    now += 10 * 60_000;
    const cooled = await world.executeTool('qzone_post', { content: '太快了' });
    expect(cooled).toContain('冷却中');
    expect(cooled).toContain('20 分钟');
    expect(fetchCalls).toBe(1);

    now += 25 * 60_000;
    expect(await world.executeTool('qzone_post', { content: '第二条说说' })).toContain('今日第 2/2 条');
    expect(fetchCalls).toBe(2);

    now += 60 * 60_000;
    expect(await world.executeTool('qzone_post', { content: '第三条超限' })).toContain('今日上限(2 条)');
    expect(fetchCalls).toBe(2);

    now = Date.parse('2026-12-04T09:00:00+08:00');
    expect(await world.executeTool('qzone_post', { content: '新的一天' })).toContain('今日第 1/2 条');
    expect(fetchCalls).toBe(3);
  });

  it('reports missing p_skey without recording a post', async () => {
    const world = new QzoneWorld(
      { enabled: true, minIntervalMinutes: 60, maxPerDay: 3 },
      {
        stateFile: tempStateFile(),
        readEndpoint: () => ({ wsUrl: 'ws://127.0.0.1:3001', token: '' }),
        timezone: () => 'Asia/Shanghai',
        language: () => 'zh',
        onebotCall: async () => ({ cookies: 'uin=o123456' }),
      },
    );

    expect(await world.executeTool('qzone_post', { content: '测试' })).toContain('p_skey');
    expect(await world.executeTool('qzone_status', {})).toContain('今日已发 0/3 条');
  });
});
