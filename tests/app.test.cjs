const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function app() {
  const elements = new Map();
  function el() {
    let textContent = '';
    const styles = new Map();
    return {
      children: [],
      value: '',
      get textContent() { return textContent; },
      set textContent(value) {
        textContent = value;
        this.children = [];
      },
      classList: { toggle() {} },
      style: {
        setProperty: (name, value) => styles.set(name, value),
        removeProperty: name => styles.delete(name),
        getPropertyValue: name => styles.get(name) || ''
      },
      append(...v) {
        this.children.push(...v);
      },
      replaceChildren() {
        this.children = [];
      },
      setAttribute() {},
      addEventListener() {},
      focus() { this.focused = true; },
      getContext() {
        return {};
      },
      showModal() {},
      close() {}
    };
  }
  const context = vm.createContext({
    URL,
    Blob,
    Date,
    Set,
    console,
    setTimeout,
    clearTimeout,
    navigator: {},
    localStorage: {
      getItem() {
        return null;
      },
      setItem() {}
    },
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, el());
        return elements.get(id);
      },
      createElement: el,
      createDocumentFragment: el,
      addEventListener() {}
    },
    window: { addEventListener() {} }
  });
  vm.runInContext(fs.readFileSync('public/app.js', 'utf8'), context);
  return { run: code => vm.runInContext(code, context), elements };
}
test('camera prefers 4:3 and the preview follows the actual frame size', async t => {
  const { run, elements } = app();
  const preview = elements.get('viewport');
  t.after(() => run('stop(); clearTimeout(feedbackTimer)'));
  run(`
    let requested;
    navigator.mediaDevices = {
      async getUserMedia(options) {
        requested = options.video;
        return { getTracks: () => [] };
      }
    };
    Object.assign($('video'), {
      videoWidth: 720,
      videoHeight: 960,
      play: async () => {}
    });
  `);
  await run("$('start').onclick()");
  assert.equal(run('requested.width.ideal / requested.height.ideal'), 4 / 3);
  assert.equal(run('requested.aspectRatio.ideal'), 4 / 3);
  assert.equal(preview.style.getPropertyValue('--preview-ratio'), '0.75');

  run("$('video').videoHeight = 1280; $('video').onresize()");
  assert.equal(preview.style.getPropertyValue('--preview-ratio'), '0.5625');

  await run("$('start').onclick()");
  assert.equal(preview.style.getPropertyValue('--preview-ratio'), '');
});
test('URL protocols are restricted to HTTP and HTTPS', () => {
  const { run } = app();
  assert.equal(run("ticketURL('javascript:alert(1)')"), null);
  assert.equal(run("ticketURL('plain text')"), null);
  assert.equal(run("ticketURL('https://example.com/ticket')"), 'https://example.com/ticket');
});
test('CSV round trip preserves multiline notes, escaping and independent states', () => {
  const { run } = app();
  run(
    String.raw`state.records=[{id:1,content:'https://example.com/a?x=1,2',time:'2026-10-23T10:00:00Z',note:'=name,"test"\nnext',opened:true,bound:false}];`
  );
  assert.equal(run('importRecords(makeCSV())[0].note'), '=name,"test"\nnext');
  assert.equal(run('importRecords(makeCSV())[0].opened'), true);
  assert.equal(run('importRecords(makeCSV())[0].bound'), false);
});
test('legacy CSV defaults to unopened and unbound; malformed files rejected', () => {
  const { run } = app();
  assert.equal(
    run(
      String.raw`importRecords('流水编号,二维码内容,扫描时间,备注\n001,hello,2026-10-23,test')[0].bound`
    ),
    false
  );
  assert.throws(() =>
    run(String.raw`importRecords('流水编号,二维码内容,扫描时间,备注\n001,hello,invalid,test')`)
  );
  assert.throws(() => run(String.raw`parseCSV('"unfinished')`));
  assert.throws(() =>
    run(
      String.raw`importRecords('流水编号,二维码内容,扫描时间,备注,已打开,已绑定实名\n001,hello,2026-10-23,test,unknown,否')`
    )
  );
});
test('merge skips duplicates, preserves records and resolves ID collisions', () => {
  const { run } = app();
  run(
    String.raw`state={next:2,records:[{id:1,content:'old',bound:true}]};mergeRecords(state,[{id:1,content:'old',bound:false},{id:1,content:'new',opened:true,bound:false}]);`
  );
  assert.equal(run('state.records.length'), 2);
  assert.equal(run('state.records[0].bound'), true);
  assert.equal(run('state.records[1].id'), 2);
  assert.equal(run('state.next'), 3);
  assert.equal(run('mergeRecords(state,[{id:1,content:"new"}]).added'), 0);
});
test('opening a link persists opened without changing binding; binding is reversible', async () => {
  const { run, elements } = app();
  run(
    String.raw`state={next:2,records:[{id:1,content:'https://example.com',time:'2026-10-23',note:''}]};localStorage.getItem=()=>JSON.stringify(state);localStorage.setItem=(key,value)=>{state=JSON.parse(value)};render();`
  );
  const row = elements.get('list').children[0].children[0];
  const body = row.children[1];
  assert.equal(body.children[0].target, '_blank');
  body.children[0].onclick();
  assert.equal(run('state.records[0].opened'), true);
  assert.equal(run('!!state.records[0].bound'), false);
  await run("updateTicket(1,'bound',true)");
  assert.equal(run('state.records[0].bound'), true);
  await run("updateTicket(1,'bound',false)");
  assert.equal(run('state.records[0].bound'), false);
});
test('opening a record link copies its claim code when present and tolerates clipboard denial', async () => {
  const { run, elements } = app();
  run(`
    const copied = [];
    navigator.clipboard = { async writeText(code) { copied.push(code); throw Error('denied'); } };
    state = { next: 3, records: [
      { id: 1, content: 'https://example.com/coded', claimCode: '00123456' },
      { id: 2, content: 'https://example.com/uncoded' }
    ] };
    localStorage.getItem = () => JSON.stringify(state);
    render();
  `);
  for (const index of [0, 1]) {
    const row = elements.get('list').children[0].children[index];
    assert.equal(row.children[1].children[0].onclick(), undefined);
  }
  await Promise.resolve();
  assert.equal(run('copied.join()'), '00123456');
  assert.equal(run('state.records.every(r => r.opened)'), true);
});
test('scan feedback opens the scanned link, including an older duplicate', async t => {
  const { run, elements } = app();
  t.after(() => run('clearTimeout(feedbackTimer)'));
  run(`
    localStorage.getItem = () => JSON.stringify(state);
    state.scanMode = 'qr';
  `);
  await run("record('https://example.com/first')");
  const feedback = elements.get('feedback');
  assert.equal(feedback.children[0].textContent, '打开');
  assert.equal(feedback.children[0].target, '_blank');
  await run("record('https://example.com/second')");
  assert.equal(feedback.children[0].href, 'https://example.com/second');
  await run("record('https://example.com/first')");
  assert.match(feedback.textContent, /已记录过/);
  assert.equal(feedback.children[0].href, 'https://example.com/first');
  feedback.children[0].onclick();
  assert.equal(run('state.records[0].opened'), true);
  assert.equal(run('state.records[1].opened'), false);
  await run("record('javascript:alert(1)')");
  assert.equal(feedback.children.length, 0);
});
test('clipboard extraction groups mixed layouts and copies each field independently', async () => {
  const { run, elements } = app();
  run(String.raw`
    let clipboard = '张三 11000019900101003x\r\n\r\n120000199002020020李四\n130000199003030038\n王小五\n' +
      '①客户姓名： 赵六\n②客户身份证：１４００００１９９００４０４００４５\n③日期：11.28';
    navigator.clipboard = {
      async readText() { return clipboard; },
      async writeText(value) { clipboard = value; }
    };
  `);
  const extract = elements.get('extractIdentity');
  await extract.onclick();
  const results = elements.get('identityResults');
  assert.equal(extract.textContent, '重新提取');
  assert.equal(results.children.length, 4);
  const toggle = elements.get('toggleIdentityResults');
  assert.equal(toggle.hidden, false);
  assert.equal(results.hidden, false);
  toggle.onclick();
  assert.equal(results.hidden, true);
  assert.equal(toggle.textContent, '展开结果');
  toggle.onclick();
  assert.equal(results.hidden, false);
  assert.equal(toggle.textContent, '收起结果');
  const expected = [
    ['张三', '11000019900101003X'],
    ['李四', '120000199002020020'],
    ['王小五', '130000199003030038'],
    ['赵六', '140000199004040045']
  ];
  for (const [index, [name, number]] of expected.entries()) {
    const [nameButton, idButton] = results.children[index].children;
    assert.equal(nameButton.textContent, '姓名 · ' + name);
    assert.equal(idButton.textContent, '身份证 · 尾号 ' + number.slice(-4));
    await nameButton.onclick();
    assert.equal(run('clipboard'), name);
    await idButton.onclick();
    assert.equal(run('clipboard'), number);
  }

  run("clipboard = '客户姓名：阿不都·阿力，公民身份号码：150000199005050052'");
  await extract.onclick();
  assert.equal(results.children.length, 1);
  assert.equal(results.children[0].children[0].textContent, '姓名 · 阿不都·阿力');
  assert.equal(results.children[0].children[1].textContent, '身份证 · 尾号 0052');

  run("clipboard = '客户姓名：张三，身份证号：150000199005050055'");
  await extract.onclick();
  assert.equal(results.children.length, 1);
  assert.equal(results.children[0].children[1].disabled, true);

  run("clipboard = '订单号：011000019900101003X9，日期：11.28'");
  await extract.onclick();
  assert.equal(results.children.length, 0);
  assert.equal(toggle.hidden, true);
  assert.match(elements.get('identityStatus').textContent, /未匹配/);
});
test('a long press opens the manual paste field independently of clipboard reading', async () => {
  const { run, elements } = app();
  run(`
    let finishPress;
    let clipboardReads = 0;
    setTimeout = callback => { finishPress = callback; };
    clearTimeout = () => { finishPress = undefined; };
    navigator.clipboard = { async readText() { clipboardReads++; throw Error('denied'); } };
  `);
  const extract = elements.get('extractIdentity');
  const paste = elements.get('identityPaste');
  paste.hidden = true;

  extract.onpointerdown({ button: 0, isPrimary: true });
  extract.onpointerup();
  assert.equal(run('finishPress'), undefined);
  await assert.rejects(extract.onclick(), /denied/);
  assert.equal(paste.hidden, true);

  extract.onpointerdown({ button: 0, isPrimary: true });
  run('finishPress()');
  assert.equal(extract.hidden, true);
  assert.equal(paste.hidden, false);
  assert.equal(paste.focused, true);
  await extract.onclick();
  assert.equal(run('clipboardReads'), 1);

  paste.value = '姓名：张三\n身份证号：440900200008260024';
  paste.oninput({ inputType: 'insertFromPaste' });
  const results = elements.get('identityResults');
  assert.equal(paste.value, '');
  assert.equal(results.hidden, false);
  assert.equal(results.children.length, 1);
  const [nameButton, idButton] = results.children[0].children;
  assert.equal(nameButton.textContent, '姓名 · 张三');
  assert.equal(idButton.textContent, '身份证 · 尾号 0024');

  const toggle = elements.get('toggleIdentityResults');
  toggle.onclick();
  assert.equal(paste.hidden, true);
  toggle.onclick();
  assert.equal(paste.hidden, false);

  paste.value = '123';
  paste.oninput({ inputType: 'insertFromPaste' });
  assert.equal(results.hidden, true);
  assert.equal(results.children.length, 0);
  assert.match(elements.get('identityStatus').textContent, /未匹配/);
});
test('numbered clipboard labels handle CRLF and invisible formatting in copied text', async () => {
  const { run, elements } = app();
  run(String.raw`
    let copied;
    navigator.clipboard = {
      async readText() {
        return '①客户姓名： 张三\r\n\u200b②客户身份证：4409002000\u200e08260024\r\n③日期：11.28';
      },
      async writeText(value) { copied = value; }
    };
  `);
  await elements.get('extractIdentity').onclick();
  const rows = elements.get('identityResults').children;
  assert.equal(rows.length, 1);
  const [nameButton, idButton] = rows[0].children;
  assert.equal(nameButton.textContent, '姓名 · 张三');
  assert.equal(idButton.disabled, false);
  assert.equal(idButton.textContent, '身份证 · 尾号 0024');
  await idButton.onclick();
  assert.equal(run('copied'), '440900200008260024');
});
test('timestamps persist, first opening is retained and rebinding gets a new time', async () => {
  const { run } = app();
  run(
    `state={next:2,records:[{id:1,content:'hello',time:'2026-10-23',note:''}]};localStorage.getItem=()=>JSON.stringify(state);localStorage.setItem=(key,value)=>{state=JSON.parse(value)};`
  );
  await run("updateTicket(1,'opened',true)");
  assert.ok(run('Number.isFinite(Date.parse(state.records[0].openedAt))'));
  run("state.records[0].openedAt='2020-01-01T00:00:00.000Z'");
  await run("updateTicket(1,'opened',true)");
  assert.equal(run('state.records[0].openedAt'), '2020-01-01T00:00:00.000Z');
  await run("updateTicket(1,'bound',true)");
  assert.ok(run('Number.isFinite(Date.parse(state.records[0].boundAt))'));
  await run("updateTicket(1,'bound',false)");
  assert.equal(run('state.records[0].boundAt'), null);
  await run("updateTicket(1,'bound',true)");
  assert.ok(run('Number.isFinite(Date.parse(state.records[0].boundAt))'));
  assert.equal(run('read().records[0].boundAt'), run('state.records[0].boundAt'));
  assert.equal(run('importRecords(makeCSV())[0].openedAt'), '2020-01-01T00:00:00.000Z');
  assert.equal(run('importRecords(makeCSV())[0].boundAt'), run('state.records[0].boundAt'));
});
test('six-column CSV keeps status without inventing timestamps; invalid timestamps rejected', () => {
  const { run } = app();
  const old =
    '流水编号,二维码内容,扫描时间,备注,已打开,已绑定实名\n001,hello,2026-10-23,test,是,是';
  assert.equal(run(`importRecords(${JSON.stringify(old)})[0].openedAt`), null);
  assert.equal(run(`importRecords(${JSON.stringify(old)})[0].bound`), true);
  const header = '流水编号,二维码内容,扫描时间,备注,已打开,已绑定实名,打开时间,绑定时间\n';
  for (const row of [
    '001,hello,2026-10-23,test,是,否,invalid,',
    '001,hello,2026-10-23,test,否,否,2026-10-23T00:00:00.000Z,'
  ])
    assert.throws(() => run(`importRecords(${JSON.stringify(header + row)})`));
});
test('site sharing QR decodes to the current deployment URL without fragment', () => {
  const { run } = app();
  run(fs.readFileSync('public/vendor/qrcode.js', 'utf8'));
  run(fs.readFileSync('public/vendor/jsQR.js', 'utf8'));
  run(
    `const shared=siteCode('https://example.com/qr-ledger/?from=share#section');const size=shared.code.getModuleCount(),scale=6,width=(size+8)*scale;const pixels=new Uint8ClampedArray(width*width*4).fill(255);for(let y=0;y<width;y++)for(let x=0;x<width;x++){const row=Math.floor(y/scale)-4,col=Math.floor(x/scale)-4;if(row>=0&&row<size&&col>=0&&col<size&&shared.code.isDark(row,col)){const i=(y*width+x)*4;pixels[i]=pixels[i+1]=pixels[i+2]=0;}}const decoded=jsQR(pixels,width,width);`
  );
  assert.equal(run('decoded.data'), 'https://example.com/qr-ledger/?from=share');
  assert.equal(run('shared.address'), 'https://example.com/qr-ledger/?from=share');
});

