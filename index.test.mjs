import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from './index.mjs';

const spec = plugin({ webProvider: options => options });
const account = { profileId: 'test' };
const response = data => ({ ok: true, text: () => JSON.stringify(data) });
const request = { kind: 'generate', model: 'grok-imagine-image', account, body: { prompt: 'sunset' } };

test('Imagine 图片和视频模型使用相同的账号权限', async () => {
  for (const enabled of [false, true]) {
    const models = enabled ? ['grok-3', 'imagine'] : ['grok-3'];
    const rows = await spec.discoverModels({ webFetch: async () => response({ models }) }, account);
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
    if (ws.rateLimited) assert.match(result.body.error, /usage_pool_exhausted.*对话/);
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
      assert.deepEqual(payload.toolOverrides, { videoGen: true });
      assert.equal(payload.enableImageGeneration, false);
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
