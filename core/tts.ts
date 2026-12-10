/**
 * The `tts` World: synthesizes speech audio via the Volcengine Doubao Seed-TTS V3 HTTP
 * unidirectional streaming endpoint (`POST /api/v3/text-to-speech/{voice_id}/streaming`)
 * using `X-Api-Key`, and attaches the concatenated audio as a `log:` blob on the tool outcome
 * so `qq_draft(voice=...)` can send it as a QQ voice bar.
 *
 * Supports semantic/alias voice resolution (`tts_list_voices`, `tts_set_voice`) over built-in
 * and configured custom voices, and persists global and per-target voice preferences.
 * Tool descriptions are English; receipts and the environment prompt follow the model-text language.
 */
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ConfigGroup, ToolDef, ToolOutcome, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { modelLanguage } from './language.ts';
import { asRecord, field, isRecord, readState, writeState } from './state-file.ts';

export const TTS_ID = 'tts';
const ENV_PROMPT_FILE = fileURLToPath(new URL('./tts-env-prompt.md', import.meta.url));

export interface TtsConfigSection extends WorldSection {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  voiceId: string;
  speed: number;
  voices: string;
}

export const TTS_DEFAULTS: TtsConfigSection = {
  enabled: true,
  baseUrl: 'https://voice.cn-beijing.volces.com',
  apiKey: '',
  modelId: 'doubao-seed-tts-3.0',
  voiceId: 'multi_female_tuanzi_v3_uranus_bigtts',
  speed: 1.0,
  voices: '',
};

/** One selectable TTS voice entry in the catalog. */
export interface TtsVoiceEntry {
  id: string;
  name: string;
  tags: string[];
  description: string;
}

/** Built-in Volcengine Seed-TTS 3.0 voices shipped with descriptions and style tags. */
export const TTS_BUILTIN_VOICES: readonly TtsVoiceEntry[] = [
  {
    id: 'multi_female_tuanzi_v3_uranus_bigtts',
    name: '团子',
    tags: ['女声', '少女', '甜美', '元气', '可爱', '萝莉感'],
    description: '甜美元气的年轻女声，适合日常活泼对话。',
  },
  {
    id: 'multi_female_xiaohe_taiwan_v3_uranus_bigtts',
    name: '小何',
    tags: ['女声', '台湾腔', '温柔', '软糯', '甜妹'],
    description: '轻柔偏软糯的台湾腔女声。',
  },
  {
    id: 'multi_female_wenrouzhishijieshuonv_v3_uranus_bigtts',
    name: '知性女声',
    tags: ['女声', '御姐', '知性', '成熟', '温柔'],
    description: '成熟知性、语气温和舒缓的女声。',
  },
  {
    id: 'multi_female_xinwenjieshuonv_v3_uranus_bigtts',
    name: '新闻女声',
    tags: ['女声', '播音', '干练', '清亮', '正式'],
    description: '吐字清晰、端庄干练的播音女声。',
  },
  {
    id: 'multi_female_yingyujiaoxue_v3_uranus_bigtts',
    name: 'Tina老师',
    tags: ['女声', '英语', '双语', '亲切', '教学'],
    description: '适合中英双语和教学讲解的亲切女声。',
  },
  {
    id: 'multi_male_taocheng_v3_uranus_bigtts',
    name: '小天',
    tags: ['男声', '少年', '正太感', '清爽', '年轻'],
    description: '清亮年轻的少年男声，可作为正太或少年音备选。',
  },
  {
    id: 'multi_male_yangguangjieshuonan_v3_uranus_bigtts',
    name: '阳光男声',
    tags: ['男声', '阳光', '青年', '活泼', '解说'],
    description: '明朗有活力的青年男声。',
  },
  {
    id: 'multi_male_m191_v3_uranus_bigtts',
    name: '云舟',
    tags: ['男声', '大叔', '成熟', '稳重', '低沉', '旁白'],
    description: '低沉稳重的成熟男声，适合大叔或旁白。',
  },
];

export type VoiceResolveResult =
  | { ok: true; voiceId: string; entry?: TtsVoiceEntry }
  | { ok: false; reason: 'ambiguous'; matches: TtsVoiceEntry[] }
  | { ok: false; reason: 'not_found' };

interface TargetVoicePref {
  voiceId: string;
  speed?: number;
  updatedAt: number;
}

interface TtsState {
  defaultVoiceId?: string;
  defaultSpeed?: number;
  targetVoices: Record<string, TargetVoicePref>;
}