function storedApp() {
  const result = app();
  result.run(
    `localStorage.getItem=()=>JSON.stringify(state);localStorage.setItem=(key,value)=>{state=JSON.parse(value)};`
  );
  return result;
}

test('scan settings default to dual mode and API while preserving stored choices', () => {
  const { run, elements } = app();
  assert.equal(elements.get('scanMode').value, 'both');
  assert.equal(elements.get('claimMethod').value, 'api');
  assert.equal(elements.get('claimMethodSetting').hidden, false);
  assert.equal(elements.get('claimPosition').value, 'right');
  assert.equal(elements.get('claimPositionSetting').hidden, false);
  run(`localStorage.getItem = () => JSON.stringify({ next: 2, records: [{ id: 1 }] });`);
  assert.equal(run('read().scanMode'), 'both');
  assert.equal(run('read().claimMethod'), 'api');
  assert.equal(run('read().records[0].id'), 1);
  assert.equal(run('read().claimPosition'), 'right');
  run(`localStorage.getItem = () => JSON.stringify({ next: 1, records: [], scanMode: 'qr', claimMethod: 'local' });`);
  assert.equal(run('read().scanMode'), 'qr');
  assert.equal(run('read().claimMethod'), 'local');
});

test('list sorts by descending number and shows a newly scanned record first', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='qr'");
  const rowNumbers = () =>
    elements.get('list').children[0].children.map(row => row.children[0].textContent);
  await run(`mutate(s => mergeRecords(s, [
    { id: 12, content: 'first import', time: '2026-10-23', note: '' },
    { id: 2, content: 'second import', time: '2026-10-24', note: '' },
    { id: 9, content: 'third import', time: '2026-10-25', note: '' }
  ]))`);
  assert.deepEqual(rowNumbers(), ['012', '009', '002']);

  await run("record('new scan')");
  run('clearTimeout(feedbackTimer)');
  assert.deepEqual(rowNumbers(), ['013', '012', '009', '002']);
});

