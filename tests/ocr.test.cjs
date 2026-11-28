'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractClaimCode, projectiveMap, claimCrop, recognizeClaim } = require('../public/ocr.js');

test('extracts labeled digits, preserves zeroes, normalizes spacing and fullwidth text', () => {
  for (const text of [
    '领取码:67646692(首次绑定有效)',
    '领 取 码 ：００１２３４５６（首次绑定有效）',
    '领取码\n0012 3456\r\n'
  ]) {
    assert.equal(extractClaimCode(text), text.includes('67646692') ? '67646692' : '00123456');
  }
  assert.equal(
    extractClaimCode('票号 23343422591\n日期 2026年11月23日\n领取码:14120305（首次绑定有效）'),
    '14120305'
  );
  assert.equal(extractClaimCode('领取码:12345'), '12345');
});
test('rejects unrelated numbers, ambiguous labels and partially recognized codes', () => {
  for (const text of [
    '票号 23343422591',
    '领取码:123O5678',
    '领取码:O1234567',
    '领取码:1234-5678',
    '领取码:1234\n领取码:5678',
    '领取码:1234\n领取码:',
    '领取码:'
  ])
    assert.equal(extractClaimCode(text), '', text);
});
test('perspective map matches corners, including upside down quadrilaterals', () => {
  for (const points of [
    [
      { x: 10, y: 20 },
      { x: 100, y: 10 },
      { x: 120, y: 100 },
      { x: 0, y: 120 }
    ],
    [
      { x: 120, y: 100 },
      { x: 0, y: 120 },
      { x: 10, y: 20 },
      { x: 100, y: 10 }
    ]
  ]) {
    const map = projectiveMap(points);
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1]
    ].forEach(([x, y], i) => {
      assert.ok(Math.abs(map(x, y).x - points[i].x) < 1e-6);
      assert.ok(Math.abs(map(x, y).y - points[i].y) < 1e-6);
    });
  }
});
test('claim crops below the API limits keep their source dimensions and area', () => {
  const width = 128;
  const height = 96;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = x;
      data[i + 1] = y;
    }
  }
  const frame = { width, height, data };
  const location = {
    topLeftCorner: { x: 32, y: 16 },
    topRightCorner: { x: 64, y: 16 },
    bottomRightCorner: { x: 64, y: 48 },
    bottomLeftCorner: { x: 32, y: 48 }
  };
  const full = claimCrop(frame, location);
  const compact = claimCrop(frame, location, 840);
  const retry = claimCrop(frame, location, 1400);
  assert.deepEqual([full.width, full.height], [1400, 400]);
  assert.deepEqual([compact.width, compact.height], [96, 27]);
  assert.deepEqual(retry, compact);
  for (const x of [0, 24, 48, 72]) {
    const compactOffset = x * 4;
    const fullOffset = (x / compact.width) * full.width * 4;
    assert.deepEqual(
      compact.data.subarray(compactOffset, compactOffset + 4),
      full.data.subarray(fullOffset, fullOffset + 4)
    );
  }
});
test('larger claim crops fit the API limits at their source aspect ratio', () => {
  const width = 1920;
  const height = 1080;
  const frame = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const location = {
    topLeftCorner: { x: 450, y: 8 },
    topRightCorner: { x: 1010, y: 8 },
    bottomRightCorner: { x: 1010, y: 569 },
    bottomLeftCorner: { x: 450, y: 569 }
  };
  const compact = claimCrop(frame, location, 840);
  const retry = claimCrop(frame, location, 1400);
  assert.deepEqual([compact.width, compact.height], [840, 238]);
  assert.deepEqual([retry.width, retry.height], [1400, 397]);
});
const frame = { width: 4, height: 4, data: new Uint8ClampedArray(64) };
const location = {
  topLeftCorner: { x: 0, y: 0 },
  topRightCorner: { x: 3, y: 0 },
  bottomRightCorner: { x: 3, y: 3 },
  bottomLeftCorner: { x: 0, y: 3 }
};
test('recognizes the corrected crop once and discards stale OCR', async () => {
  let calls = 0;
  assert.equal(
    await recognizeClaim(frame, location, async () => {
      calls++;
      return 'nothing';
    }),
    ''
  );
  assert.equal(calls, 1);
  assert.equal(await recognizeClaim(frame, location, async () => '领取码:00123456'), '00123456');
  let current = true;
  assert.equal(
    await recognizeClaim(
      frame,
      location,
      async () => {
        current = false;
        return '领取码:12345678';
      },
      () => current
    ),
    ''
  );
});
