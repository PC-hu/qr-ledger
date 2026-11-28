'use strict';
const fs = require('node:fs');
const path = require('node:path');
const destination = path.resolve(__dirname, '../public/vendor/ocr');
fs.mkdirSync(destination, { recursive: true });
function copy(source, target) {
  fs.copyFileSync(
    path.resolve(__dirname, '../node_modules', source),
    path.join(destination, target)
  );
}
for (const name of [
  'tesseract.min.js',
  'worker.min.js',
  'tesseract.min.js.LICENSE.txt',
  'worker.min.js.LICENSE.txt'
])
  copy('tesseract.js/dist/' + name, name);
copy('tesseract.js/LICENSE.md', 'LICENSE-tesseract.js');
const core = path.resolve(__dirname, '../node_modules/tesseract.js-core');
fs.mkdirSync(path.join(destination, 'core'), { recursive: true });
// Browser .wasm.js builds embed their WASM bytes; standalone .wasm is Node-only.
for (const name of fs.readdirSync(core))
  if (/\.wasm\.js$/.test(name)) copy('tesseract.js-core/' + name, 'core/' + name);
copy('tesseract.js-core/LICENSE', 'LICENSE-core');
fs.mkdirSync(path.join(destination, 'lang'), { recursive: true });
for (const lang of ['eng', 'chi_sim']) {
  copy(
    '@tesseract.js-data/' + lang + '/4.0.0_best_int/' + lang + '.traineddata.gz',
    'lang/' + lang + '.traineddata.gz'
  );
}
console.log('Local OCR assets copied to public/vendor/ocr');
