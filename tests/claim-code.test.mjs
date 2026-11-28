import assert from 'node:assert/strict';
import { test } from 'node:test';
import claimCode from '../api/claim-code.mjs';

const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
  'base64'
);
const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

function request(options = {}) {
  return new Request('https://qr-ledger.example/api/claim-code', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: image,
    ...options
  });
}

test('the function forwards DeepSeek response bytes and status unchanged', async t => {
  const originalKey = process.env.API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.API_KEY = 'test-key';
  t.after(() => {
    if (originalKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = originalKey;
    globalThis.fetch = originalFetch;
  });

  const responses = [
    {
      status: 200,
      type: 'image/png',
      source: image,
      body: '{ "choices": [{"finish_reason":"stop","message":{"content":"00123456"}}], "usage": {} }\n'
    },
    {
      status: 429,
      type: 'image/jpeg',
      source: jpeg,
      body: '{ "error": { "message": "Rate limit exceeded" } }\n'
    }
  ];
  const upstream = t.mock.fn(async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, 'deepseek-flash');
    const { status, body, type, source } = responses[upstream.mock.callCount()];
    assert.equal(
      payload.messages[0].content[1].image_url.url,
      `data:${type};base64,${source.toString('base64')}`
    );

    return new Response(body, {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  });
  globalThis.fetch = upstream;

  for (const { status, body, type, source } of responses) {
    const response = await claimCode.fetch(request({ headers: { 'Content-Type': type }, body: source }));
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(body));
  }
  assert.equal(upstream.mock.callCount(), 2);

  const invalidImage = await claimCode.fetch(request({ body: 'invalid PNG bytes' }));
  assert.equal(invalidImage.status, 400);
  const mislabeledImage = await claimCode.fetch(request({ headers: { 'Content-Type': 'image/jpeg' } }));
  assert.equal(mislabeledImage.status, 400);
  assert.equal(upstream.mock.callCount(), 2);
});