test('dual mode only saves complete pairs and does not suppress a later successful read', async () => {
  const { run } = storedApp();
  run("state.scanMode='both'");
  await run("record('ticket')");
  await run("record('ticket','bad')");
  assert.equal(run('state.records.length'), 0);
  assert.equal(run('state.next'), 1);
  await run("record('ticket','00123456')");
  assert.equal(run('state.records[0].claimCode'), '00123456');
  assert.equal(run('state.next'), 2);
  await run("record('ticket','00123456')");
  assert.equal(run('state.records.length'), 1);
  run('clearTimeout(feedbackTimer)');
});
test('dual scan fills a missing claim without changing metadata; conflicts never overwrite', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='qr'");
  await run("record('ticket')");
  run(
    "state.records[0].bound=true;state.scanMode='both';state.selectedCategory='198票档';invalidateScan()"
  );
  await run("record('ticket','00123456')");
  assert.equal(run('state.records.length'), 1);
  assert.equal(run('state.records[0].bound'), true);
  assert.equal(run('state.records[0].category'), '50票档');
  assert.equal(run('state.records[0].claimCode'), '00123456');
  assert.match(elements.get('feedback').textContent, /已补充/);
  await run("record('ticket','99999999')");
  assert.equal(run('state.records[0].claimCode'), '00123456');
  assert.match(elements.get('feedback').textContent, /冲突/);
});
test('scan context is invalidated by stopping, mode changes and category changes', async () => {
  for (const change of [
    'stop()',
    "state.scanMode='qr'",
    "state.selectedCategory='198票档'",
    'invalidateScan()'
  ]) {
    const { run } = storedApp();
    run("state.scanMode='both';running=true;const pending=scanContext()");
    run(change);
    await run("record('stale','12345678',pending)");
    assert.equal(run('state.records.length'), 0);
  }
});
test('queued persistence rechecks context after acquiring the storage lock', async () => {
  const { run } = storedApp();
  run(
    "state.scanMode='both';running=true;const pending=scanContext();navigator.locks={request:async(key,work)=>{invalidateScan();return work()}}"
  );
  await run("record('stale','12345678',pending)");
  assert.equal(run('state.records.length'), 0);
  assert.equal(run('state.next'), 1);
});
test('claim codes round trip through CSV as strings and legacy nine-column CSV remains supported', () => {
  const { run } = storedApp();
  run("state.records=[{id:1,content:'ticket',time:'2026-11-28',note:'',claimCode:'00123456'}]");
  assert.equal(run('importRecords(makeCSV())[0].claimCode'), '00123456');
  assert.equal(run("filteredRecords(state.records,'00123456',{}).length"), 1);
  assert.equal(
    run(
      String.raw`importRecords('流水编号,二维码内容,扫描时间,备注,已打开,已绑定实名,打开时间,绑定时间,分类\n001,ticket,2026-11-28,,否,否,,,50票档')[0].claimCode`
    ),
    ''
  );
  assert.throws(() => run("importRecords(makeCSV().replace('00123456','123O5678'))"));
});
test('claim editor validates, saves and permits clearing; mode choice persists', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='qr'");
  await run("record('ticket')");
  run('claimControl(state.records[0]).children[1].onclick()');
  elements.get('claimInput').value = '１２３４';
  await elements.get('saveClaim').onclick();
  assert.equal(run('read().records[0].claimCode'), '1234');
  elements.get('claimInput').value = 'bad';
  await elements.get('saveClaim').onclick();
  assert.equal(run('state.records[0].claimCode'), '1234');
  assert.match(elements.get('claimError').textContent, /数字/);
  elements.get('claimInput').value = '';
  await elements.get('saveClaim').onclick();
  assert.equal(run('state.records[0].claimCode'), '');
  elements.get('scanMode').value = 'both';
  await elements.get('scanMode').onchange();
  assert.equal(run('read().scanMode'), 'both');
});
test('changing ticket layout cancels pending scans and persists across QR-only mode', async () => {
  const { run, elements } = storedApp();
  run(`running = true;
    const pending = scanContext();
    let aborted = false;
    claimRequest = { abort() { aborted = true; } };
    claimApiScan = { content: 'ticket', attempts: 4 };`);
  elements.get('claimPosition').value = 'below';
  await elements.get('claimPosition').onchange();
  assert.equal(run('aborted'), true);
  assert.equal(run('claimApiScan'), null);
  assert.equal(run('scanContextCurrent(pending)'), false);
  assert.equal(run('read().claimPosition'), 'below');
  assert.match(elements.get('scanHint').textContent, /下方/);
  for (const mode of ['qr', 'both']) {
    elements.get('scanMode').value = mode;
    await elements.get('scanMode').onchange();
    assert.equal(elements.get('claimPositionSetting').hidden, mode === 'qr');
    assert.equal(elements.get('claimPosition').value, 'below');
  }
  run(`state.claimMethod = 'local';
    let received;
    getOCRWorker = async () => ({});
    TicketOCR = { recognizeClaim(frame, location, recognize, current, position) {
      received = position;
      return '';
    } };`);
  await run("scanClaim('ticket', {}, {}, scanContext())");
  assert.equal(run('received'), 'below');
  assert.match(elements.get('feedback').textContent, /下方/);
});
test('OCR late results are discarded, and a busy worker never queues a second ticket', async () => {
  const { run } = storedApp();
  run(
    `state.scanMode='both';state.claimMethod='local';running=true;let finish;getOCRWorker=async()=>({});TicketOCR={recognizeClaim:()=>new Promise(resolve=>{finish=resolve})};const pending=scanContext();`
  );
  const job = run("scanClaim('ticket',{}, {},pending)");
  await Promise.resolve();
  assert.equal(run('ocrBusy'), true);
  await run("scanClaim('other',{}, {},pending)");
  run("invalidateScan();finish('12345678')");
  await job;
  assert.equal(run('state.records.length'), 0);
  assert.equal(run('ocrBusy'), false);
});
test('OCR failure stops dual scanning without saving or switching mode', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='both';state.claimMethod='local';running=true;getOCRWorker=async()=>{throw Error('load failed')}");
  await run("scanClaim('ticket',{}, {},scanContext())");
  assert.equal(run('state.records.length'), 0);
  assert.equal(run('running'), false);
  assert.equal(run('state.scanMode'), 'both');
  assert.match(elements.get('feedback').textContent, /重试/);
});
test('API claim recognition sends one corrected crop and skips the local worker', async () => {
  const { run, elements } = storedApp();
  run(`state.scanMode='both';state.claimMethod='local';running=true;let requests=0,crops=0,workerLoads=0;
  getOCRWorker=async()=>{workerLoads++;throw Error('Unexpected local OCR load')};
  AbortController=class {signal={};abort(){}};
  performance={now:()=>0};
  let received;
  TicketOCR={claimCrop:(frame,location,width,position)=>{received=position;crops++;return {}}};
  const image=new Blob(['example'],{type:'image/png'});
  claimSurface=()=>({toBlob:callback=>callback(image)});
  fetch=async(url,options)=>{
   requests++;
   if(url!=='api/claim-code'||options.method!=='POST'||options.body!==image)throw Error('Unexpected API request');
   return {
    ok: true,
    json: async () => ({
     choices: [{ finish_reason: 'stop', message: { content: ' 00123456 ' } }]
    })
   };
  };
 `);
  elements.get('claimMethod').value = 'api';
  await elements.get('claimMethod').onchange();
  assert.equal(run('read().claimMethod'), 'api');
  await run("scanClaim('ticket',{}, {},scanContext())");
  await run("scanClaim('ticket',{}, {},scanContext())");
  assert.equal(run('state.records[0].claimCode'), '00123456');
  assert.equal(run('requests'), 1);
  assert.equal(run('crops'), 1);
  assert.equal(run('received'), 'right');
  assert.equal(run('workerLoads'), 0);
  run('clearTimeout(feedbackTimer)');
});
test('the initial API upload uses JPEG only when a large PNG can be made smaller', async () => {
  const { run } = app();
  const upload = (pngBytes, jpegBytes, firstAttempt) =>
    run(`recognizeClaimByApi(uploadSurface(${pngBytes}, ${jpegBytes}), undefined, ${firstAttempt})`);
  run(`
    const attemptedFormats = [];
    let uploadedType;
    const uploadSurface = (pngBytes, jpegBytes) => ({
      toBlob(callback, type) {
        attemptedFormats.push(type);
        const bytes = type === 'image/png' ? pngBytes : jpegBytes;
        callback(new Blob([new Uint8Array(bytes)], { type }));
      }
    });
    fetch = async (url, { body }) => {
      uploadedType = body.type;
      return { ok: true, json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: 'NONE' } }]
      }) };
    };
  `);
  for (const [pngBytes, jpegBytes, firstAttempt, formats, expected] of [
    [60_000, 20_000, true, 'image/png', 'image/png'],
    [90_000, 20_000, true, 'image/png,image/jpeg', 'image/jpeg'],
    [90_000, 95_000, true, 'image/png,image/jpeg', 'image/png'],
    [90_000, 20_000, false, 'image/png', 'image/png']
  ]) {
    run('attemptedFormats.length = 0');
    await upload(pngBytes, jpegBytes, firstAttempt);
    assert.equal(run("attemptedFormats.join(',')"), formats);
    assert.equal(run('uploadedType'), expected);
  }
});
test('the browser handles empty, incomplete and failed DeepSeek responses', async () => {
  const { run } = app();
  const recognize = () => run('recognizeClaimByApi(surface)');
  run(`
  const surface = { toBlob: callback => callback(new Blob(['image'])) };
  let status = 200;
  let finishReason = 'stop';
  let content = 'NONE';
  fetch = async () => ({
   ok: status === 200,
   status,
   json: async () => status === 200
    ? { choices: [{ finish_reason: finishReason, message: { content } }] }
    : { error: { message: 'Rate limit exceeded' } }
  });
 `);
  assert.equal(await recognize(), '');

  run("finishReason = 'length'; content = '00123456';");
  await assert.rejects(recognize(), /返回格式无效/);

  run("finishReason = 'stop'; content = '领取码：00123456';");
  await assert.rejects(recognize(), /返回格式无效/);

  run('status = 429;');
  await assert.rejects(recognize(), /请求过于频繁（HTTP 429）/);
});
test('the camera loop validates QR content before cropping and caps DeepSeek retries', async () => {
  const { run, elements } = storedApp();
  const frame = () => run('loop(session)');
  run(`
    state.scanMode = 'both';
    state.claimMethod = 'api';
    running = true;

    let now = 10000;
    Date = class extends Date { static now() { return now; } };
    setTimeout = () => 0;
    Object.assign($('video'), { readyState: 2, videoWidth: 100, videoHeight: 100 });

    let content = null;
    let sourceFrames = 0, requests = 0;
    const cropWidths = [];
    const location = {
      topLeftCorner: { x: 10, y: 10 },
      topRightCorner: { x: 30, y: 10 },
      bottomRightCorner: { x: 30, y: 30 },
      bottomLeftCorner: { x: 10, y: 30 }
    };
    ctx.drawImage = captureContext.drawImage = () => {};
    ctx.getImageData = () => ({ data: [], width: 100, height: 100 });
    captureContext.getImageData = () => { sourceFrames++; return {}; };
    jsQR = () => content === null ? null : { data: content, location };

    AbortController = class { signal = {}; };
    performance = { now: () => now };
    TicketOCR = { claimCrop: (frame, location, width = 1400) => { cropWidths.push(width); return {}; } };
    claimSurface = () => ({ toBlob: callback => callback(new Blob(['image'])) });
    fetch = async () => {
      requests++;
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: 'NONE' } }]
        })
      };
    };
  `);

  for (const content of [null, '', ' \t', 123]) {
    run(`content = ${JSON.stringify(content)}`);
    await frame();
  }
  assert.equal(run('sourceFrames'), 0);
  assert.equal(run('cropWidths.length'), 0);
  assert.equal(run('requests'), 0);

  run("content = 'ticket'");
  await frame();
  assert.equal(run('requests'), 1);
  run('now += 1999');
  await frame();
  assert.equal(run('requests'), 1);

  run('now += 1');
  await frame();
  for (let retry = 0; retry < 2; retry++) {
    run('now += 2000');
    await frame();
  }
  assert.equal(run('requests'), 4);
  assert.equal(run("cropWidths.join(',')"), '840,1400,1400,1400');
  assert.equal(run('state.records.length'), 0);
  assert.match(elements.get('feedback').textContent, /已达自动重试上限/);

  run('now += 2000');
  await frame();
  run('content = null; now += 400');
  await frame();
  run("content = 'ticket'; now += 100");
  await frame();
  assert.equal(run('requests'), 4);

  run('content = null; now += 1000');
  await frame();
  run("content = 'ticket'; now += 160");
  await frame();
  assert.equal(run('requests'), 5);

  run("content = 'different ticket'; now += 160");
  await frame();
  assert.equal(run('requests'), 6);
  assert.equal(run("cropWidths.slice(-2).join(',')"), '840,840');
});
test('dual-mode storage failure does not consume a number or report success', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='both';localStorage.setItem=()=>{throw Error('full')};running=true");
  await run("record('ticket','12345678',scanContext())");
  assert.equal(run('state.records.length'), 0);
  assert.equal(run('state.next'), 1);
  assert.match(elements.get('feedback').textContent, /保存失败/);
});
test('camera loop uses one full snapshot for dual mode and skips OCR in QR-only mode', async () => {
  for (const mode of ['qr', 'both']) {
    const { run } = storedApp();
    run(`state.scanMode='${mode}';running=true;
   Object.assign($('video'),{readyState:2,videoWidth:1800,videoHeight:1000});
   let captures=0,ocrCalls=0,drawSource;
   ctx.drawImage=source=>{drawSource=source};ctx.getImageData=()=>({data:[],width:900,height:500});
   captureContext.drawImage=()=>{captures++};captureContext.getImageData=()=>({snapshot:'same-frame'});
   jsQR=()=>({data:'ticket',location:{topLeftCorner:{x:10,y:20},topRightCorner:{x:30,y:20},bottomRightCorner:{x:30,y:40},bottomLeftCorner:{x:10,y:40}}});
   const saveRecord=record;record=async(...args)=>{await saveRecord(...args);running=false};
   scanClaim=async(content,frame,location,context)=>{
    ocrCalls++;if(frame.snapshot!=='same-frame'||location.topLeftCorner.x!==20)throw Error('Snapshot mismatch');
    await record(content,'00123456',context);
   };
  `);
    await run('loop(session)');
    assert.equal(run('state.records.length'), 1);
    assert.equal(run('captures'), mode === 'both' ? 1 : 0);
    assert.equal(run('ocrCalls'), mode === 'both' ? 1 : 0);
    assert.equal(run('state.records[0].claimCode'), mode === 'both' ? '00123456' : '');
    assert.equal(run("drawSource===(state.scanMode==='both'?captureCanvas:$('video'))"), true);
    run('clearTimeout(feedbackTimer)');
  }
});
test('scan saves selected literal category; repeat scan preserves original and suppresses feedback', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='qr'");
  assert.equal(run('state.selectedCategory'), '50票档');
  await run("record('first')");
  assert.equal(run('state.records[0].category'), '50票档');
  assert.equal(elements.get('feedback').textContent, '✓ 已保存 · 编号 001');
  await run("mutate(s=>{s.selectedCategory='198票档'})");
  elements.get('feedback').textContent = 'unchanged';
  await run("record('first')");
  assert.equal(elements.get('feedback').textContent, 'unchanged');
  await run("record('second')");
  assert.equal(run('state.records[1].category'), '198票档');
  await run("record('first')");
  assert.equal(run('state.records.length'), 2);
  assert.equal(run('state.records[0].category'), '50票档');
  assert.equal(elements.get('feedback').textContent, '已记录过 · 编号 001');
  run('clearTimeout(feedbackTimer)');
});
test('category management preserves historical text and selection; single record can be corrected', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='qr'");
  await run("record('ticket')");
  elements.get('manageCategories').onclick();
  elements.get('categoryNames').value = '普通票\n VIP票 \n普通票';
  await elements.get('saveCategories').onclick();
  assert.equal(run("state.categories.join(',')"), '普通票,VIP票');
  assert.equal(run('state.selectedCategory'), '普通票');
  assert.equal(run('state.records[0].category'), '50票档');
  await run("updateTicket(1,'category','VIP票')");
  assert.equal(run('read().records[0].category'), 'VIP票');
  assert.throws(() => run("categoryNames('  ' )"));
  run('clearTimeout(feedbackTimer)');
});
test('CSV preserves literal categories including escaped formulas, while legacy import has no category', () => {
  const { run } = app();
  run(`state.records=[{id:1,content:'ticket',time:'2026-10-23',note:'',category:'=特殊,"票"'}]`);
  assert.equal(run('importRecords(makeCSV())[0].category'), '=特殊,"票"');
  assert.equal(
    run(
      String.raw`importRecords('流水编号,二维码内容,扫描时间,备注\n001,hello,2026-10-23,test')[0].category`
    ),
    ''
  );
});
test('failed storage never signals success and stops scanning', async () => {
  const { run, elements } = storedApp();
  run("state.scanMode='qr';localStorage.setItem=()=>{throw Error('QuotaExceededError')};running=true");
  await run("record('not-saved')");
  assert.equal(run('state.records.length'), 0);
  assert.equal(run('running'), false);
  assert.match(elements.get('feedback').textContent, /保存失败/);
});
test('sound uses one tone for success, two for duplicates and none when muted', () => {
  const { run } = app();
  run(
    `let tones=0;audio={state:'running',currentTime:0,destination:{},createOscillator(){tones++;return {frequency:{},connect(){},start(){},stop(){}}},createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}}}};beep(false)`
  );
  assert.equal(run('tones'), 1);
  run('beep(true)');
  assert.equal(run('tones'), 3);
  run('state.soundEnabled=false;beep(false)');
  assert.equal(run('tones'), 3);
});
test('filters combine fields with AND, selections with OR, and search with both', () => {
  const { run } = app();
  run(
    `const sample=[{id:1,content:'https://a/one',category:'50票档',bound:false,opened:true},{id:2,content:'https://a/two',category:'198票档',bound:false,opened:false},{id:3,content:'https://a/three',category:'50票档',bound:true,opened:true},{id:4,content:'legacy'}]`
  );
  assert.equal(
    run(
      "filteredRecords(sample,'',{bound:['false'],category:['50票档','198票档']}).map(r=>r.id).join(',')"
    ),
    '1,2'
  );
  assert.equal(
    run(
      "filteredRecords(sample,'',{bound:['false'],opened:['true'],category:['50票档','198票档']})[0].id"
    ),
    1
  );
  assert.equal(
    run("filteredRecords(sample,'two',{bound:['false'],category:['50票档','198票档']})[0].id"),
    2
  );
  assert.equal(run("filteredRecords(sample,'003',{bound:['false']}).length"), 0);
  assert.equal(run("filteredRecords(sample,'',{category:[]}).length"), 4);
  assert.equal(
    run("filteredRecords(sample,'',{category:[''],bound:['false'],opened:['false']})[0].id"),
    4
  );
});
test('category filtering offers historical categories and never changes scan selection', async () => {
  const { run, elements } = storedApp();
  run(
    `state.records=[{id:1,content:'old',category:'历史票',time:'2026-10-23'}];filters={category:['历史票'],bound:['false']};render();`
  );
  assert.equal(run("filterFields.category.options().some(([value])=>value==='历史票')"), true);
  assert.equal(elements.get('matchCount').textContent, '符合条件 1 条 / 共 1 条');
  await run("updateTicket(1,'bound',true)");
  assert.equal(elements.get('matchCount').textContent, '符合条件 0 条 / 共 1 条');
  assert.equal(run('state.selectedCategory'), '50票档');
  elements.get('clearFilters').onclick();
  assert.equal(elements.get('matchCount').textContent, '符合条件 1 条 / 共 1 条');
  assert.equal(run('Object.keys(filters).length'), 0);
});
