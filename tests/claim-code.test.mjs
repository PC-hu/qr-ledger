import assert from 'node:assert/strict';
import { test } from 'node:test';
import claimCode from '../api/claim-code.mjs';

const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
  'base64'
);
const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const redisUrl = 'https://redis.example';

function request(options = {}) {
  return new Request('https://qr-ledger.example/api/claim-code', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: image,
    ...options
  });
}

function mockEnvironment(t) {
  const values = {
    API_KEY: 'test-key',
    KV_REST_API_URL: redisUrl,
    KV_REST_API_TOKEN: 'redis-token',
    PSTASH_KV_AMBER_FLOWER_KV_REST_API_URL: '',
    PSTASH_KV_AMBER_FLOWER_KV_REST_API_TOKEN: ''
  };
  const original = Object.keys(values).map(key => [key, process.env[key]]);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function mockFetch(t, implementation) {
  const originalFetch = globalThis.fetch;
  const fetch = t.mock.fn(implementation);
  globalThis.fetch = fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  return fetch;
}

test('the function reserves quota and forwards DeepSeek response bytes and status unchanged', async t => {
  mockEnvironment(t);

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
  const reservations = [];
  mockFetch(t, async (url, options) => {
    if (url !== redisUrl) {
      assert.equal(reservations.length, upstream.mock.callCount() + 1);
      return upstream(url, options);
    }
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer redis-token');
    const [command, script, keyCount, key, requestId] = JSON.parse(options.body);
    assert.equal(command, 'EVAL');
    assert.ok(script.includes('local windows = {{1000, 3}, {900000, 150}, {86400000, 900}}'));
    assert.ok(script.includes("redis.call('TIME')"));
    assert.equal(keyCount, 1);
    assert.equal(key, 'qr-ledger:claim-code:requests');
    assert.ok(requestId);
    reservations.push(requestId);
    return Response.json({ result: 0 });
  });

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
  assert.equal(reservations.length, 2);
  assert.equal(new Set(reservations).size, 2);
});

test('quota prefers the new store and never mixes URL and token across stores', async t => {
  mockEnvironment(t);
  const fetch = mockFetch(t, async () => Response.json({ result: 1000 }));
  const newUrl = 'https://new-redis.example';
  for (const [url, token, expectedUrl, expectedToken] of [
    [newUrl, 'new-token', newUrl, 'new-token'],
    [newUrl, '', redisUrl, 'redis-token'],
    ['', 'new-token', redisUrl, 'redis-token']
  ]) {
    process.env.PSTASH_KV_AMBER_FLOWER_KV_REST_API_URL = url;
    process.env.PSTASH_KV_AMBER_FLOWER_KV_REST_API_TOKEN = token;
    assert.equal((await claimCode.fetch(request())).status, 429);
    const [target, options] = fetch.mock.calls.at(-1).arguments;
    assert.equal(target, expectedUrl);
    assert.equal(options.headers.Authorization, 'Bearer ' + expectedToken);
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test('exhausted quota returns 429 and rounds the retry delay up to seconds', async t => {
  mockEnvironment(t);
  const fetch = mockFetch(t, async url => {
    assert.equal(url, redisUrl);
    return Response.json({ result: 1001 });
  });

  const response = await claimCode.fetch(request());
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '2');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match((await response.json()).error, /本地 OCR/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('unavailable or unconfigured quota returns 503 before calling DeepSeek', async t => {
  mockEnvironment(t);
  const replies = [
    () => { throw Error('Redis network error'); },
    () => new Response(null, { status: 503 }),
    () => Response.json({ result: null })
  ];
  const fetch = mockFetch(t, async url => {
    assert.equal(url, redisUrl);
    return replies[fetch.mock.callCount()]();
  });

  for (const _ of replies) {
    const response = await claimCode.fetch(request());
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /本地 OCR/);
  }

  delete process.env.KV_REST_API_TOKEN;
  assert.equal((await claimCode.fetch(request())).status, 503);
  assert.equal(fetch.mock.callCount(), replies.length);
});