export interface TtsDeps {
  language: () => Language;
  stateFile?: string;
  persist?: (patch: Partial<Pick<TtsConfigSection, 'voiceId' | 'speed'>>) => void;
  now?: () => number;
  fetchFn?: typeof fetch;
  reqId?: () => string;
}

const TTS_TIMEOUT_MS = 30_000;
const RAW_VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,}$/;

function splitTags(raw: string): string[] {
  return raw.split(/[,，、]/).map((t) => t.trim()).filter(Boolean);
}

/** Parses `worlds.tts.voices` from either a JSON array or `id | name | tag1,tag2 | description` lines. */
export function parseCustomVoices(raw: string): TtsVoiceEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) return [];
      const entries: TtsVoiceEntry[] = [];
      for (const item of parsed) {
        if (!isRecord(item)) continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id) continue;
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
        const tags = Array.isArray(item.tags)
          ? item.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean)
          : (typeof item.tags === 'string' ? splitTags(item.tags) : []);
        const description = typeof item.description === 'string' ? item.description.trim() : '';
        entries.push({ id, name, tags, description });
      }
      return entries;
    } catch {
      return [];
    }
  }

  const entries: TtsVoiceEntry[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/[|｜]/).map((p) => p.trim());
    const id = parts[0] ?? '';
    if (!id) continue;
    const name = parts[1] || id;
    const tags = parts[2] ? splitTags(parts[2]) : [];
    const description = parts.slice(3).join(' | ').trim();
    entries.push({ id, name, tags, description });
  }
  return entries;
}

/** Resolves a voice_id, voice name, or style tag against the catalog. */
export function resolveVoice(input: string, catalog: readonly TtsVoiceEntry[]): VoiceResolveResult {
  const q = input.trim();
  if (!q) return { ok: false, reason: 'not_found' };
  const ql = q.toLowerCase();

  const exactId = catalog.find((e) => e.id.toLowerCase() === ql);
  if (exactId) return { ok: true, voiceId: exactId.id, entry: exactId };

  const exactName = catalog.filter((e) => e.name.toLowerCase() === ql);
  if (exactName.length === 1) return { ok: true, voiceId: exactName[0]!.id, entry: exactName[0] };
  if (exactName.length > 1) return { ok: false, reason: 'ambiguous', matches: exactName };

  const exactTag = catalog.filter((e) => e.tags.some((t) => t.toLowerCase() === ql));
  if (exactTag.length === 1) return { ok: true, voiceId: exactTag[0]!.id, entry: exactTag[0] };
  if (exactTag.length > 1) return { ok: false, reason: 'ambiguous', matches: exactTag };

  const subHits = catalog.filter(
    (e) =>
      e.name.toLowerCase().includes(ql)
      || e.tags.some((t) => t.toLowerCase().includes(ql))
      || e.description.toLowerCase().includes(ql),
  );
  if (subHits.length === 1) return { ok: true, voiceId: subHits[0]!.id, entry: subHits[0] };
  if (subHits.length > 1) return { ok: false, reason: 'ambiguous', matches: subHits };

  if (RAW_VOICE_ID_RE.test(q)) return { ok: true, voiceId: q };
  return { ok: false, reason: 'not_found' };
}

function formatVoiceLine(v: TtsVoiceEntry): string {
  const tags = v.tags.length > 0 ? v.tags.join(', ') : '-';
  return v.description
    ? `- ${v.name} | ${v.id} | ${tags} — ${v.description}`
    : `- ${v.name} | ${v.id} | ${tags}`;
}

function restoreTtsState(file: string): TtsState {
  return readState(file, (value) => {
    const raw = asRecord(value);
    const defaultVoiceId = field(
      raw,
      'defaultVoiceId',
      (v): v is string | undefined => v === undefined || typeof v === 'string',
      undefined,
    );
    const defaultSpeed = field(
      raw,
      'defaultSpeed',
      (v): v is number | undefined =>
        v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 2.0),
      undefined,
    );
    const targetsRaw = field(raw, 'targetVoices', (v): v is Record<string, unknown> => isRecord(v), {});
    const targetVoices: Record<string, TargetVoicePref> = {};
    for (const [k, v] of Object.entries(targetsRaw)) {
      if (!isRecord(v)) continue;
      const voiceId = typeof v.voiceId === 'string' ? v.voiceId.trim() : '';
      if (!voiceId) continue;
      const speed = typeof v.speed === 'number' && Number.isFinite(v.speed) && v.speed >= 0.5 && v.speed <= 2.0
        ? v.speed
        : undefined;
      const updatedAt = typeof v.updatedAt === 'number' && Number.isFinite(v.updatedAt) ? v.updatedAt : 0;
      targetVoices[k] = speed !== undefined ? { voiceId, speed, updatedAt } : { voiceId, updatedAt };
    }
    return {
      ...(defaultVoiceId?.trim() ? { defaultVoiceId: defaultVoiceId.trim() } : {}),
      ...(defaultSpeed !== undefined ? { defaultSpeed } : {}),
      targetVoices,
    };
  }) ?? { targetVoices: {} };
}

