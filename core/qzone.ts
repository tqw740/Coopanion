/**
 * The `qzone` World: publishes QQ Space (QZone) updates using the QQ account's cookies fetched
 * on demand from the OneBot v11 endpoint (`worlds.qq.wsUrl` / `worlds.qq.token`), with local
 * cooldown and daily-cap enforcement persisted in `qzone.json`.
 *
 * Tool descriptions are English; receipts and the environment prompt follow the model-text language.
 */
import { join } from 'node:path';
import WebSocket from 'ws';
import type { ConfigGroup, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { modelLanguage, type ModelLanguage } from './language.ts';
import { asRecord, field, readState, writeState } from './state-file.ts';

export const QZONE_ID = 'qzone';

export interface QzoneConfigSection extends WorldSection {
  minIntervalMinutes: number;
  maxPerDay: number;
}

export const QZONE_DEFAULTS: QzoneConfigSection = {
  enabled: true,
  minIntervalMinutes: 60,
  maxPerDay: 3,
};

interface QzoneState {
  lastPostAt: number;
  day: string;
  dayCount: number;
}

export interface OneBotEndpoint {
  wsUrl: string;
  token: string;
}

export interface QzoneDeps {
  stateFile: string;
  readEndpoint: () => OneBotEndpoint;
  timezone: () => string;
  language: () => Language;
  now?: () => number;
  fetchFn?: typeof fetch;
  onebotCall?: (endpoint: OneBotEndpoint, action: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const QZONE_PUBLISH_URL = 'https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6';
const QZONE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const ONEBOT_TIMEOUT_MS = 10_000;

/** Computes QZone's `g_tk` from `p_skey` (falling back to `skey`) in a cookie string. */
export function calculateGtk(cookieStr: string): string {
  const key = cookieStr.match(/(?:^|;\s*)p_skey=([^;]+)/)?.[1]
    ?? cookieStr.match(/(?:^|;\s*)skey=([^;]+)/)?.[1]
    ?? '';
  let hash = 5381;
  for (let i = 0; i < key.length; i++) {
    hash += (hash << 5) + key.charCodeAt(i);
  }
  return String(hash & 0x7fffffff);
}

function localDay(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(epochMs));
}

function restoreQzoneState(file: string, today: string): QzoneState {
  return readState(file, (value) => {
    const raw = asRecord(value);
    const lastPostAt = field(raw, 'lastPostAt', (n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0, 0);
    const day = field(raw, 'day', (s): s is string => typeof s === 'string', '');
    const count = field(raw, 'dayCount', (n): n is number => Number.isSafeInteger(n) && (n as number) >= 0, 0);
    return { lastPostAt, day: day === today ? day : today, dayCount: day === today ? count : 0 };
  }) ?? { lastPostAt: 0, day: today, dayCount: 0 };
}

/** Calls one OneBot v11 action over a short-lived forward WS connection. */
export function callOneBotWs(
  endpoint: OneBotEndpoint,
  action: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(endpoint.wsUrl, {
      headers: endpoint.token ? { Authorization: `Bearer ${endpoint.token}` } : undefined,
    });
    const echo = `qzone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`OneBot ${action} timed out (${ONEBOT_TIMEOUT_MS}ms)`));
    }, ONEBOT_TIMEOUT_MS);
    const finish = (err: Error | null, data?: Record<string, unknown>) => {
      clearTimeout(timer);
      ws.close();
      if (err) reject(err);
      else resolve(data ?? {});
    };
    ws.on('open', () => {
      ws.send(JSON.stringify({ action, params, echo }));
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { echo?: string; status?: string; retcode?: number; data?: unknown; message?: string };
        if (msg.echo !== echo) return;
        if (msg.status === 'failed' || (typeof msg.retcode === 'number' && msg.retcode !== 0)) {
          finish(new Error(msg.message || `OneBot ${action} failed (retcode=${msg.retcode ?? '?'})`));
          return;
        }
        finish(null, (msg.data && typeof msg.data === 'object' ? msg.data : {}) as Record<string, unknown>);
      } catch { /* ignore non-JSON or unrelated frames */ }
    });
    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

function parseQzoneResponse(raw: string): { ok: boolean; reason?: string } {
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith('_Callback(') && trimmed.endsWith(');')
    ? trimmed.slice('_Callback('.length, -2)
    : trimmed.startsWith('_Callback(') && trimmed.endsWith(')')
      ? trimmed.slice('_Callback('.length, -1)
      : trimmed;
  try {
    const body = JSON.parse(jsonText) as { code?: number; ret?: number; message?: string; msg?: string };
    const code = body.code ?? body.ret;
    if (code === 0) return { ok: true };
    return { ok: false, reason: `${body.message || body.msg || 'QZone rejected the post'} (code=${code ?? '?'})` };
  } catch {
    return { ok: false, reason: `unexpected QZone response: ${trimmed.slice(0, 120)}` };
  }
}

const zh = {
  env: (minInterval: number, maxPerDay: number) =>
    `你可以用 qzone_post 在 QQ 空间发说说,用 qzone_status 查看今日已发条数和冷却状态。`
    + `当前限制:间隔至少 ${minInterval} 分钟,每天最多 ${maxPerDay === 0 ? '不限' : `${maxPerDay} 条`}。`
    + `如果想按节奏定时发动态,可以用 alarm_set 给自己设下一次唤醒。`,
  empty: '[qzone_post 没执行] content 不能为空。',
  cooldown: (mins: number) => `[qzone_post 没执行] 还在冷却中,需等待约 ${mins} 分钟后再发。`,
  dailyCap: (cap: number) => `[qzone_post 没执行] 已达到今日上限(${cap} 条)。`,
  noCookie: '[qzone_post 失败] 未能从 QQ 协议端拿到 user.qzone.qq.com 的 Cookie(p_skey),请确认协议端已连接且 QQ 已登录。',
  failed: (why: string) => `[qzone_post 失败] ${why}`,
  posted: (count: number, cap: number) => `说说已发布(今日第 ${count}${cap > 0 ? `/${cap}` : ''} 条)。`,
  status: (count: number, cap: number, cooldownMins: number) =>
    `今日已发 ${count}${cap > 0 ? `/${cap}` : ''} 条;`
    + (cooldownMins > 0 ? `距下次可发还需约 ${cooldownMins} 分钟。` : '当前不在冷却中,可以发布。'),
};

const en = {
  env: (minInterval: number, maxPerDay: number) =>
    `You can publish QQ Space (QZone) updates with qzone_post and check today's count and cooldown with qzone_status.`
    + ` Current limits: at least ${minInterval} minutes between posts, up to ${maxPerDay === 0 ? 'unlimited' : `${maxPerDay} per day`}.`
    + ` Use alarm_set if you want to schedule your next check-in to post.`,
  empty: '[qzone_post skipped] content cannot be empty.',
  cooldown: (mins: number) => `[qzone_post skipped] Still in cooldown; wait about ${mins} minute(s).`,
  dailyCap: (cap: number) => `[qzone_post skipped] Daily limit reached (${cap}).`,
  noCookie: '[qzone_post failed] Could not get user.qzone.qq.com cookies (p_skey) from the QQ endpoint; check that it is connected and logged in.',
  failed: (why: string) => `[qzone_post failed] ${why}`,
  posted: (count: number, cap: number) => `QZone update published (${count}${cap > 0 ? `/${cap}` : ''} today).`,
  status: (count: number, cap: number, cooldownMins: number) =>
    `Posted ${count}${cap > 0 ? `/${cap}` : ''} today; `
    + (cooldownMins > 0 ? `about ${cooldownMins} minute(s) of cooldown remaining.` : 'ready to post.'),
};

const copy = (lang: Language) => (modelLanguage(lang) === 'zh' ? zh : en);

export const QZONE_TOOL_DECLS: Array<Omit<ToolDef, 'handler'>> = [
  {
    name: 'qzone_post',
    tags: ['write'],
    description: 'Publishes a text update (说说) to the connected QQ account\'s QZone. Enforces the configured cooldown and daily limit.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The text content of the QZone update.' },
      },
      required: ['content'],
    },
  },
  {
    name: 'qzone_status',
    tags: ['read'],
    description: 'Checks how many QZone updates have been posted today, the daily limit, and any remaining cooldown.',
    parameters: { type: 'object', properties: {} },
  },
];

