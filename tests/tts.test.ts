import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseCustomVoices,
  parseV3StreamingBody,
  resolveVoice,
  TTS_BUILTIN_VOICES,
  TTS_DEFAULTS,
  TtsWorld,
} from '../core/tts.ts';

const tempDirs: string[] = [];

function makeTempStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coopanion-tts-'));
  tempDirs.push(dir);
  return join(dir, 'tts.json');
}

function makeFakeFetch(seenUrls: string[], seenBodies: Array<Record<string, unknown>>): typeof fetch {
  const streamBody = [
    JSON.stringify({ event: 'audio', audio: Buffer.from([0x49, 0x44, 0x33]).toString('base64') }),
    JSON.stringify({ event: 'final', code: 0, message: 'success' }),
  ].join('\n');

  return (async (url, init) => {
    seenUrls.push(String(url));
    seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(streamBody, { status: 200 });
  }) as typeof fetch;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TtsWorld (Volcengine V3 streaming)', () => {
  it('calls /api/v3/text-to-speech/{voice_id}/streaming with X-Api-Key and concatenates audio chunks', async () => {
    const part1 = Uint8Array.from([0x49, 0x44, 0x33]);
    const part2 = Uint8Array.from([0x01, 0x02, 0x03]);
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> | undefined;

    const streamBody = [
      JSON.stringify({ event: 'audio', audio: Buffer.from(part1).toString('base64') }),
      JSON.stringify({ event: 'audio', audio: Buffer.from(part2).toString('base64') }),
      JSON.stringify({ event: 'final', code: 0, message: 'success' }),
    ].join('\n');

    const world = new TtsWorld(
      { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret' },
      {
        language: () => 'zh',
        reqId: () => 'req-v3-1',
        fetchFn: (async (url, init) => {
          seenUrl = String(url);
          seenHeaders = init?.headers as Record<string, string>;
          seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(streamBody, { status: 200 });
        }) as typeof fetch,
      },
    );

    const out = await world.executeTool('tts_speak', {
      text: '你好呀',
      voice_id: 'custom_voice_3',
      speed: 1.2,
    });

    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('custom_voice_3');
    expect(out.text).toContain('6 字节');
    expect(out.blobs).toHaveLength(1);
    const blob = out.blobs![0]!;
    expect('bytes' in blob && blob.bytes).toEqual(Uint8Array.from([0x49, 0x44, 0x33, 0x01, 0x02, 0x03]));
    expect('mime' in blob && blob.mime).toBe('audio/mpeg');

    expect(seenUrl).toBe(`${TTS_DEFAULTS.baseUrl}/api/v3/text-to-speech/custom_voice_3/streaming`);
    expect(seenHeaders['X-Api-Key']).toBe('ak-v3-secret');
    expect(seenHeaders['X-Request-Id']).toBe('req-v3-1');
    expect(seenBody).toEqual({
      model_id: TTS_DEFAULTS.modelId,
      text: '你好呀',
      speed: 1.2,
      enable_subtitle: false,
    });
  });

  it('rejects missing apiKey, empty text, and out-of-range speed', async () => {
    const unconfigured = new TtsWorld({ ...TTS_DEFAULTS }, { language: () => 'zh' });
    expect(unconfigured.envPrompt()).toContain('tts_speak');
    expect((await unconfigured.executeTool('tts_speak', { text: 'hello' })).failed).toBe(true);

    const configured = new TtsWorld(
      { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret' },
      { language: () => 'en' },
    );
    expect(configured.envPrompt()).toContain('tts_speak');
    expect((await configured.executeTool('tts_speak', { text: '   ' })).failed).toBe(true);
    expect((await configured.executeTool('tts_speak', { text: 'hi', speed: 3.0 })).failed).toBe(true);
  });

  it('parses SSE data: prefix and reports V3 stream error events', () => {
    const ok = parseV3StreamingBody(
      `data: ${JSON.stringify({ event: 'audio', audio: Buffer.from([1, 2]).toString('base64') })}\n`
      + `data: [DONE]\n`,
    );
    expect('bytes' in ok && ok.bytes).toEqual(Uint8Array.from([1, 2]));

    const err = parseV3StreamingBody(
      JSON.stringify({ event: 'error', code: 4001, message: 'invalid voice_id' }),
    );
    expect('error' in err && err.error).toContain('invalid voice_id');
    expect('error' in err && err.error).toContain('4001');
  });

  it('lists built-in and custom voices (line and JSON formats) and filters by query', async () => {
    const lineVoices = [
      '# comment line',
      'custom_zhengtai_v3 | 糖豆 | 正太音,男童 | 清脆可爱的正太音',
      'multi_male_m191_v3_uranus_bigtts | 云舟大叔 | 大叔,低沉 | 覆盖内置描述',
    ].join('\n');

    const worldLine = new TtsWorld(
      { ...TTS_DEFAULTS, voices: lineVoices },
      { language: () => 'zh' },
    );

    const allOut = await worldLine.executeTool('tts_list_voices', {});
    expect(allOut.failed).toBeUndefined();
    expect(allOut.text).toContain('custom_zhengtai_v3');
    expect(allOut.text).toContain('糖豆');
    expect(allOut.text).toContain('云舟大叔');
    expect(allOut.text).toContain('覆盖内置描述');
    expect(allOut.text).toContain(TTS_DEFAULTS.voiceId);

    const filtered = await worldLine.executeTool('tts_list_voices', { query: '正太音' });
    expect(filtered.failed).toBeUndefined();
    expect(filtered.text).toContain('custom_zhengtai_v3');
    expect(filtered.text).not.toContain('云舟大叔');

    const jsonParsed = parseCustomVoices(JSON.stringify([
      { id: 'json_voice_1', name: '雪糕', tags: ['萝莉音', '甜美'], description: 'JSON 格式自定义音色' },
      { id: '' },
    ]));
    expect(jsonParsed).toEqual([
      { id: 'json_voice_1', name: '雪糕', tags: ['萝莉音', '甜美'], description: 'JSON 格式自定义音色' },
    ]);
  });

  it('resolves voices by id, name, unique tag, raw voice_id, and rejects ambiguous or unknown phrases', async () => {
    const custom = parseCustomVoices('custom_zhengtai_v3 | 糖豆 | 正太音,男童 | 专属正太声线');
    const catalog = [...TTS_BUILTIN_VOICES, ...custom];

    expect(resolveVoice('multi_female_tuanzi_v3_uranus_bigtts', catalog)).toMatchObject({
      ok: true,
      voiceId: 'multi_female_tuanzi_v3_uranus_bigtts',
    });
    expect(resolveVoice('糖豆', catalog)).toMatchObject({ ok: true, voiceId: 'custom_zhengtai_v3' });
    expect(resolveVoice('正太音', catalog)).toMatchObject({ ok: true, voiceId: 'custom_zhengtai_v3' });
    expect(resolveVoice('御姐', catalog)).toMatchObject({
      ok: true,
      voiceId: 'multi_female_wenrouzhishijieshuonv_v3_uranus_bigtts',
    });
    expect(resolveVoice('大叔', catalog)).toMatchObject({
      ok: true,
      voiceId: 'multi_male_m191_v3_uranus_bigtts',
    });
    expect(resolveVoice('正太感', catalog)).toMatchObject({
      ok: true,
      voiceId: 'multi_male_taocheng_v3_uranus_bigtts',
    });
    expect(resolveVoice('cloned_user_voice_99', catalog)).toEqual({
      ok: true,
      voiceId: 'cloned_user_voice_99',
    });

    const ambiguous = resolveVoice('女声', catalog);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok && ambiguous.reason === 'ambiguous') {
      expect(ambiguous.matches.length).toBeGreaterThan(1);
    }

    expect(resolveVoice('外星人电音', catalog)).toEqual({ ok: false, reason: 'not_found' });

    let fetchCalls = 0;
    const world = new TtsWorld(
      { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret', voices: 'custom_zhengtai_v3 | 糖豆 | 正太音 | 专属正太声线' },
      {
        language: () => 'zh',
        fetchFn: (async () => {
          fetchCalls += 1;
          return new Response('', { status: 200 });
        }) as typeof fetch,
      },
    );

    const ambigRes = await world.executeTool('tts_set_voice', { voice: '女声' });
    expect(ambigRes.failed).toBe(true);
    expect(ambigRes.text).toContain('候选音色');

    const badRes = await world.executeTool('tts_set_voice', { voice: '外星人电音' });
    expect(badRes.failed).toBe(true);
    expect(badRes.text).toContain('未在音色表中找到');
    expect(fetchCalls).toBe(0);
  });

  it('remembers per-target voice preferences across instances and supports reset', async () => {
    const stateFile = makeTempStateFile();
    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const first = new TtsWorld(
      { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret', voices: 'custom_zhengtai_v3 | 糖豆 | 正太音 | 专属正太声线' },
      {
        language: () => 'zh',
        stateFile,
        now: () => 1_700_000_000_000,
        fetchFn: makeFakeFetch(seenUrls, seenBodies),
      },
    );

    const setOut = await first.executeTool('tts_set_voice', {
      voice: '正太音',
      target: 'private:1001',
      speed: 1.1,
    });
    expect(setOut.failed).toBeUndefined();
    expect(setOut.text).toContain('private:1001');
    expect(setOut.text).toContain('custom_zhengtai_v3');

    const reloaded = new TtsWorld(
      { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret' },
      {
        language: () => 'zh',
        stateFile,
        fetchFn: makeFakeFetch(seenUrls, seenBodies),
      },
    );

    const speakTarget1 = await reloaded.executeTool('tts_speak', {
      text: '你好呀',
      target: 'private:1001',
    });
    expect(speakTarget1.failed).toBeUndefined();
    expect(seenUrls[0]).toBe(`${TTS_DEFAULTS.baseUrl}/api/v3/text-to-speech/custom_zhengtai_v3/streaming`);
    expect(seenBodies[0]?.speed).toBe(1.1);

    const speakTarget2 = await reloaded.executeTool('tts_speak', {
      text: '另一个会话',
      target: 'private:2002',
    });
    expect(speakTarget2.failed).toBeUndefined();
    expect(seenUrls[1]).toBe(`${TTS_DEFAULTS.baseUrl}/api/v3/text-to-speech/${TTS_DEFAULTS.voiceId}/streaming`);
    expect(seenBodies[1]?.speed).toBe(TTS_DEFAULTS.speed);

    const resetOut = await reloaded.executeTool('tts_set_voice', {
      target: 'private:1001',
      reset: true,
    });
    expect(resetOut.failed).toBeUndefined();

    const speakAfterReset = await reloaded.executeTool('tts_speak', {
      text: '重置后',
      target: 'private:1001',
    });
    expect(speakAfterReset.failed).toBeUndefined();
    expect(seenUrls[2]).toBe(`${TTS_DEFAULTS.baseUrl}/api/v3/text-to-speech/${TTS_DEFAULTS.voiceId}/streaming`);
  });

  it('remembers global default voice and speed via persist and stateFile across restart', async () => {
    const stateFile = makeTempStateFile();
    const persisted: Array<Record<string, unknown>> = [];
    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const cfg = { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret' };
    const world = new TtsWorld(cfg, {
      language: () => 'zh',
      stateFile,
      persist: (patch) => persisted.push({ ...patch }),
      fetchFn: makeFakeFetch(seenUrls, seenBodies),
    });

    const setOut = await world.executeTool('tts_set_voice', {
      voice: '大叔',
      speed: 1.15,
    });
    expect(setOut.failed).toBeUndefined();
    expect(cfg.voiceId).toBe('multi_male_m191_v3_uranus_bigtts');
    expect(cfg.speed).toBe(1.15);
    expect(persisted).toEqual([{ voiceId: 'multi_male_m191_v3_uranus_bigtts', speed: 1.15 }]);

    // Even when restarted with default cfg (no persist hook), stateFile preserves the saved global default
    const restarted = new TtsWorld(
      { ...TTS_DEFAULTS, apiKey: 'ak-v3-secret' },
      {
        language: () => 'zh',
        stateFile,
        fetchFn: makeFakeFetch(seenUrls, seenBodies),
      },
    );
    const speakOut = await restarted.executeTool('tts_speak', { text: '以后都用这个音色' });
    expect(speakOut.failed).toBeUndefined();
    expect(seenUrls[0]).toBe(`${TTS_DEFAULTS.baseUrl}/api/v3/text-to-speech/multi_male_m191_v3_uranus_bigtts/streaming`);
    expect(seenBodies[0]?.speed).toBe(1.15);
  });

  it('wires promptDocs (role=envPrompt) and renders default voice, target memory, and catalog via Cortico', async () => {
    const stateFile = makeTempStateFile();
    const world = new TtsWorld(
      { ...TTS_DEFAULTS, voices: 'custom_zhengtai_v3 | 糖豆 | 正太音 | 专属正太声线' },
      { language: () => 'zh', stateFile },
    );

    await world.executeTool('tts_set_voice', { voice: '正太音', target: 'group:8888' });

    const decl = world.webUi('zh');
    expect(decl.promptDocs).toHaveLength(1);
    expect(decl.promptDocs![0]?.role).toBe('envPrompt');

    const rendered = await renderWorldEnvPrompt(world);
    expect(rendered.sourceKey).toBe('worlds.tts.envPrompt');
    expect(rendered.text).toContain(TTS_DEFAULTS.voiceId);
    expect(rendered.text).toContain('group:8888: custom_zhengtai_v3');
    expect(rendered.text).toContain('custom_zhengtai_v3');
    expect(rendered.text).toContain('糖豆');
    expect(rendered.text).toContain('tts_set_voice');
  });
});