const zh = {
  env: (
    defaultVoice: string,
    defaultSpeed: number,
    targetLines: string[],
    catalogLines: string[],
  ) => [
    `你可以用 tts_speak 把文字合成为语音音频，拿到回执里的 log: 音频句柄后，再调用 qq_draft(to=..., voice=...) 与 qq_confirm(decision="send") 在 QQ 发送语音条。在 QQ 会话中调用 tts_speak 时请传入 target（与 qq_draft 的 to 一致，如 private:123456 或 group:987654），会自动使用为该会话记住的音色。`,
    `当用户提出音色要求（例如“我想要正太音”“换个御姐音”“以后都用大叔音说话”）时：先对照下方音色表（或调用 tts_list_voices）做语义匹配；选定后调用 tts_set_voice 记住偏好（针对当前会话传 target，要求以后所有会话都用则省略 target），再用 tts_speak 发语音。如果音色表里没有完全吻合的音色，请诚实说明最接近的备选，并提示可在设置「语音合成 -> 自定义音色表 (worlds.tts.voices)」补充火山引擎 V3 音色 ID。`,
    `当前全局默认音色: ${defaultVoice}（默认语速: ${defaultSpeed}）`,
    targetLines.length > 0 ? `已记住的会话音色:\n${targetLines.join('\n')}` : '已记住的会话音色: 无',
    `可用音色表:\n${catalogLines.join('\n')}`,
  ].join('\n'),
  empty: '[tts_speak 没执行] text 不能为空。',
  notConfigured: '[tts_speak 失败] 尚未配置火山引擎 API Key(worlds.tts.apiKey)。',
  badSpeed: '[tts_speak 没执行] speed 必须在 0.5 到 2.0 之间。',
  setBadSpeed: '[tts_set_voice 没执行] speed 必须在 0.5 到 2.0 之间。',
  voiceRequired: '[tts_set_voice 没执行] 请提供 voice（音色 ID、名称或标签），或传入 reset=true 重置。',
  voiceAmbiguous: (query: string, candidates: TtsVoiceEntry[]) =>
    `“${query}”匹配到多个候选音色，请改用更具体的名称或 voice_id：\n${candidates.map(formatVoiceLine).join('\n')}`,
  voiceNotFound: (query: string, catalog: readonly TtsVoiceEntry[]) =>
    `未在音色表中找到与“${query}”匹配的音色。请改用下方音色名称/voice_id，或在 worlds.tts.voices 中添加该音色：\n${catalog.map(formatVoiceLine).join('\n')}`,
  listHeader: (defaultVoice: string, defaultSpeed: number, targetLines: string[], catalogLines: string[]) => [
    `全局默认音色: ${defaultVoice}（语速: ${defaultSpeed}）`,
    targetLines.length > 0 ? `已记住的会话音色:\n${targetLines.join('\n')}` : '已记住的会话音色: 无',
    catalogLines.length > 0 ? `匹配到的音色:\n${catalogLines.join('\n')}` : '没有匹配到符合条件的音色。',
  ].join('\n'),
  targetReset: (target: string) => `已清除 ${target} 的专属音色记忆，后续将使用全局默认音色。`,
  globalReset: (voiceId: string) => `已重置全局默认音色为 ${voiceId}。`,
  targetSet: (target: string, voiceLabel: string, speed?: number) =>
    `已记住 ${target} 的音色为 ${voiceLabel}${speed !== undefined ? `（语速 ${speed}）` : ''}，后续对该会话调用 tts_speak(target="${target}") 时将默认使用该音色。`,
  globalSet: (voiceLabel: string, speed?: number) =>
    `已记住全局默认音色为 ${voiceLabel}${speed !== undefined ? `（语速 ${speed}）` : ''}，后续未指定音色时将默认使用该音色。`,
  failed: (why: string) => `[tts_speak 失败] ${why}`,
  synthesized: (voiceId: string, bytesLen: number) =>
    `语音已合成(音色: ${voiceId}, ${bytesLen} 字节),请使用下方附件的 log: 句柄调用 qq_draft(voice=...) 发送。`,
};

