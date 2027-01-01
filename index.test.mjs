import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import plugin from './index.mjs';

const spec = plugin({ webProvider: options => options });
const account = { profileId: 'test' };
const response = data => ({ ok: true, text: () => JSON.stringify(data) });
const request = { kind: 'generate', model: 'grok-imagine-image', account, body: { prompt: 'sunset' } };

test('Imagine 图片和视频模型使用相同的账号权限', async () => {
  for (const enabled of [false, true]) {
    const models = enabled ? ['grok-3', 'imagine'] : ['grok-3'];
    const rows = await spec.discoverModels({ webFetch: async () => response({ models }) }, account);
    assert.ok(rows.every(row => ['text', 'image', 'video'].includes(row.category)));
    for (const category of ['image', 'video']) {
      assert.equal(rows.some(row => row.id === 'grok-imagine-' + category && row.category === category), enabled);
    }
  }
});

const limited = { rateLimited: true, errCode: 'usage_pool_exhausted' };
test('Imagine 限流或空结果均回退到对话生图', async () => {
  for (const ws of [limited, { images: [] }]) {
    const result = await spec.execute({
      webEval: async () => ws,
      webFetch: async (pid, url, options) => {
        assert.equal(url, 'https://grok.com/rest/app-chat/conversations/new');
        assert.equal(JSON.parse(options.body).enableImageGeneration, true);
        return response({ result: { response: { modelResponse: { generatedImageUrls: ['image.png'] } } } });
      },
    }, request);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.images, ['https://assets.grok.com/image.png']);
  }
});

test('对话未出图时保留 Imagine 限流原因，普通空结果返回 502', async () => {
  for (const ws of [limited, {}]) {
    const result = await spec.execute({ webEval: async () => ws, webFetch: async () => response({ token: 'no image' }) }, request);
    assert.equal(result.status, ws.rateLimited ? 429 : 502);
    if (ws.rateLimited) assert.deepEqual(result, {
      status: 429, retryable: true, cooldownScope: 'model', retryAfterMs: 300000,
      body: { code: 'RATE_LIMITED', retryable: true, error: 'Grok Imagine 媒体额度已达上限（usage_pool_exhausted），将自动切换下一个可用账号' },
    });
  }
});

test('Imagine 成功时不重复请求对话接口', async () => {
  const result = await spec.execute({ webEval: async () => ({ images: ['https://assets.grok.com/a.png'] }) }, request);
  assert.equal(result.status, 200);
});

test('视频模型跳过生图，解析流式视频与最终附件', async () => {
  let wsCalls = 0;
  const result = await spec.execute({
    webEval: async () => { wsCalls++; },
    webFetch: async (pid, url, options) => {
      const payload = JSON.parse(options.body);
      assert.deepEqual(payload, {
        modelName: 'imagine-video-gen',
        message: 'sunset --mode=custom',
        enableImageStreaming: true,
        enableSideBySide: true,
        sendFinalMetadata: true,
        responseMetadata: { experiments: [], modelConfigOverride: { modelMap: {} } },
        mediaGenInput: { textToVideo: {
          prompt: 'sunset', aspectRatio: '1:1', duration: 6, resolutionName: '480p',
        } },
        kind: 'CONVERSATION_KIND_IMAGINE',
      });
      const events = [
        { streamingVideoGenerationResponse: { videoUrl: '/a.mp4' } },
        { modelResponse: { fileAttachmentsMetadataFinal: [{ fileUri: '/a.mp4' }, { url: 'b.webm?token=1' }] } },
        { fileAttachmentsMetadataFinal: [{ url: 'c.mp4' }] },
      ];
      return { ok: true, text: () => events.map(response => JSON.stringify({ result: { response } })).join('\n') };
    },
  }, { ...request, model: 'grok-imagine-video' });
  assert.equal(wsCalls, 0);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.videos, ['a.mp4', 'b.webm?token=1', 'c.mp4'].map(path => 'https://assets.grok.com/' + path));
  assert.deepEqual(result.body.data, result.body.videos.map(url => ({ url })));
});

test('视频自定义画幅、分辨率和时长边界', async () => {
  for (const [duration, expected] of [[-2, 1], [20, 15], ['8', 8], ['bad', 6]]) {
    const body = { prompt: 'rain', aspect_ratio: '9:16', resolution: '720p', duration };
    await spec.execute({
      webFetch: async (pid, url, options) => {
        assert.deepEqual(JSON.parse(options.body).mediaGenInput.textToVideo, {
          prompt: 'rain', aspectRatio: '9:16', resolutionName: '720p', duration: expected,
        });
        return response({ streamingVideoGenerationResponse: { videoUrl: '/rain.mp4' } });
      },
    }, { ...request, kind: 'video', body });
  }
});