function qzoneConfigGroup(language: Language): ConfigGroup {
  const zhUi = language === 'zh' || language === 'zh-Hant';
  return {
    id: `world:${QZONE_ID}`,
    owner: `world:${QZONE_ID}`,
    schema: {
      type: 'object',
      title: zhUi ? 'QQ 空间说说' : 'QZone Updates',
      description: zhUi ? '通过已连接的 QQ 协议端发布 QQ 空间说说,并限制发布频率。' : 'Publishes QZone updates through the connected QQ endpoint with rate limits.',
      properties: {
        'worlds.qzone.minIntervalMinutes': {
          type: 'integer',
          title: zhUi ? '最小发布间隔' : 'Minimum interval',
          minimum: 0,
          maximum: 10_080,
          multipleOf: 1,
          'x-suffix': zhUi ? '分钟' : 'min',
          'x-hot': true,
          description: zhUi ? '两次发说说之间的最短等待时间;0 表示不限制。' : 'Minimum wait between two posts; 0 disables the cooldown.',
        },
        'worlds.qzone.maxPerDay': {
          type: 'integer',
          title: zhUi ? '每日上限' : 'Daily cap',
          minimum: 0,
          maximum: 100,
          multipleOf: 1,
          'x-suffix': zhUi ? '条' : 'posts',
          'x-hot': true,
          description: zhUi ? '每天最多发布的说说条数;0 表示不限制。' : 'Maximum posts per local day; 0 means unlimited.',
        },
      },
    },
  };
}

export class QzoneWorld implements World {
  readonly id = QZONE_ID;
  private cfg: QzoneConfigSection;
  private readonly deps: QzoneDeps;

  constructor(cfg: QzoneConfigSection, deps: QzoneDeps) {
    this.cfg = cfg;
    this.deps = deps;
  }

