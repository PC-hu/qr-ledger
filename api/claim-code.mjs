const maxImageBytes = 2_500_000;
const imageSignatures = new Map([
  ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
  ['image/jpeg', Buffer.from([255, 216, 255])]
]);

function jsonError(status, error, headers) {
  return Response.json(
    { error },
    {
      status,
      headers: { 'Cache-Control': 'no-store', ...headers }
    }
  );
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
                text: '读取票面上紧跟“领取码”标签的完整数字，保留前导零。只输出这一串半角数字，不要输出其他字符。看不清、看不到标签或有多个候选时，只输出 NONE。不要猜测。'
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