const en = {
  env: (
    defaultVoice: string,
    defaultSpeed: number,
    targetLines: string[],
    catalogLines: string[],
  ) => [
    `You can synthesize speech with tts_speak to get a log: audio blob handle, then pass it to qq_draft(to=..., voice=...) and qq_confirm(decision="send") to send a QQ voice bar. When speaking in a QQ chat, pass target (same as qq_draft's to, e.g. private:123456 or group:987654) so its remembered voice applies automatically.`,
    `When a user asks for a specific voice style (e.g. a young boy voice, mature female voice, or deep male voice): match semantically against the voice catalog below (or call tts_list_voices), call tts_set_voice to persist their preference (pass target for one chat, or omit target for the global default), then call tts_speak. If no listed voice matches closely, state the closest options and mention adding a Volcengine V3 voice_id in worlds.tts.voices.`,
    `Global default voice: ${defaultVoice} (default speed: ${defaultSpeed})`,
    targetLines.length > 0 ? `Remembered per-target voices:\n${targetLines.join('\n')}` : 'Remembered per-target voices: none',
    `Available voice catalog:\n${catalogLines.join('\n')}`,
  ].join('\n'),
  empty: '[tts_speak skipped] text cannot be empty.',
  notConfigured: '[tts_speak failed] Volcengine API Key is not configured (worlds.tts.apiKey).',
  badSpeed: '[tts_speak skipped] speed must be between 0.5 and 2.0.',
  setBadSpeed: '[tts_set_voice skipped] speed must be between 0.5 and 2.0.',
  voiceRequired: '[tts_set_voice skipped] Provide voice (voice_id, name, or tag), or pass reset=true.',
  voiceAmbiguous: (query: string, candidates: TtsVoiceEntry[]) =>
    `"${query}" matched multiple voices; pick a specific name or voice_id:\n${candidates.map(formatVoiceLine).join('\n')}`,
  voiceNotFound: (query: string, catalog: readonly TtsVoiceEntry[]) =>
    `No voice matched "${query}". Pick a voice name/id below or add it in worlds.tts.voices:\n${catalog.map(formatVoiceLine).join('\n')}`,
  listHeader: (defaultVoice: string, defaultSpeed: number, targetLines: string[], catalogLines: string[]) => [
    `Global default voice: ${defaultVoice} (speed: ${defaultSpeed})`,
    targetLines.length > 0 ? `Remembered per-target voices:\n${targetLines.join('\n')}` : 'Remembered per-target voices: none',
    catalogLines.length > 0 ? `Matching voices:\n${catalogLines.join('\n')}` : 'No matching voices found.',
  ].join('\n'),
  targetReset: (target: string) => `Cleared the remembered voice for ${target}; future speech will use the global default.`,
  globalReset: (voiceId: string) => `Reset global default voice to ${voiceId}.`,
  targetSet: (target: string, voiceLabel: string, speed?: number) =>
    `Remembered voice ${voiceLabel}${speed !== undefined ? ` (speed ${speed})` : ''} for ${target}. Future tts_speak(target="${target}") calls will use it by default.`,
  globalSet: (voiceLabel: string, speed?: number) =>
    `Remembered global default voice ${voiceLabel}${speed !== undefined ? ` (speed ${speed})` : ''}. Future speech without an explicit override will use it.`,
  failed: (why: string) => `[tts_speak failed] ${why}`,
  synthesized: (voiceId: string, bytesLen: number) =>
    `Speech synthesized (voice: ${voiceId}, ${bytesLen} bytes). Pass the attached log: handle to qq_draft(voice=...) to send it.`,
};

const copy = (lang: Language) => (modelLanguage(lang) === 'zh' ? zh : en);