  async start(_host: WorldHost): Promise<void> {}
  async stop(): Promise<void> {}

  tools(): ToolDef[] {
    return QZONE_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args) => this.executeTool(decl.name, args),
    }));
  }

  envPrompt(): string {
    return copy(this.deps.language()).env(this.cfg.minIntervalMinutes, this.cfg.maxPerDay);
  }

  envPromptVars(): Record<string, string> {
    return {};
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const zhUi = language === 'zh' || language === 'zh-Hant';
    return {
      label: zhUi ? 'QQ 空间' : 'QZone',
      config: [qzoneConfigGroup(language)],
    };
  }

  async executeTool(name: string, args: Record<string, unknown>): Promise<string> {
    const t = copy(this.deps.language());
    const now = (this.deps.now ?? Date.now)();
    const today = localDay(now, this.deps.timezone());
    const state = restoreQzoneState(this.deps.stateFile, today);
    const minIntervalMs = Math.max(0, this.cfg.minIntervalMinutes) * 60_000;
    const maxPerDay = Math.max(0, this.cfg.maxPerDay);
    const remainingMs = state.lastPostAt > 0 ? Math.max(0, state.lastPostAt + minIntervalMs - now) : 0;
    const remainingMins = remainingMs > 0 ? Math.ceil(remainingMs / 60_000) : 0;

    if (name === 'qzone_status') {
      return t.status(state.dayCount, maxPerDay, remainingMins);
    }
    if (name !== 'qzone_post') return `unknown tool: ${name}`;

    const content = typeof args.content === 'string' ? args.content.trim() : '';
    if (!content) return t.empty;
    if (remainingMins > 0) return t.cooldown(remainingMins);
    if (maxPerDay > 0 && state.dayCount >= maxPerDay) return t.dailyCap(maxPerDay);

    const callOb = this.deps.onebotCall ?? callOneBotWs;
    const endpoint = this.deps.readEndpoint();
    let cookies = '';
    let uin = '';
    try {
      const login = await callOb(endpoint, 'get_login_info', {});
      uin = login.user_id !== undefined ? String(login.user_id) : '';
      const cookieRes = await callOb(endpoint, 'get_cookies', { domain: 'user.qzone.qq.com' });
      cookies = typeof cookieRes.cookies === 'string' ? cookieRes.cookies : '';
    } catch (err) {
      return t.failed(err instanceof Error ? err.message : String(err));
    }
    if (!cookies || (!cookies.includes('p_skey=') && !cookies.includes('skey='))) {
      return t.noCookie;
    }

    const gtk = calculateGtk(cookies);
    const body = new URLSearchParams({
      syn_tweet_to_weibo: '0',
      paramstr: '1',
      con: content,
      feedversion: '1',
      ver: '1',
      ugc_right: '1',
      to_sign: '0',
      hostuin: uin,
      code_version: '1',
      format: 'json',
      qzreferrer: `https://user.qzone.qq.com/${uin}`,
    });

    const doFetch = this.deps.fetchFn ?? fetch;
    try {
      const res = await doFetch(`${QZONE_PUBLISH_URL}?g_tk=${gtk}`, {
        method: 'POST',
        headers: {
          Cookie: cookies,
          Referer: `https://user.qzone.qq.com/${uin}`,
          Origin: 'https://user.qzone.qq.com',
          'User-Agent': QZONE_UA,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: body.toString(),
      });
      const text = await res.text();
      if (!res.ok) return t.failed(`HTTP ${res.status}: ${text.slice(0, 120)}`);
      const parsed = parseQzoneResponse(text);
      if (!parsed.ok) return t.failed(parsed.reason ?? 'unknown error');
    } catch (err) {
      return t.failed(err instanceof Error ? err.message : String(err));
    }

    const nextCount = state.dayCount + 1;
    writeState(this.deps.stateFile, `${JSON.stringify({ lastPostAt: now, day: today, dayCount: nextCount }, null, 2)}\n`);
    return t.posted(nextCount, maxPerDay);
  }
}

export function qzoneDefinition(opts: {
  stateFile: string;
  readEndpoint: () => OneBotEndpoint;
  language: () => Language;
}): WorldDefinition<QzoneConfigSection> {
  return {
    id: QZONE_ID,
    label: 'QQ 空间',
    defaults: () => ({ ...QZONE_DEFAULTS }),
    create: (ctx) => new QzoneWorld(ctx.cfg, {
      stateFile: opts.stateFile,
      readEndpoint: opts.readEndpoint,
      timezone: () => ctx.timezone,
      language: opts.language,
    }),
    describe: {
      tools: describeTools(QZONE_TOOL_DECLS, {
        qzone_post: {
          zh: '向当前登录 QQ 的空间发布一条文字说说(受冷却间隔与每日上限约束)。',
          en: 'Publishes a text update to QZone within the configured cooldown and daily cap.',
        },
        qzone_status: {
          zh: '查看今天已发的说说数量、每日上限和剩余冷却时间。',
          en: "Checks today's QZone post count, daily limit and remaining cooldown.",
        },
      }),
      events: [],
    },
  };
}