test('Imagine 先 reset 再发送带独立请求 ID 和完整属性的生成消息', async () => {
  const ids = new Set();
  for (const suffix of ['', '-lite', '-quality', '-2.0', '-edit']) {
    const sent = [];
    class WebSocket {
      constructor(url) {
        assert.equal(url, 'wss://grok.com/ws/imagine/listen');
        this.closed = false;
        queueMicrotask(() => {
          this.onopen();
          if (!this.closed) this.onmessage({ data: JSON.stringify({ type: 'image', url: '/a.png' }) });
          if (!this.closed) this.onclose();
        });
      }
      send(data) { sent.push(JSON.parse(data)); }
      close() { this.closed = true; }
    }
    const body = suffix ? { prompt: 'sunset', n: 2, aspect_ratio: '3:2' } : request.body;
    const result = await spec.execute({
      webEval: async (pid, url, script) => runInNewContext(script, { WebSocket, setTimeout, clearTimeout }),
    }, { ...request, model: request.model + suffix, body });
    assert.equal(result.status, 200);
    assert.equal(sent.length, 2);
    for (const msg of sent) {
      assert.equal(msg.type, 'conversation.item.create');
      assert.ok(Number.isInteger(msg.timestamp));
      assert.equal(msg.item.type, 'message');
    }
    assert.deepEqual(sent[0].item.content, [{ type: 'reset' }]);
    const requestId = sent[1].item.content[0].requestId;
    assert.match(requestId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i);
    assert.ok(!ids.has(requestId));
    ids.add(requestId);
    assert.deepEqual(sent[1].item.content, [{
      requestId, type: 'input_text', text: 'sunset',
      properties: {
        section_count: 0, is_kids_mode: false, enable_nsfw: false, skip_upsampler: false,
        enable_side_by_side: true, is_initial: false, aspect_ratio: suffix ? '3:2' : '1:1',
        enable_pro: suffix === '-quality' || suffix === '-2.0', num_generations: suffix ? 2 : 1,
      },
    }]);
  }
});

test('Imagine 同一张图的占位地址和内联数据只计一次，优先返回内联图', async () => {
  const a = '/9j/' + 'A'.repeat(256);
  const b = 'data:image/jpeg;base64,/9j/' + 'B'.repeat(256);
  const first = { type: 'image', url: '/a.png', blob: a };
  const inlineA = 'data:image/jpeg;base64,' + a;
  for (const [n, events, expected] of [
    [1, [first], [inlineA]],
    [1, [{ type: 'image', url: '/a.png' }, first], [inlineA]],
    [1, [{ type: 'image', url: '/a.png' }], ['https://assets.grok.com/a.png']],
    [1, [{ type: 'image', url: '/a.png', blob: 'invalid'.repeat(50) }], ['https://assets.grok.com/a.png']],
    [2, [first, first, { type: 'image', url: '/b.png', image: b }], [inlineA, b]],
    [2, [{ url: '/a.png' }, first, { type: 'image', url: '/b.png' }], [inlineA, 'https://assets.grok.com/b.png']],
    [2, [{ type: 'image', url: '/a.png' }, { type: 'image', url: '/b.png' }], ['https://assets.grok.com/a.png', 'https://assets.grok.com/b.png']],
    [2, [
      { type: 'image', url: '/a.png' },
      { type: 'image', url: '/b.png' },
      { type: 'image', url: '/a.png', blob: a },
      { type: 'image', url: '/b.png', image: b },
    ], [inlineA, b]],
  ]) {
    class WebSocket {
      constructor() {
        this.closed = false;
        queueMicrotask(() => {
          this.onopen();
          for (const event of events) {
            if (this.closed) break;
            this.onmessage({ data: JSON.stringify(event) });
          }
          if (!this.closed) this.onclose();
        });
      }
      send() {}
      close() { this.closed = true; }
    }
    const result = await spec.execute({
      webEval: async (pid, url, script) => runInNewContext(script, { WebSocket, setTimeout, clearTimeout }),
    }, { ...request, model: 'grok-imagine-image-lite', body: { prompt: 'sunset', n } });
    assert.equal(result.status, 200);
    assert.deepEqual(Array.from(result.body.images), expected);
    assert.deepEqual(Array.from(result.body.data, item => item.url), expected);
  }
});

test('回退启用生图工具，补全流式图片地址并去重', async () => {
  for (const prompt of ['sunset', '画面中的猫', '画一只猫']) {
    const result = await spec.execute({
      webEval: async () => limited,
      webFetch: async (pid, url, options) => {
        const payload = JSON.parse(options.body);
        assert.equal(payload.enableImageStreaming, true);
        assert.equal(payload.enableImageGeneration, true);
        assert.equal(payload.imageGenerationCount, 2);
        assert.deepEqual(payload.toolOverrides, { imageGen: true });
        assert.equal(payload.message, prompt === '画一只猫' ? prompt : `Generate an image of: ${prompt}`);
        const events = [
          { streamingImageGenerationResponse: { imageUrl: '/a.png' } },
          { streamingImageGenerationResponse: { url: 'https://assets.grok.com/b.png' } },
          { streamingImageGenerationResponse: { url: 'b.png' } },
        ];
        return { ok: true, text: () => events.map(response => JSON.stringify({ result: { response } })).join('\n') };
      },
    }, { ...request, body: { prompt, n: 2 } });
    assert.deepEqual(result.body.images, ['https://assets.grok.com/a.png', 'https://assets.grok.com/b.png']);
  }
});