export const TTS_TOOL_DECLS: Array<Omit<ToolDef, 'handler'>> = [
  {
    name: 'tts_speak',
    tags: ['write'],
    description:
      'Synthesizes speech audio from text using Volcengine Doubao TTS V3 streaming API and attaches it as a log: audio blob handle. '
      + 'Pass that handle as voice to qq_draft (without text, image or reply_to) to send a QQ voice bar.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to synthesize into speech.' },
        target: {
          type: 'string',
          description: 'Optional conversation target (e.g. private:123456 or group:987654) so its remembered voice preference applies automatically.',
        },
        voice_id: {
          type: 'string',
          description: 'Optional. Voice ID, voice name, or unique style tag to override the remembered/default voice for this call only.',
        },
        speed: {
          type: 'number',
          description: 'Optional. Speech speed between 0.5 and 2.0 (overrides remembered/default speed for this call only).',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'tts_list_voices',
    tags: ['read'],
    description:
      'Lists available Volcengine TTS voices (built-in and configured custom voices), the current global default voice, and remembered per-target voices. '
      + 'Optionally filter by keyword (style, gender, name, tag, or voice_id).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional filter keyword, e.g. 少年, 正太, 御姐, 大叔, 甜美, or a voice_id.',
        },
      },
    },
  },
  {
    name: 'tts_set_voice',
    tags: ['write'],
    description:
      'Sets and persists the default TTS voice (globally, or for a specific conversation target such as private:123456 or group:987654). '
      + 'Accepts a voice_id, voice name, or unique style tag from the catalog. Set reset=true to clear a target override or restore the global default.',
    parameters: {
      type: 'object',
      properties: {
        voice: {
          type: 'string',
          description: 'Voice ID, voice name, or unique style tag from tts_list_voices (required unless reset=true or updating only speed).',
        },
        target: {
          type: 'string',
          description: 'Optional conversation target (e.g. private:123456 or group:987654). Omit to set the global default voice.',
        },
        speed: {
          type: 'number',
          description: 'Optional speech speed between 0.5 and 2.0.',
        },
        reset: {
          type: 'boolean',
          description: 'Set true to clear the remembered voice for target, or reset the global default voice.',
        },
      },
    },
  },
];

function ttsConfigGroup(language: Language): ConfigGroup {
  const zhUi = language === 'zh' || language === 'zh-Hant';
  return {
    id: `world:${TTS_ID}`,
    owner: `world:${TTS_ID}`,
    schema: {
      type: 'object',
      title: zhUi ? '火山引擎语音合成 V3 (TTS)' : 'Volcengine Doubao TTS V3',
      description: zhUi
        ? '通过火山引擎豆包语音 V3 单向流式 HTTP 接口合成语音，供 QQ 等 World 发送语音条。'
        : 'Synthesizes speech via the Volcengine Doubao V3 HTTP streaming API for sending voice bars.',
      properties: {
        'worlds.tts.apiKey': {
          type: 'string',
          title: 'API Key',
          'x-hot': true,
          description: zhUi
            ? '火山引擎语音控制台获取的 API Key（用于 X-Api-Key 鉴权）。'
            : 'API Key from the Volcengine Speech console (X-Api-Key).',
        },
        'worlds.tts.voiceId': {
          type: 'string',
          title: zhUi ? '默认音色 (voice_id)' : 'Default voice_id',
          'x-hot': true,
          description: zhUi
            ? '音色 ID 或复刻音色 ID，例如 multi_female_tuanzi_v3_uranus_bigtts。'
            : 'Voice ID or cloned voice ID, e.g. multi_female_tuanzi_v3_uranus_bigtts.',
        },
        'worlds.tts.voices': {
          type: 'string',
          title: zhUi ? '自定义音色表' : 'Custom voices',
          'x-hot': true,
          description: zhUi
            ? '补充或覆盖可用音色（每行填写 voice_id | 名称 | 标签1,标签2 | 描述，或填写 JSON 数组）。'
            : 'Additional or overridden voices (one per line: voice_id | name | tag1,tag2 | description, or a JSON array).',
        },
        'worlds.tts.modelId': {
          type: 'string',
          title: zhUi ? '模型 ID (model_id)' : 'Model ID',
          'x-hot': true,
          description: zhUi ? '语音合成模型标识，默认 doubao-seed-tts-3.0。' : 'TTS model ID, default doubao-seed-tts-3.0.',
        },
        'worlds.tts.speed': {
          type: 'number',
          title: zhUi ? '默认语速' : 'Default speed',
          minimum: 0.5,
          maximum: 2.0,
          'x-hot': true,
          description: zhUi ? '语速倍率（0.5–2.0，1.0 为正常语速）。' : 'Speech speed multiplier (0.5–2.0, 1.0 normal).',
        },
        'worlds.tts.baseUrl': {
          type: 'string',
          title: zhUi ? '接口域名' : 'API Base URL',
          'x-hot': true,
          description: zhUi
            ? '火山引擎 V3 语音服务域名，默认 https://voice.cn-beijing.volces.com。'
            : 'Volcengine V3 Speech API base URL.',
        },
      },
    },
  };
}

