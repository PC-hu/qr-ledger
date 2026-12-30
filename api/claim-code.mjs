import { randomUUID } from 'node:crypto';

const maxImageBytes = 2_500_000;
const imageSignatures = new Map([
  ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
  ['image/jpeg', Buffer.from([255, 216, 255])]
]);

const claimQuotaKey = 'qr-ledger:claim-code:requests';
const reserveClaimQuota = `
local key = KEYS[1]
local windows = {{1000, 3}, {900000, 150}, {86400000, 900}}
local day = windows[3][1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - day)
local count = redis.call('ZCARD', key)
local retryAfter = 0
for _, window in ipairs(windows) do
  local duration, limit = window[1], window[2]
  -- The limit-th most recent request must leave this window before another can enter.
  local rank = count - limit
  if rank >= 0 then
    local entry = redis.call('ZRANGE', key, rank, rank, 'WITHSCORES')
    retryAfter = math.max(retryAfter, tonumber(entry[2]) + duration - now)
  end
end

if retryAfter > 0 then
  return retryAfter
end

redis.call('ZADD', key, now, ARGV[1])
redis.call('PEXPIRE', key, day)
return 0
`;

function jsonError(status, error, headers) {
  return Response.json(
    { error },
    {
      status,
      headers: { 'Cache-Control': 'no-store', ...headers }
    }
  );
}

async function claimQuotaRetryAfter(requestSignal) {
  // Vercel assigned this prefix to orange-island. Never mix credentials across stores.
  const preferredUrl = process.env.PSTASH_KV_AMBER_FLOWER_KV_REST_API_URL;
  const preferredToken = process.env.PSTASH_KV_AMBER_FLOWER_KV_REST_API_TOKEN;
  const [url, token] = preferredUrl && preferredToken
    ? [preferredUrl, preferredToken]
    : [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN];
  if (!url || !token) throw Error('Claim quota Redis is not configured');

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    redirect: 'error',
    signal: AbortSignal.any([requestSignal, AbortSignal.timeout(3_000)]),
    body: JSON.stringify(['EVAL', reserveClaimQuota, 1, claimQuotaKey, randomUUID()])
  });
  if (!response.ok) throw Error(`Claim quota Redis returned HTTP ${response.status}`);

  const { result } = await response.json();
  if (!Number.isSafeInteger(result) || result < 0) throw Error('Invalid claim quota result');
  return Math.ceil(result / 1000);
}

async function claimCode(request) {
  if (request.method !== 'POST') {
    return jsonError(405, '领取码 API 仅接受 POST 请求', { Allow: 'POST' });
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    return jsonError(403, '领取码 API 仅接受本站请求');
  }

  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    return jsonError(503, '服务端尚未配置 DeepSeek API 密钥');
  }
  const imageType = request.headers.get('content-type');
  const signature = imageSignatures.get(imageType);
  if (!signature) {
    return jsonError(415, '领取码裁图必须为 PNG 或 JPEG');
  }
  if (Number(request.headers.get('content-length')) > maxImageBytes) {
    return jsonError(413, '领取码裁图过大');
  }

  const reader = request.body?.getReader();
  if (!reader) {
    return jsonError(400, '领取码裁图无效');
  }

  const chunks = [];
  let imageBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      imageBytes += value.byteLength;
      if (imageBytes > maxImageBytes) {
        await reader.cancel();
        return jsonError(413, '领取码裁图过大');
      }
      chunks.push(value);
    }
  } catch {
    return jsonError(400, '无法读取领取码裁图');
  } finally {
    reader.releaseLock();
  }

  const image = Buffer.concat(chunks, imageBytes);
  if (!image.subarray(0, signature.length).equals(signature)) {
    return jsonError(400, '领取码裁图无效');
  }

  let retryAfter;
  try {
    retryAfter = await claimQuotaRetryAfter(request.signal);
  } catch {
    return jsonError(503, '云端领取码识别暂不可用，请稍后重试或切换到本地 OCR');
  }
  if (retryAfter > 0) {
    return jsonError(429, '云端领取码识别请求已达上限，请稍后重试或切换到本地 OCR', {
      'Retry-After': String(retryAfter)
    });
  }

  const timeout = AbortSignal.timeout(20_000);
  try {
    const upstream = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      redirect: 'error',
      signal: AbortSignal.any([request.signal, timeout]),
      body: JSON.stringify({
        model: 'deepseek-flash',
        thinking: { type: 'disabled' },
        max_tokens: 64,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '读取票面上“领取码”标签右侧或紧接的下一行的完整数字，保留前导零。只输出这一串半角数字，不要输出其他字符。看不清、看不到标签或有多个候选时，只输出 NONE。不要猜测。'
              },
              {
                type: 'image_url',
                image_url: { url: `data:${imageType};base64,${image.toString('base64')}` }
              }
            ]
          }
        ]
      })
    });

    const headers = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    const contentType = upstream.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);

    return new Response(upstream.body ? await upstream.arrayBuffer() : null, {
      status: upstream.status,
      headers
    });
  } catch {
    if (timeout.aborted) {
      return jsonError(504, 'DeepSeek API 请求超时');
    }
    return jsonError(502, '无法连接 DeepSeek API');
  }
}

export default { fetch: claimCode };
