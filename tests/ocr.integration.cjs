'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const sharp = require('sharp');
const { createWorker } = require('tesseract.js');
const jsQR = require('../public/vendor/jsQR.js');
const { recognizeClaim } = require('../public/ocr.js');

test('local OCR recognizes sample in all four orientations', { timeout: 180000 }, async t => {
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
    let expected;
    for (const rotation of [0, 90, 180, 270]) {
      const { data, info } = await sharp('76ea777e474cd531582679e9d4380582.jpg')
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
      assert.ok(qr, 'QR decodes at ' + rotation);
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
      const code = await recognizeClaim(frame, location, async crop => {
        const png = await sharp(Buffer.from(crop.data), {
          raw: { width: crop.width, height: crop.height, channels: 4 }
        })
          .png()
          .toBuffer();
        const result = await worker.recognize(png);
        t.diagnostic('rotation ' + rotation + ' text: ' + result.data.text.replace(/\n/g, ' | '));
        return result.data.text;
      });
      assert.equal(code, '14120305', 'claim code at ' + rotation);
    }
    const blurred = await sharp('模糊二维码_20261128153439_16_204.jpg')
      .resize({ width: 900 })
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
  } finally {
    await worker.terminate();
  }
});