interface V3StreamEvent {
  event?: string;
  audio?: string;
  data?: string;
  code?: number;
  message?: string;
}

/** Parses JSONL / SSE chunks from `/api/v3/text-to-speech/{voice_id}/streaming` into raw audio bytes. */
export function parseV3StreamingBody(raw: string): { bytes: Uint8Array } | { error: string } {
  const chunks: Buffer[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const jsonLine = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    if (!jsonLine || jsonLine === '[DONE]') continue;
    let ev: V3StreamEvent;
    try {
      ev = JSON.parse(jsonLine) as V3StreamEvent;
    } catch {
      continue;
    }
    if (ev.event === 'error' || (typeof ev.code === 'number' && ev.code !== 0)) {
      return { error: `${ev.message || 'Volcengine TTS V3 error'} (code=${ev.code ?? '?'})` };
    }
    const b64 = ev.event === 'audio' ? (ev.audio ?? ev.data) : (!ev.event && typeof ev.data === 'string' ? ev.data : undefined);
    if (b64) chunks.push(Buffer.from(b64, 'base64'));
  }
  if (chunks.length === 0) return { error: 'no audio chunks returned in V3 stream' };
  return { bytes: new Uint8Array(Buffer.concat(chunks)) };
}

export class TtsWorld implements World {
  readonly id = TTS_ID;
  private cfg: TtsConfigSection;
  private readonly deps: TtsDeps;
  private state: TtsState;

  constructor(cfg: TtsConfigSection, deps: TtsDeps) {
    this.cfg = cfg;
    this.deps = deps;
    this.state = deps.stateFile ? restoreTtsState(deps.stateFile) : { targetVoices: {} };
  }

  async start(_host: WorldHost): Promise<void> {}
  async stop(): Promise<void> {}

