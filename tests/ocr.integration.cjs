'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const sharp = require('sharp');
const { createWorker } = require('tesseract.js');
const jsQR = require('../public/vendor/jsQR.js');
const { recognizeClaim } = require('../public/ocr.js');

const original = '76ea777e474cd531582679e9d4380582.jpg';
const blurredOriginal = '模糊二维码_20261128153439_16_204.jpg';
const samples = [
  { file: 'tests/fixtures/right.jpg', position: 'right', digits: '00123456' },
  { file: 'tests/fixtures/below.jpg', position: 'below', digits: '14120305' }
];
if (process.env.CLAIM_SAMPLE || process.env.CLAIM_DIGITS) {
  assert.ok(
    process.env.CLAIM_SAMPLE && /^\d+$/.test(process.env.CLAIM_DIGITS),
    'Set CLAIM_SAMPLE and CLAIM_DIGITS together'
  );
  samples.push({ file: process.env.CLAIM_SAMPLE, position: 'right', digits: process.env.CLAIM_DIGITS });
}
if (fs.existsSync(original)) samples.push({ file: original, position: 'below', digits: '14120305' });

test('local OCR recognizes both layouts in all four orientations', { timeout: 180000 }, async t => {
  fs.mkdirSync('.cache/ocr', { recursive: true });
  const worker = await createWorker('chi_sim', 1, {
    langPath: path.resolve('public/vendor/ocr/lang'),
    cachePath: path.resolve('.cache/ocr'),
    errorHandler: () => {}
  });
  try {
    await worker.setParameters({
      tessedit_pageseg_mode: '6',
      preserve_interword_spaces: '1',
      user_defined_dpi: '300'
    });
    for (const sample of samples) await checkSample(t, worker, sample);
  } finally {
    await worker.terminate();
  }
});

async function checkSample(t, worker, { file, position, digits }) {
  let expected;
  for (const rotation of [0, 90, 180, 270]) {
    const { data, info } = await sharp(file)
      .rotate(rotation)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const frame = { data, width: info.width, height: info.height };
    // Exercise the camera's downsized QR decode, then map back to source pixels.
    const width = Math.min(900, info.width),
      height = Math.round((info.height * width) / info.width);
    const small = await sharp(data, {
      raw: { width: info.width, height: info.height, channels: 4 }
    })
      .resize(width, height)
      .raw()
      .toBuffer();
    const qr = jsQR(new Uint8ClampedArray(small), width, height, {
      inversionAttempts: 'attemptBoth'
    });
    assert.ok(qr, file + ' QR decodes at ' + rotation);
    if (expected === undefined) expected = qr.data;
    else assert.equal(qr.data, expected);
    const location = {};
    for (const name of [
      'topLeftCorner',
      'topRightCorner',
      'bottomRightCorner',
      'bottomLeftCorner'
    ])
      location[name] = {
        x: (qr.location[name].x * info.width) / width,
        y: (qr.location[name].y * info.height) / height
      };
    const recognize = async crop => {
      const png = await sharp(Buffer.from(crop.data), {
        raw: { width: crop.width, height: crop.height, channels: 4 }
      })
        .png()
        .toBuffer();
      const result = await worker.recognize(png);
      t.diagnostic(position + ' ' + rotation + '° confidence: ' + result.data.confidence);
      return result.data.text;
    };
    const code = await recognizeClaim(frame, location, recognize, undefined, position);
    assert.equal(code, digits, file + ' claim code at ' + rotation);
  }
}

test('blurred tickets do not decode', async () => {
  const images = [sharp('tests/fixtures/right.jpg').blur(6)];
  if (fs.existsSync(blurredOriginal)) images.push(sharp(blurredOriginal).resize({ width: 900 }));
  for (const image of images) {
    const blurred = await image
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const decoded = jsQR(
      new Uint8ClampedArray(blurred.data),
      blurred.info.width,
      blurred.info.height,
      { inversionAttempts: 'attemptBoth' }
    );
    assert.equal(decoded, null, 'blurred fixture must not produce an unverified QR record');
  }
});
