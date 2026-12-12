import { describe, expect, it } from 'vitest';
import type { ToolDef } from 'cortico/core/types.ts';
import { wrapQqTools } from '../core/companion.ts';

function fakeQqTools() {
  const sent: Array<Record<string, unknown>> = [];
  let pending: Record<string, unknown> | null = null;
  let failNextSend = false;

  const draft: ToolDef = {
    name: 'qq_draft',
    description: 'draft',
    tags: ['speak'],
    barrierAfter: true,
    parameters: { type: 'object', properties: {} },
    handler: async (args) => {
      pending = { ...args };
      return `[draft staged → 群「测试群」]\nText: ${args.text ?? ''}`;
    },
  };
  const confirm: ToolDef = {
    name: 'qq_confirm',
    description: 'confirm',
    tags: ['speak'],
    parameters: { type: 'object', properties: {} },
    handler: async (args) => {
      if (args.decision === 'cancel') {
        pending = null;
        return '[draft discarded]';
      }
      if (!pending) return '[no draft]';
      if (failNextSend) {
        failNextSend = false;
        return '[send failed] network error';
      }
      sent.push(pending);
      pending = null;
      return `[sent #${sent.length} → 群「测试群」]`;
    },
  };
  const history: ToolDef = {
    name: 'qq_read_history',
    description: 'history',
    tags: ['read'],
    parameters: { type: 'object', properties: {} },
    handler: async () => 'ok',
  };

  return {
    tools: [draft, confirm, history],
    sent,
    hasPending: () => pending !== null,
    failNext: () => { failNextSend = true; },
  };
}

const ctx = {} as Parameters<ToolDef['handler']>[1];

describe('wrapQqTools', () => {
  it('replaces qq_draft and qq_confirm with barrier-free qq_send while keeping other tools', () => {
    const { tools } = fakeQqTools();
    const wrapped = wrapQqTools(tools, 0);
    expect(wrapped.map((t) => t.name)).toEqual(['qq_send', 'qq_read_history']);
    expect(wrapped[0].barrierAfter).toBe(false);
  });

  it('sends a single text message in one call', async () => {
    const fake = fakeQqTools();
    const send = wrapQqTools(fake.tools, 0)[0];
    const res = await send.handler({ to: 'group:100', text: '在的' }, ctx);
    expect(res).toBe('[sent #1 → 群「测试群」]');
    expect(fake.sent).toEqual([{ to: 'group:100', text: '在的' }]);
  });

  it('sends burst messages in order with reply_to and image only on the first message', async () => {
    const fake = fakeQqTools();
    const send = wrapQqTools(fake.tools, 0)[0];
    const res = await send.handler({
      to: 'group:100',
      messages: ['啊？', '真的假的', '我看看'],
      reply_to: '42',
      image: 'log:img1',
    }, ctx);

    expect(res).toBe('[sent #1 → 群「测试群」]\n[sent #2 → 群「测试群」]\n[sent #3 → 群「测试群」]');
    expect(fake.sent).toEqual([
      { to: 'group:100', text: '啊？', reply_to: '42', image: 'log:img1' },
      { to: 'group:100', text: '真的假的' },
      { to: 'group:100', text: '我看看' },
    ]);
  });

  it('requires "to" when sending multiple messages and cancels pending draft on failure', async () => {
    const fake = fakeQqTools();
    const send = wrapQqTools(fake.tools, 0)[0];

    const missingTo = await send.handler({ messages: ['1', '2'], reply_to: '42' }, ctx);
    expect(missingTo).toContain('[bad input]');

    fake.failNext();
    const failed = await send.handler({ to: 'group:100', messages: ['第一句', '第二句'] }, ctx);
    expect(failed).toContain('[send failed]');
    expect(fake.hasPending()).toBe(false);
  });

  it('pauses before the first message and before each subsequent burst message', async () => {
    const fake = fakeQqTools();
    let pauseCalls = 0;
    const send = wrapQqTools(fake.tools, () => {
      pauseCalls++;
      return 1;
    })[0];

    await send.handler({ to: 'group:100', messages: ['一句', '两句', '三句'] }, ctx);
    expect(pauseCalls).toBe(3);

    await send.handler({ to: 'group:100', text: '单句' }, ctx);
    expect(pauseCalls).toBe(4);
  });

  it('forwards "at" only on the first burst message and rejects "at" with voice', async () => {
    const fake = fakeQqTools();
    const send = wrapQqTools(fake.tools, 0)[0];
    await send.handler({
      to: 'group:100',
      at: ['1001'],
      messages: ['看下这个', '刚发的'],
    }, ctx);
    expect(fake.sent).toEqual([
      { to: 'group:100', text: '看下这个', at: ['1001'] },
      { to: 'group:100', text: '刚发的' },
    ]);

    const voiceWithAt = await send.handler({ to: 'group:100', voice: 'mem:v.wav', at: ['1001'] }, ctx);
    expect(voiceWithAt).toContain('[bad input]');
  });
});