  tools(): ToolDef[] {
    return TTS_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args) => this.executeTool(decl.name, args),
    }));
  }

  private apiKey(): string {
    return (this.cfg.apiKey || process.env.VOLCENGINE_TTS_API_KEY || '').trim();
  }

  private voiceCatalog(): TtsVoiceEntry[] {
    const byId = new Map<string, TtsVoiceEntry>();
    for (const v of TTS_BUILTIN_VOICES) {
      byId.set(v.id.toLowerCase(), { ...v, tags: [...v.tags] });
    }
    for (const custom of parseCustomVoices(this.cfg.voices || '')) {
      const key = custom.id.toLowerCase();
      const existing = byId.get(key);
      if (existing) {
        byId.set(key, {
          id: custom.id,
          name: custom.name !== custom.id ? custom.name : existing.name,
          tags: custom.tags.length > 0 ? custom.tags : existing.tags,
          description: custom.description || existing.description,
        });
      } else {
        byId.set(key, custom);
      }
    }
    return [...byId.values()];
  }

  private activeDefaultVoiceId(): string {
    // Without a config persister (e.g. standalone stateFile usage), stateFile carries the saved default across restarts.
    if (!this.deps.persist && this.state.defaultVoiceId) return this.state.defaultVoiceId;
    return (this.cfg.voiceId || this.state.defaultVoiceId || TTS_DEFAULTS.voiceId).trim();
  }

  private activeDefaultSpeed(): number {
    if (!this.deps.persist && this.state.defaultSpeed !== undefined) return this.state.defaultSpeed;
    return Number.isFinite(this.cfg.speed) ? this.cfg.speed : (this.state.defaultSpeed ?? TTS_DEFAULTS.speed);
  }

  private saveState(): void {
    if (!this.deps.stateFile) return;
    writeState(this.deps.stateFile, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  private formatTargetLines(): string[] {
    return Object.entries(this.state.targetVoices).map(([target, pref]) => {
      const speedPart = pref.speed !== undefined ? ` (speed=${pref.speed})` : '';
      return `- ${target}: ${pref.voiceId}${speedPart}`;
    });
  }

  envPrompt(): string {
    const catalog = this.voiceCatalog();
    return copy(this.deps.language()).env(
      this.activeDefaultVoiceId(),
      this.activeDefaultSpeed(),
      this.formatTargetLines(),
      catalog.map(formatVoiceLine),
    );
  }

  envPromptVars(): Record<string, string> {
    return { 'tts.summary': this.envPrompt() };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const zhUi = language === 'zh' || language === 'zh-Hant';
    return {
      label: zhUi ? '语音合成' : 'TTS',
      promptDocs: [
        {
          key: 'worlds.tts.envPrompt',
          title: zhUi ? '语音合成环境提示词' : 'TTS Environment Prompt',
          description: zhUi
            ? '注入当前默认音色、各会话已记住的音色及可选音色表。'
            : 'Injects the default voice, remembered per-chat voices, and available voice catalog.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            {
              name: 'tts.summary',
              description: zhUi
                ? 'TTS 使用说明、当前默认音色、会话音色记忆与可用音色列表。'
                : 'TTS usage guide, active defaults, per-target voice memory, and voice catalog.',
              multiline: true,
            },
          ],
        },
      ],
      config: [ttsConfigGroup(language)],
    };
  }

  async executeTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    if (name === 'tts_list_voices') return this.handleListVoices(args);
    if (name === 'tts_set_voice') return this.handleSetVoice(args);
    if (name === 'tts_speak') return this.handleSpeak(args);
    return { text: `unknown tool: ${name}`, failed: true };
  }

  private handleListVoices(args: Record<string, unknown>): ToolOutcome {
    const t = copy(this.deps.language());
    const catalog = this.voiceCatalog();
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const filtered = query
      ? catalog.filter(
          (v) =>
            v.id.toLowerCase().includes(query)
            || v.name.toLowerCase().includes(query)
            || v.tags.some((tag) => tag.toLowerCase().includes(query))
            || v.description.toLowerCase().includes(query),
        )
      : catalog;
    return {
      text: t.listHeader(
        this.activeDefaultVoiceId(),
        this.activeDefaultSpeed(),
        this.formatTargetLines(),
        filtered.map(formatVoiceLine),
      ),
    };
  }

  private handleSetVoice(args: Record<string, unknown>): ToolOutcome {
    const t = copy(this.deps.language());
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const reset = args.reset === true;
    const rawVoice = typeof args.voice === 'string' ? args.voice.trim() : '';
    const hasSpeed = typeof args.speed === 'number' && Number.isFinite(args.speed);
    const speed = hasSpeed ? (args.speed as number) : undefined;
    if (speed !== undefined && (speed < 0.5 || speed > 2.0)) {
      return { text: t.setBadSpeed, failed: true };
    }

    if (reset) {
      if (target) {
        delete this.state.targetVoices[target];
        this.saveState();
        return { text: t.targetReset(target) };
      }
      this.cfg.voiceId = TTS_DEFAULTS.voiceId;
      this.cfg.speed = TTS_DEFAULTS.speed;
      delete this.state.defaultVoiceId;
      delete this.state.defaultSpeed;
      this.deps.persist?.({ voiceId: TTS_DEFAULTS.voiceId, speed: TTS_DEFAULTS.speed });
      this.saveState();
      return { text: t.globalReset(TTS_DEFAULTS.voiceId) };
    }

    const catalog = this.voiceCatalog();
    let resolvedVoiceId: string | undefined;
    let resolvedLabel: string | undefined;

    if (rawVoice) {
      const resolved = resolveVoice(rawVoice, catalog);
      if (!resolved.ok) {
        return {
          text: resolved.reason === 'ambiguous'
            ? t.voiceAmbiguous(rawVoice, resolved.matches)
            : t.voiceNotFound(rawVoice, catalog),
          failed: true,
        };
      }
      resolvedVoiceId = resolved.voiceId;
      resolvedLabel = resolved.entry ? `${resolved.entry.name} (${resolved.voiceId})` : resolved.voiceId;
    } else if (speed === undefined) {
      return { text: t.voiceRequired, failed: true };
    }

    const nowMs = (this.deps.now ?? Date.now)();
    if (target) {
      const existing = this.state.targetVoices[target];
      const nextVoiceId = resolvedVoiceId ?? existing?.voiceId;
      if (!nextVoiceId) return { text: t.voiceRequired, failed: true };
      const nextSpeed = speed ?? existing?.speed;
      this.state.targetVoices[target] = nextSpeed !== undefined
        ? { voiceId: nextVoiceId, speed: nextSpeed, updatedAt: nowMs }
        : { voiceId: nextVoiceId, updatedAt: nowMs };
      this.saveState();
      return { text: t.targetSet(target, resolvedLabel ?? nextVoiceId, speed) };
    }

    const nextGlobalVoice = resolvedVoiceId ?? this.activeDefaultVoiceId();
    this.cfg.voiceId = nextGlobalVoice;
    this.state.defaultVoiceId = nextGlobalVoice;
    if (speed !== undefined) {
      this.cfg.speed = speed;
      this.state.defaultSpeed = speed;
      this.deps.persist?.({ voiceId: nextGlobalVoice, speed });
    } else {
      this.deps.persist?.({ voiceId: nextGlobalVoice });
    }
    this.saveState();
    return { text: t.globalSet(resolvedLabel ?? nextGlobalVoice, speed) };
  }

  private async handleSpeak(args: Record<string, unknown>): Promise<ToolOutcome> {
    const t = copy(this.deps.language());

    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text) return { text: t.empty, failed: true };

    const apiKey = this.apiKey();
    if (!apiKey) return { text: t.notConfigured, failed: true };

    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const targetPref = target ? this.state.targetVoices[target] : undefined;
    const rawVoiceOverride = typeof args.voice_id === 'string' ? args.voice_id.trim() : '';

    let voiceId: string;
    if (rawVoiceOverride) {
      const catalog = this.voiceCatalog();
      const resolved = resolveVoice(rawVoiceOverride, catalog);
      if (!resolved.ok) {
        return {
          text: resolved.reason === 'ambiguous'
            ? t.voiceAmbiguous(rawVoiceOverride, resolved.matches)
            : t.voiceNotFound(rawVoiceOverride, catalog),
          failed: true,
        };
      }
      voiceId = resolved.voiceId;
    } else {
      voiceId = targetPref?.voiceId ?? this.activeDefaultVoiceId();
    }

    const speed = typeof args.speed === 'number' && Number.isFinite(args.speed)
      ? args.speed
      : (targetPref?.speed ?? this.activeDefaultSpeed());
    if (speed < 0.5 || speed > 2.0) return { text: t.badSpeed, failed: true };

    const baseUrl = (this.cfg.baseUrl || TTS_DEFAULTS.baseUrl).trim().replace(/\/+$/, '');
    const modelId = (this.cfg.modelId || TTS_DEFAULTS.modelId).trim();
    const url = `${baseUrl}/api/v3/text-to-speech/${encodeURIComponent(voiceId)}/streaming`;
    const reqId = (this.deps.reqId ?? randomUUID)();
    const doFetch = this.deps.fetchFn ?? fetch;

    const payload = {
      model_id: modelId,
      text,
      speed,
      enable_subtitle: false,
    };

    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': apiKey,
          'X-Request-Id': reqId,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      });
      const raw = await res.text();
      if (!res.ok) return { text: t.failed(`HTTP ${res.status}: ${raw.slice(0, 160)}`), failed: true };

      const parsed = parseV3StreamingBody(raw);
      if ('error' in parsed) return { text: t.failed(parsed.error), failed: true };

      return {
        text: t.synthesized(voiceId, parsed.bytes.byteLength),
        blobs: [{
          bytes: parsed.bytes,
          mime: 'audio/mpeg',
          name: 'tts.mp3',
          fallbackText: `语音: ${text.slice(0, 40)}`,
        }],
      };
    } catch (err) {
      return { text: t.failed(err instanceof Error ? err.message : String(err)), failed: true };
    }
  }
}