test('视频占位回复和显式限流只冷却当前模型', async () => {
  const video = { ...request, kind: 'video', model: 'grok-imagine-video' };
  const placeholder = { token: '  I generated a video with the prompt sunset' };
  for (const reply of [response(placeholder), response({ isRateLimited: true }), { ok: false, status: 429 }]) {
    assert.deepEqual(await spec.execute({ webFetch: async () => reply }, video), {
      status: 429, retryable: true, cooldownScope: 'model', retryAfterMs: 300000,
      body: { code: 'RATE_LIMITED', retryable: true, error: '当前账号 Grok 视频媒体额度受限，将自动切换下一个可用账号' },
    });
  }
  const success = { ...placeholder, streamingVideoGenerationResponse: { videoUrl: '/sun.mp4' } };
  assert.equal((await spec.execute({ webFetch: async () => response(success) }, video)).status, 200);
  assert.equal((await spec.execute({ webFetch: async () => response({ token: 'no video' }) }, video)).status, 502);
});

test('普通对话限流允许切换账号，冷却一分钟', async () => {
  const chat = { ...request, kind: 'chat', model: 'grok-3' };
  for (const reply of [response({ isRateLimited: true, token: 'Wait' }), { ok: false, status: 429 }, response({ error: 'quota' })]) {
    assert.deepEqual(await spec.execute({ webFetch: async () => reply }, chat), {
      status: 429, retryable: true, cooldownScope: 'model', retryAfterMs: 60000,
      body: { code: 'RATE_LIMITED', retryable: true, error: 'Grok 触发频率限制，将自动切换账号或稍后重试' },
    });
  }
});

test('清单声明的默认配置与执行行为一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('./prism-plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.fromEntries(manifest.configSchema.map(field => [field.key, field.default])), { defaultAspectRatio: '1:1', defaultImageCount: 1, defaultVideoDuration: '6', enableNsfw: false });
});

test('Imagine 使用独立配置，显式画幅、数量和 NSFW 开关优先', async () => {
  const cfg = { defaultAspectRatio: '9:16', defaultImageCount: 3, defaultVideoDuration: '10', enableNsfw: true };
  for (const [overrides, [ratio, n, nsfw]] of [
    [{}, ['9:16', 3, true]],
    [{ aspect_ratio: '4:3', n: 2, enable_nsfw: false }, ['4:3', 2, false]],
  ]) {
    let script;
    const result = await spec.execute({
      store: { read: key => { assert.equal(key, 'plugin-config/grok'); return cfg; } },
      webEval: async (_pid, _url, source) => {
        script = source;
        return { images: ['https://assets.grok.com/config.png'] };
      },
    }, { ...request, body: { ...request.body, ...overrides } });
    assert.equal(result.status, 200);
    assert.ok(script.includes(`aspect_ratio: "${ratio}"`));
    assert.ok(script.includes(`const want = ${n};`));
    assert.ok(script.includes(`enable_nsfw: ${nsfw}`));
  }
  let payload;
  await spec.execute({
    store: { read: () => cfg },
    webFetch: async (_pid, _url, options) => {
      payload = JSON.parse(options.body).mediaGenInput.textToVideo;
      return response({ streamingVideoGenerationResponse: { videoUrl: '/config.mp4' } });
    },
  }, { ...request, model: 'grok-imagine-video' });
  assert.equal(payload.aspectRatio, '9:16');
  assert.equal(payload.duration, 10);
});

test('配置优先读取 ctx.config.get，账号信息声明身份缺失提示', async () => {
  const info = await spec.readAccountInfo({
    webFetch: async (_pid, url) => url.endsWith('/rest/models')
      ? response({ models: ['grok-3'] })
      : response({ remainingQueries: 1, totalQueries: 2 }),
  }, account);
  assert.equal(info.identityMissingHint, '未识别当前 Grok 账号');
  let script;
  const result = await spec.execute({
    config: { get: () => ({ defaultAspectRatio: '16:9', defaultImageCount: 2, enableNsfw: true }) },
    store: { read: () => ({ defaultAspectRatio: '1:1', defaultImageCount: 1, enableNsfw: false }) },
    webEval: async (_pid, _url, source) => {
      script = source;
      return { images: ['https://assets.grok.com/from-config.png'] };
    },
  }, request);
  assert.equal(result.status, 200);
  assert.ok(script.includes('aspect_ratio: "16:9"'));
  assert.ok(script.includes('const want = 2;'));
  assert.ok(script.includes('enable_nsfw: true'));
});