export function ttsDefinition(opts: {
  language: () => Language;
  stateFile?: string;
}): WorldDefinition<TtsConfigSection> {
  return {
    id: TTS_ID,
    label: '语音合成',
    defaults: () => ({ ...TTS_DEFAULTS }),
    create: (ctx) =>
      new TtsWorld(ctx.cfg, {
        language: opts.language,
        stateFile: opts.stateFile,
        persist: (patch) => ctx.persist(patch),
      }),
    describe: {
      tools: describeTools(TTS_TOOL_DECLS, {
        tts_speak: {
          zh: '调用火山引擎豆包语音 V3 流式接口合成文字为音频,返回可用于 qq_draft(voice=...) 的 log: 音频句柄。',
          en: 'Synthesizes speech audio from text via Volcengine Doubao TTS V3 streaming API and returns a log: audio blob handle for qq_draft(voice=...).',
        },
        tts_list_voices: {
          zh: '列出可用的内置与自定义音色表、当前全局默认音色以及各会话已记住的音色。',
          en: 'Lists built-in and custom voices, the global default voice, and remembered per-target voices.',
        },
        tts_set_voice: {
          zh: '按名称、标签或 voice_id 切换并持久化全局或指定会话的默认音色。',
          en: 'Sets and persists the global or per-target default voice by name, style tag, or voice_id.',
        },
      }),
      events: [],
    },
  };
}
