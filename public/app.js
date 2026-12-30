'use strict';
const KEY = 'qr-ledger-v1';
const qrDisappearanceMs = 900;
const claimApiRetryDelayMs = 2000;
const maxClaimApiAttempts = 4; // The initial request and three automatic retries.
const claimPngUploadThreshold = 64 * 1024;
const claimJpegQuality = 0.88;
const $ = id => document.getElementById(id);
let state = { next: 1, records: [] },
  storageOK = true,
  stream = null,
  running = false,
  starting = false,
  session = 0,
  last = '',
  lastAt = 0,
  editId = null;
function normalizeSettings(s) {
  if (!Array.isArray(s.categories) || !s.categories.length) s.categories = ['50票档', '198票档'];
  if (!s.categories.includes(s.selectedCategory)) s.selectedCategory = s.categories[0];
  if (typeof s.soundEnabled !== 'boolean') s.soundEnabled = true;
  if (!['qr', 'both'].includes(s.scanMode)) s.scanMode = 'both';
  if (!['local', 'api'].includes(s.claimMethod)) s.claimMethod = 'api';
  if (!['right', 'below'].includes(s.claimPosition)) s.claimPosition = 'right';
  return s;
}
function read() {
  const raw = localStorage.getItem(KEY);
  if (!raw) return normalizeSettings({ next: 1, records: [] });
  const s = JSON.parse(raw);
  if (!Array.isArray(s.records) || !Number.isSafeInteger(s.next)) throw Error('数据格式错误');
  return normalizeSettings(s);
}
let feedbackTimer = null,
  audio = null;
let scanRevision = 0,
  ocrWorkerPromise = null,
  ocrScriptPromise = null,
  ocrBusy = false;
let claimRequest = null,
  claimApiScan = null;
function invalidateScan() {
  scanRevision++;
  last = '';
  claimApiScan = null;
  claimRequest?.abort();
}
function scanContext() {
  return {
    session,
    revision: scanRevision,
    mode: state.scanMode,
    claimMethod: state.claimMethod,
    claimPosition: state.claimPosition,
    category: state.selectedCategory
  };
}
function scanContextCurrent(c) {
  return (
    running &&
    c.session === session &&
    c.revision === scanRevision &&
    c.mode === state.scanMode &&
    c.claimMethod === state.claimMethod &&
    c.claimPosition === state.claimPosition &&
    c.category === state.selectedCategory
  );
}
function message(text, error = false) {
  clearTimeout(feedbackTimer);
  $('feedback').textContent = text;
  $('feedback').classList.toggle('error', error);
  $('feedback').classList.toggle('scan-success', false);
  $('feedback').classList.toggle('scan-duplicate', false);
  $('viewport').classList.toggle('scan-flash', false);
}
function prepareAudio() {
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    if (!audio) audio = new Audio();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
  } catch (e) {}
}
function beep(duplicate = false) {
  if (!state.soundEnabled || !audio || audio.state !== 'running') return;
  try {
    for (let i = 0; i < (duplicate ? 2 : 1); i++) {
      const osc = audio.createOscillator(),
        gain = audio.createGain(),
        at = audio.currentTime + i * 0.16;
      osc.frequency.value = duplicate ? 440 : 880;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.12, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, at + 0.1);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(at);
      osc.stop(at + 0.12);
    }
  } catch (e) {}
}
function scanFeedback({ ticket, duplicate = false, updated = false }) {
  const label = duplicate ? '已记录过' : updated ? '✓ 已补充领取码' : '✓ 已保存';
  message(label + ' · 编号 ' + fmt(ticket.id));
  const feedback = $('feedback');
  const link = ticketLink(ticket, '打开', 'feedback-open');
  if (link) feedback.append(link);
  feedback.classList.toggle(duplicate ? 'scan-duplicate' : 'scan-success', true);
  $('viewport').classList.toggle('scan-flash', !duplicate);
  beep(duplicate);
  if (!duplicate && navigator.vibrate) {
    try {
      navigator.vibrate(80);
    } catch (e) {}
  }
  feedbackTimer = setTimeout(() => {
    $('feedback').classList.toggle('scan-success', false);
    $('feedback').classList.toggle('scan-duplicate', false);
    $('viewport').classList.toggle('scan-flash', false);
  }, 1000);
}

try {
  state = read();
  localStorage.setItem(KEY, JSON.stringify(state));
} catch (e) {
  storageOK = false;
  message('无法读取或保存本地数据。请勿清除浏览器数据；检查存储空间与浏览器设置后重试。', true);
}
function fmt(n) {
  return String(n).padStart(3, '0');
}
async function mutate(fn) {
  const work = () => {
    if (!storageOK) throw Error('本地存储不可用');
    const fresh = read();
    const result = fn(fresh);
    localStorage.setItem(KEY, JSON.stringify(fresh));
    state = fresh;
    render();
    return result;
  };
  try {
    return navigator.locks ? await navigator.locks.request(KEY, work) : work();
  } catch (e) {
    stop();
    message('保存失败，已暂停扫描。请检查存储空间并及时导出备份。', true);
    throw e;
  }
}
async function record(content, claimCode = '', context = null) {
  if (typeof content !== 'string' || !content.length) return;
  const current = () => !context || scanContextCurrent(context);
  if (!current() || (state.scanMode === 'both' && !/^\d+$/.test(claimCode))) return;
  const identity = JSON.stringify([content, claimCode]);
  lastAt = Date.now();
  if (identity === last) return;
  const category = context ? context.category : state.selectedCategory;
  try {
    const result = await mutate(s => {
      if (
        !current() ||
        (context &&
          (s.scanMode !== context.mode ||
            s.claimMethod !== context.claimMethod ||
            s.claimPosition !== context.claimPosition ||
            s.selectedCategory !== context.category))
      )
        return null;
      const old = s.records.find(r => r.content === content);
      if (old) {
        if (claimCode && old.claimCode && old.claimCode !== claimCode)
          return { conflict: true, id: old.id };
        if (claimCode && !old.claimCode) {
          old.claimCode = claimCode;
          return { updated: true, ticket: old };
        }
        return { duplicate: true, ticket: old };
      }
      const r = {
        id: s.next++,
        content,
        claimCode,
        time: new Date().toISOString(),
        note: '',
        category,
        opened: false,
        bound: false
      };
      s.records.push(r);
      return { ticket: r };
    });
    if (!result || !current()) return;
    last = identity;
    if (result.conflict)
      message('领取码与已有记录冲突 · 编号 ' + fmt(result.id) + '，请核对后手动修改', true);
    else scanFeedback(result);
  } catch (e) {}
}
function node(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function renderCategories() {
  normalizeSettings(state);
  const list = $('categories');
  list.replaceChildren();
  for (const category of state.categories) {
    const button = node('button', 'category-option', category);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(category === state.selectedCategory));
    button.onclick = async () => {
      invalidateScan();
      try {
        await mutate(s => {
          normalizeSettings(s);
          if (s.categories.includes(category)) s.selectedCategory = category;
        });
      } catch (e) {}
    };
    list.append(button);
  }
  $('soundEnabled').checked = state.soundEnabled;
}
function recordCategory(r) {
  const label = node('label', 'record-category');
  label.append(node('span', '', '分类'));
  const select = node('select');
  select.setAttribute('aria-label', '记录 ' + fmt(r.id) + ' 分类');
  const values = [...new Set(['', ...state.categories, ...(r.category ? [r.category] : [])])];
  for (const value of values) {
    const option = node('option', '', value || '未设置');
    option.value = value;
    select.append(option);
  }
  select.value = r.category || '';
  select.onchange = async () => {
    select.disabled = true;
    await updateTicket(r.id, 'category', select.value);
    render();
  };
  label.append(select);
  return label;
}
function categoryNames(text) {
  const names = [
    ...new Set(
      text
        .split(/\r?\n/)
        .map(v => v.trim())
        .filter(Boolean)
    )
  ];
  if (!names.length) throw Error('至少保留一个分类');
  if (names.length > 50 || names.some(v => v.length > 50))
    throw Error('最多 50 个分类，每个名称不超过 50 字');
  return names;
}
$('manageCategories').onclick = () => {
  $('categoryNames').value = state.categories.join('\n');
  $('categoryError').textContent = '';
  $('categoryDialog').showModal();
};
$('saveCategories').onclick = async () => {
  try {
    const names = categoryNames($('categoryNames').value);
    invalidateScan();
    await mutate(s => {
      normalizeSettings(s);
      s.categories = names;
      if (!names.includes(s.selectedCategory)) s.selectedCategory = names[0];
    });
    $('categoryDialog').close();
  } catch (e) {
    $('categoryError').textContent = e.message;
  }
};
$('soundEnabled').onchange = async () => {
  const enabled = $('soundEnabled').checked;
  if (enabled) prepareAudio();
  try {
    await mutate(s => {
      s.soundEnabled = enabled;
    });
  } catch (e) {
    renderCategories();
  }
};
function ticketURL(content) {
  try {
    const url = new URL(content);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch (e) {
    return null;
  }
}
function ticketLink(ticket, text, className) {
  const url = ticketURL(ticket.content);
  if (!url) return null;
  const link = node('a', className, text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.onclick = () => {
    if (ticket.claimCode) void copyText(ticket.claimCode).catch(() => {});
    void updateTicket(ticket.id, 'opened', true);
  };
  return link;
}
async function updateTicket(id, field, value) {
  try {
    await mutate(s => {
      const r = s.records.find(r => r.id === id);
      if (r) {
        const timestamp = field === 'opened' ? 'openedAt' : field === 'bound' ? 'boundAt' : null;
        if (timestamp) {
          if (!value) r[timestamp] = null;
          else if (!r[field]) r[timestamp] = new Date().toISOString();
        }
        r[field] = value;
      }
    });
    return true;
  } catch (e) {
    return false;
  }
}
function eventTime(label, value) {
  const time = node(
    'time',
    'event-time',
    label + '：' + (value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未记录')
  );
  if (value) time.dateTime = value;
  return time;
}
function ticketControls(r) {
  const controls = node('div', 'ticket-controls');
  controls.append(node('span', r.opened ? 'opened' : 'unopened', r.opened ? '已打开' : '未打开'));
  const label = node('label', 'binding');
  const input = node('input');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  input.setAttribute('aria-label', '记录 ' + fmt(r.id) + ' 已绑定实名');
  input.checked = !!r.bound;
  input.onchange = async () => {
    input.disabled = true;
    await updateTicket(r.id, 'bound', input.checked);
    render();
  };
  label.append(input, node('span', '', '已实名'));
  controls.append(label);
  if (r.claimCode) controls.append(node('span', 'claim-preview', '领取码 ' + r.claimCode));
  return controls;
}
const filterFields = {
  bound: {
    label: '绑定状态',
    options: () => [
      ['false', '未绑定'],
      ['true', '已绑定']
    ]
  },
  category: {
    label: '分类',
    options: () =>
      [
        ...new Set([
          ...state.categories,
          ...state.records.map(r => r.category || ''),
          ...(filters.category || [])
        ])
      ].map(value => [value, value || '未设置'])
  },
  opened: {
    label: '打开状态',
    options: () => [
      ['false', '未打开'],
      ['true', '已打开']
    ]
  }
};
let filters = {};
function filteredRecords(records, query, conditions) {
  const q = query.trim().toLowerCase();
  return records.filter(
    r =>
      (!q ||
        r.content.toLowerCase().includes(q) ||
        fmt(r.id).includes(q) ||
        (r.claimCode || '').includes(q)) &&
      Object.entries(conditions).every(
        ([field, values]) =>
          !values.length ||
          values.includes(field === 'category' ? r.category || '' : String(!!r[field]))
      )
  );
}
function renderFilters() {
  const add = $('addFilter'),
    groups = $('filterGroups');
  add.replaceChildren();
  const placeholder = node('option', '', '＋ 添加筛选');
  placeholder.value = '';
  add.append(placeholder);
  for (const [field, definition] of Object.entries(filterFields)) {
    if (field in filters) continue;
    const option = node('option', '', definition.label);
    option.value = field;
    add.append(option);
  }
  add.value = '';
  add.disabled = Object.keys(filters).length === Object.keys(filterFields).length;
  groups.replaceChildren();
  for (const [field, values] of Object.entries(filters)) {
    const definition = filterFields[field],
      group = node('fieldset', 'filter-group');
    group.append(node('legend', '', definition.label));
    const choices = node('div', 'filter-choices');
    for (const [value, text] of definition.options()) {
      const label = node('label', 'filter-choice'),
        input = node('input');
      input.type = 'checkbox';
      input.value = value;
      input.checked = values.includes(value);
      input.onchange = () => {
        filters[field] = input.checked
          ? [...filters[field], value]
          : filters[field].filter(v => v !== value);
        render();
      };
      label.append(input, node('span', '', text));
      choices.append(label);
    }
    const remove = node('button', 'remove-filter', '移除');
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除' + definition.label + '筛选');
    remove.onclick = () => {
      delete filters[field];
      render();
    };
    group.append(choices, remove);
    groups.append(group);
  }
  $('clearFilters').disabled = !Object.keys(filters).length;
}
$('addFilter').onchange = () => {
  const field = $('addFilter').value;
  if (filterFields[field]) {
    filters[field] = [];
    render();
  }
};
$('clearFilters').onclick = () => {
  filters = {};
  render();
};
for (const panelId of ['scanSettings', 'recordFilters']) {
  const panel = $(panelId);
  const toggle = $(panelId + 'Toggle');
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
  };
}
function claimDirection(position) {
  return position === 'below' ? '下方' : '右侧';
}
function claimHint() {
  return `请拍全二维码与${claimDirection(state.claimPosition)}的领取码`;
}
function renderScanSettings() {
  const dual = state.scanMode === 'both';
  $('scanMode').value = state.scanMode;
  $('claimPosition').value = state.claimPosition;
  $('claimPositionSetting').hidden = !dual;
  $('claimMethod').value = state.claimMethod;
  $('claimMethodSetting').hidden = !dual;
  $('viewport').classList.toggle('dual-mode', dual);
  $('scanHint').textContent = dual ? claimHint() : '将二维码放入取景框';
  $('scanPrivacy').textContent =
    dual && state.claimMethod === 'api'
      ? '领取码裁图会发送给 DeepSeek，扫码记录保存在本机。'
      : '摄像头画面在本机处理，扫码记录保存在本机。';
}
const expandedRecords = new Set();
function recordDetails(r) {
  const details = node('div', 'row-details');
  details.id = 'record-details-' + r.id;
  details.append(recordCategory(r), claimControl(r));

  const note = node('div', 'note-actions');
  const edit = node('button', '', r.note ? '编辑备注' : '添加备注');
  edit.type = 'button';
  edit.onclick = () => {
    editId = r.id;
    $('editTitle').textContent = '备注 · ' + fmt(r.id);
    $('note').value = r.note || '';
    $('editor').showModal();
  };
  note.append(edit);
  if (r.note) note.append(node('div', 'note', r.note));
  details.append(note);

  const info = node('div', 'rowinfo');
  info.append(eventTime('扫描', r.time));
  if (r.opened) info.append(eventTime('首次打开', r.openedAt));
  if (r.bound) info.append(eventTime('绑定', r.boundAt));
  const del = node('button', '', '删除');
  del.type = 'button';
  del.setAttribute('aria-label', '删除记录 ' + fmt(r.id));
  del.onclick = async () => {
    if (confirm('删除记录 ' + fmt(r.id) + '？其他编号不会改变。')) {
      try {
        await mutate(s => {
          s.records = s.records.filter(x => x.id !== r.id);
        });
        expandedRecords.delete(r.id);
        last = '';
        message('已删除 ' + fmt(r.id) + '，编号不会复用');
      } catch (e) {}
    }
  };
  info.append(del);
  details.append(info);
  return details;
}
function render() {
  renderScanSettings();
  renderCategories();
  renderFilters();
  const q = $('search').value.trim().toLowerCase();
  const hasFilters = Object.values(filters).some(values => values.length);
  const tools = $('recordFiltersToggle');
  const isFiltering = Boolean(q || hasFilters);
  tools.classList.toggle('has-active-filters', isFiltering);
  tools.setAttribute('aria-label', tools.title + (isFiltering ? '（筛选中）' : ''));
  $('next').textContent = fmt(state.next);
  $('export').disabled = !state.records.length;
  const rows = filteredRecords(state.records, q, filters).sort((a, b) => b.id - a.id);
  $('matchCount').textContent =
    '符合条件 ' + rows.length + ' 条 / 共 ' + state.records.length + ' 条';
  const list = $('list');
  list.replaceChildren();
  if (!rows.length) {
    list.append(
      node(
        'div',
        'empty',
        q || hasFilters ? '没有匹配的记录' : '暂无扫描记录'
      )
    );
    return;
  }
  const f = document.createDocumentFragment();
  for (const r of rows) {
    const row = node('article', 'row');
    row.append(node('div', 'num', fmt(r.id)));
    const body = node('div');
    const link = ticketLink(r, r.content, 'content ticket-link');
    if (link) {
      const characters = Array.from(r.content);
      const tail = characters.splice(-10).join('');
      link.replaceChildren(
        node('span', 'link-start', characters.join('')),
        node('span', 'link-end', tail)
      );
      link.setAttribute('aria-label', r.content);
    }
    body.append(link || node('div', 'content', r.content));
    body.append(ticketControls(r));
    const details = recordDetails(r);
    const toggle = node('button', 'panel-toggle row-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-controls', details.id);
    const setExpanded = expanded => {
      row.classList.toggle('row-expanded', expanded);
      details.hidden = !expanded;
      toggle.setAttribute('aria-expanded', String(expanded));
      const label = (expanded ? '收起' : '展开') + '记录 ' + fmt(r.id) + ' 详情';
      toggle.setAttribute('aria-label', label);
      toggle.title = label;
    };
    setExpanded(expandedRecords.has(r.id));
    toggle.onclick = () => {
      if (details.hidden) expandedRecords.add(r.id);
      else expandedRecords.delete(r.id);
      setExpanded(expandedRecords.has(r.id));
    };
    row.append(body, toggle, details);
    f.append(row);
  }
  list.append(f);
}
$('editor').addEventListener('close', async () => {
  if ($('editor').returnValue === 'save') {
    try {
      await mutate(s => {
        const r = s.records.find(r => r.id === editId);
        if (r) r.note = $('note').value;
      });
    } catch (e) {}
  }
});
$('search').oninput = render;
function csvCell(v) {
  v = String(v);
  if (/^[\s]*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v)) v = "'" + v;
  return '"' + v.replace(/"/g, '""') + '"';
}
function makeCSV() {
  return (
    '\ufeff' +
    [
      [
        '流水编号',
        '二维码内容',
        '扫描时间',
        '备注',
        '已打开',
        '已绑定实名',
        '打开时间',
        '绑定时间',
        '分类',
        '领取码'
      ]
        .map(csvCell)
        .join(','),
      ...state.records.map(r =>
        [
          '\t' + fmt(r.id),
          r.content,
          new Date(r.time).toLocaleString('zh-CN', { hour12: false }),
          r.note,
          r.opened ? '是' : '否',
          r.bound ? '是' : '否',
          r.openedAt || '',
          r.boundAt || '',
          r.category || '',
          r.claimCode ? '\t' + r.claimCode : ''
        ]
          .map((v, i) => (i === 0 || (i === 9 && v) ? '"' + v + '"' : csvCell(v)))
          .join(',')
      )
    ].join('\r\n')
  );
}
function parseCSV(text) {
  text = text.replace(/^\ufeff/, '');
  const rows = [];
  let row = [],
    cell = '',
    quoted = false,
    closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else cell += c;
      continue;
    }
    if (c === '"') {
      if (cell || closed) throw Error('CSV 引号格式错误');
      quoted = true;
    } else if (c === ',' || c === '\r' || c === '\n') {
      row.push(cell);
      cell = '';
      closed = false;
      if (c !== ',') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        rows.push(row);
        row = [];
      }
    } else {
      if (closed) throw Error('CSV 引号后存在多余字符');
      cell += c;
    }
  }
  if (quoted) throw Error('CSV 引号未闭合');
  if (cell || row.length || closed) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter(r => r.some(v => v !== ''));
}
function importRecords(text) {
  const rows = parseCSV(text);
  const header = rows.shift();
  const old = ['流水编号', '二维码内容', '扫描时间', '备注'];
  const current = [...old, '已打开', '已绑定实名'];
  if (
    !header ||
    ![
      old,
      current,
      [...current, '打开时间', '绑定时间'],
      [...current, '打开时间', '绑定时间', '分类'],
      [...current, '打开时间', '绑定时间', '分类', '领取码']
    ].some(h => h.length === header.length && h.every((v, i) => v === header[i]))
  )
    throw Error('表头不匹配，请使用本工具导出的 CSV');
  const flag = v => {
    if (v === '是') return true;
    if (v === '否') return false;
    throw Error('状态必须为“是”或“否”');
  };
  return rows.map((cells, index) => {
    if (cells.length !== header.length) throw Error('第 ' + (index + 2) + ' 行列数不正确');
    const [id, raw, time, rawNote] = cells;
    const unescape = v => (/^'[\s]*[=+\-@]/.test(v) || /^'[\t\r\n]/.test(v) ? v.slice(1) : v);
    const content = unescape(raw),
      note = unescape(rawNote);
    const numeric = id.trim();
    const date = new Date(
      time.replace(
        /^(\d{4})\/(\d{1,2})\/(\d{1,2})/,
        (_, y, m, d) => y + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0')
      )
    );
    if (
      !/^\d+$/.test(numeric) ||
      !Number.isSafeInteger(Number(numeric)) ||
      Number(numeric) < 1 ||
      Number(numeric) >= Number.MAX_SAFE_INTEGER ||
      !content ||
      !Number.isFinite(date.getTime())
    )
      throw Error('第 ' + (index + 2) + ' 行编号、内容或时间无效');
    const opened = cells.length >= 6 ? flag(cells[4]) : false,
      bound = cells.length >= 6 ? flag(cells[5]) : false;
    const timestamp = (value, active) => {
      if (!value) return null;
      if (
        !active ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) ||
        !Number.isFinite(Date.parse(value))
      )
        throw Error('第 ' + (index + 2) + ' 行状态时间无效');
      return new Date(value).toISOString();
    };
    return {
      id: Number(numeric),
      content,
      time: date.toISOString(),
      note,
      opened,
      bound,
      openedAt: timestamp(cells[6], opened),
      boundAt: timestamp(cells[7], bound),
      category: cells[8] ? unescape(cells[8]) : '',
      claimCode: validateClaimCode((cells[9] || '').trim())
    };
  });
}
function mergeRecords(s, records) {
  let added = 0,
    skipped = 0;
  const contents = new Set(s.records.map(r => r.content)),
    ids = new Set(s.records.map(r => r.id));
  for (const source of records) {
    if (contents.has(source.content)) {
      skipped++;
      continue;
    }
    let id = source.id;
    if (ids.has(id)) id = s.next;
    while (ids.has(id)) id++;
    if (!Number.isSafeInteger(id + 1)) throw Error('编号超出范围');
    s.records.push({ ...source, id });
    s.next = Math.max(s.next, id + 1);
    ids.add(id);
    contents.add(source.content);
    added++;
  }
  return { added, skipped };
}
$('import').onclick = () => $('csvFile').click();
$('csvFile').onchange = async () => {
  const file = $('csvFile').files[0];
  if (!file) return;
  const button = $('import');
  button.disabled = true;
  try {
    const records = importRecords(await file.text());
    const result = await mutate(s => mergeRecords(s, records));
    message('导入完成：新增 ' + result.added + ' 条，跳过重复 ' + result.skipped + ' 条');
  } catch (e) {
    message('导入失败：' + e.message, true);
  } finally {
    button.disabled = false;
    $('csvFile').value = '';
  }
};
$('export').onclick = () => {
  try {
    state = read();
  } catch (e) {}
  const a = document.createElement('a'),
    url = URL.createObjectURL(new Blob([makeCSV()], { type: 'text/csv;charset=utf-8;' }));
  a.href = url;
  a.download = '扫码记录_' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};
function syncPreviewRatio() {
  const { videoWidth, videoHeight } = $('video');
  if (running && videoWidth && videoHeight) {
    $('viewport').style.setProperty('--preview-ratio', String(videoWidth / videoHeight));
  }
}
$('video').onresize = syncPreviewRatio;
function stop() {
  invalidateScan();
  running = false;
  session++;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
  $('video').srcObject = null;
  $('viewport').style.removeProperty('--preview-ratio');
  $('placeholder').hidden = false;
  $('start').textContent = state.records.length ? '⌁ 继续扫描' : '⌁ 开始扫描';
  $('status').textContent = '已暂停';
}
async function start() {
  if (starting) return;
  if (running) {
    stop();
    message('扫描已暂停，记录已保存在本机');
    return;
  }
  if (!storageOK) {
    message('本地存储不可用，暂不能扫描。', true);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    message('当前环境不支持摄像头。请通过 HTTPS 在 Chrome 或 Safari 中打开。', true);
    return;
  }
  if (state.soundEnabled) prepareAudio();
  starting = true;
  $('start').disabled = true;
  const mySession = ++session;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 960 },
        aspectRatio: { ideal: 4 / 3 }
      }
    });
    if (mySession !== session) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    $('video').srcObject = stream;
    await $('video').play();
    if (mySession !== session) return;
    running = true;
    syncPreviewRatio();
    $('placeholder').hidden = true;
    $('start').textContent = 'Ⅱ 暂停扫描';
    $('status').textContent = '● 扫描中';
    message(
      state.scanMode === 'both'
        ? claimHint() + '，识别成功后自动保存'
        : '对准二维码，识别后将自动保存'
    );
    loop(mySession);
  } catch (e) {
    stop();
    const reasons = {
      NotAllowedError: '摄像头权限未开启，请在浏览器设置中允许访问。',
      NotFoundError: '没有找到可用摄像头。',
      NotReadableError: '摄像头被其他应用占用，请关闭后重试。'
    };
    message(reasons[e.name] || '摄像头启动失败，请重试或使用系统浏览器打开。', true);
  } finally {
    starting = false;
    $('start').disabled = false;
  }
}
const canvas = $('canvas'),
  ctx = canvas.getContext('2d', { willReadFrequently: true });
const captureCanvas = document.createElement('canvas'),
  captureContext = captureCanvas.getContext('2d', { willReadFrequently: true });
function validateClaimCode(value) {
  const code = String(value).normalize('NFKC').trim();
  if (code && !/^\d+$/.test(code)) throw Error('领取码只能包含数字');
  return code;
}
async function copyText(text) {
  await navigator.clipboard.writeText(text);
}

const ID_RE =
  /(?<!\d)([1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)/g;
const NAME_RE = /(?<!\p{Script=Han})(\p{Script=Han}{2,4}(?:[·•・]\p{Script=Han}{1,4})*)(?!\p{Script=Han})/gu;
const LABELS_RE =
  /(?:客户|旅客|乘客|游客)?(?:持证人(?:姓名)?|姓名|名字|公民身份号码|身份证件?(?:号码|号)?|证件(?:号码|号)|出生日期|日期|生日|有效期|签发机关|住址|地址|性别|民族|订单(?:号|编号)?)\s*[:：=]?/gu;
const STOP_RE =
  /^(?:姓名|名字|持证人|客户|旅客|乘客|游客|身份|证件|号码|日期|生日|出生|签发|有效|住址|地址|性别|民族|公民)$/u;

function isValidId(id) {
  if (!/^\d{17}[\dX]$/.test(id)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += Number(id[i]) * weights[i];
  return '10X98765432'[sum % 11] === id[17];
}

/** @returns {{ name?: string, idNumber?: string }[]} */
function extractIdentities(text) {
  if (!text) return [];
  const clean = text.replace(/\p{Cf}/gu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*[①-⑳㉑-㊿]/gmu, '')
    .normalize('NFKC')
    .replace(LABELS_RE, ' ');

  const ids = [];
  for (const match of clean.matchAll(ID_RE)) {
    const idNumber = match[1].toUpperCase();
    if (isValidId(idNumber)) ids.push({ idNumber, index: match.index });
  }

  const names = [];
  for (const match of clean.matchAll(NAME_RE)) {
    const name = match[1];
    if (!STOP_RE.test(name)) names.push({ name, index: match.index });
  }

  const used = new Set();
  const records = [];
  for (const id of ids) {
    let closest = null;
    let closestDistance = Infinity;
    for (const candidate of names) {
      if (used.has(candidate)) continue;
      const distance = Math.abs(candidate.index - id.index);
      if (distance < closestDistance) {
        closest = candidate;
        closestDistance = distance;
      }
    }
    if (closest) {
      used.add(closest);
      records.push({ name: closest.name, idNumber: id.idNumber });
    } else {
      records.push({ idNumber: id.idNumber });
    }
  }
  for (const candidate of names) {
    if (!used.has(candidate)) records.push({ name: candidate.name });
  }
  return records;
}
function identityRow({ name, idNumber }) {
  const row = node('div', 'identity-row');
  const status = node('span', 'clipboard-status');
  status.setAttribute('role', 'status');
  const tail = idNumber?.slice(-4);
  const fields = [
    ['姓名', name, name],
    ['身份证', idNumber, tail && '尾号 ' + tail]
  ];
  for (const [label, value, detail] of fields) {
    const button = node('button', '', detail ? label + ' · ' + detail : label + '未匹配');
    button.type = 'button';
    button.disabled = !value;
    if (value) {
      button.setAttribute(
        'aria-label',
        `复制${label}，${name || '姓名未匹配'}${tail ? '，身份证尾号 ' + tail : ''}`
      );
      button.onclick = async () => {
        status.textContent = '';
        try {
          await copyText(value);
          status.textContent = label + '已复制';
        } catch {
          status.textContent = '复制失败，请检查浏览器剪贴板权限';
        }
      };
    }
    row.append(button);
  }
  row.append(status);
  return row;
}
function setIdentityResultsExpanded(expanded) {
  const toggle = $('toggleIdentityResults');
  $('identityResults').hidden = !expanded;
  toggle.textContent = expanded ? '收起结果' : '展开结果';
  toggle.setAttribute('aria-expanded', String(expanded));
}
function showIdentityResults(text) {
  const results = $('identityResults');
  const identities = extractIdentities(text);
  const hasMatches = identities.length > 0;
  results.replaceChildren();
  for (const identity of identities) results.append(identityRow(identity));
  $('extractIdentity').textContent = hasMatches ? '重新提取' : '提取证件';
  $('toggleIdentityResults').hidden = !hasMatches;
  setIdentityResultsExpanded(hasMatches);
  $('identityStatus').textContent = !hasMatches && text.trim() ? '未匹配到姓名或身份证号' : '';
}
const extractIdentityButton = $('extractIdentity');
const identityPaste = $('identityPaste');
let identityPressTimer;
let identityReadPending = false;
function cancelIdentityPress() {
  clearTimeout(identityPressTimer);
}
function openIdentityPaste() {
  cancelIdentityPress();
  extractIdentityButton.hidden = true;
  identityPaste.hidden = false;
  $('identityStatus').textContent = '请长按输入框或使用快捷键粘贴';
  identityPaste.focus();
}
extractIdentityButton.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  identityPressTimer = setTimeout(openIdentityPaste, 550);
};
extractIdentityButton.onpointerup = cancelIdentityPress;
extractIdentityButton.onpointerleave = cancelIdentityPress;
extractIdentityButton.onpointercancel = cancelIdentityPress;
extractIdentityButton.oncontextmenu = event => {
  event.preventDefault();
  openIdentityPaste();
};
$('toggleIdentityResults').onclick = () => {
  const expanded = $('identityResults').hidden;
  setIdentityResultsExpanded(expanded);
  identityPaste.hidden = !extractIdentityButton.hidden || !expanded;
};
identityPaste.oninput = event => {
  if (event.isComposing) return;
  const text = identityPaste.value;
  identityPaste.value = '';
  if (text.trim()) showIdentityResults(text);
};
extractIdentityButton.onclick = async () => {
  if (extractIdentityButton.hidden || identityReadPending) return;
  const clipboard = navigator.clipboard;
  if (typeof clipboard?.readText !== 'function') {
    $('identityStatus').textContent = '无法读取剪贴板，可长按「提取证件」手动粘贴';
    return;
  }

  identityReadPending = true;
  try {
    const text = await clipboard.readText();
    if (extractIdentityButton.hidden) return;
    showIdentityResults(text);
    if (!text.trim()) $('identityStatus').textContent = '剪贴板没有可提取的文本，请先复制文字';
  } finally {
    identityReadPending = false;
  }
};

let claimEditId = null;
function claimControl(r) {
  const group = node('div', 'claim-control');
  const code = r.claimCode;
  group.append(node('span', '', '领取码：' + (code || '未记录')));
  const button = node('button', '', code ? '修改' : '补填');
  button.type = 'button';
  button.setAttribute('aria-label', '编辑记录 ' + fmt(r.id) + ' 领取码');
  button.onclick = () => {
    claimEditId = r.id;
    $('claimTitle').textContent = '领取码 · ' + fmt(r.id);
    $('claimInput').value = code || '';
    $('claimError').textContent = '';
    $('claimDialog').showModal();
  };
  if (code) {
    const copy = node('button', '', '复制');
    copy.type = 'button';
    copy.setAttribute('aria-label', '复制记录 ' + fmt(r.id) + ' 的领取码');
    const status = node('span');
    status.setAttribute('role', 'status');
    copy.onclick = async () => {
      status.textContent = '';
      try {
        await copyText(code);
        status.textContent = '已复制';
      } catch {
        status.textContent = '复制失败，请手动复制';
      }
    };
    group.append(copy, button, status);
  } else {
    group.append(button);
  }
  return group;
}
$('saveClaim').onclick = async () => {
  try {
    const code = validateClaimCode($('claimInput').value);
    invalidateScan();
    if (await updateTicket(claimEditId, 'claimCode', code)) $('claimDialog').close();
  } catch (e) {
    $('claimError').textContent = e.message;
  }
};
$('scanMode').onchange = async () => {
  const mode = $('scanMode').value;
  if (!['qr', 'both'].includes(mode)) return;
  invalidateScan();
  try {
    await mutate(s => {
      s.scanMode = mode;
    });
    message(mode === 'both' ? claimHint() : '仅二维码模式：识别后立即保存');
  } catch (e) {
    render();
  }
};
$('claimPosition').onchange = async () => {
  const position = $('claimPosition').value;
  if (!['right', 'below'].includes(position)) return;
  invalidateScan();
  try {
    await mutate(s => {
      s.claimPosition = position;
    });
    message(claimHint());
  } catch (e) {
    render();
  }
};
$('claimMethod').onchange = async () => {
  const method = $('claimMethod').value;
  invalidateScan();
  try {
    await mutate(s => {
      s.claimMethod = method;
    });
    message(method === 'api' ? '领取码识别已切换至 DeepSeek API' : '领取码识别已切换至本地');
  } catch (e) {
    render();
  }
};
function loadOCRScript() {
  if (window.Tesseract) return Promise.resolve();
  if (!ocrScriptPromise)
    ocrScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/ocr/tesseract.min.js';
      script.onload = () => resolve();
      script.onerror = () => {
        script.remove();
        reject(Error('OCR 脚本加载失败'));
      };
      document.head.append(script);
    }).catch(e => {
      ocrScriptPromise = null;
      throw e;
    });
  return ocrScriptPromise;
}
async function getOCRWorker() {
  if (!ocrWorkerPromise)
    ocrWorkerPromise = (async () => {
      await loadOCRScript();
      const base = new URL('vendor/ocr/', document.baseURI).href;
      const worker = await window.Tesseract.createWorker('chi_sim', 1, {
        workerPath: base + 'worker.min.js',
        corePath: base + 'core',
        langPath: base + 'lang',
        workerBlobURL: false,
        errorHandler: () => {}
      });
      try {
        await worker.setParameters({
          tessedit_pageseg_mode: '6',
          preserve_interword_spaces: '1',
          user_defined_dpi: '300'
        });
        return worker;
      } catch (e) {
        await worker.terminate();
        throw e;
      }
    })().catch(e => {
      ocrWorkerPromise = null;
      throw e;
    });
  return ocrWorkerPromise;
}
let ocrDebugGeneration = 0;
$('ocrDebugEnabled').onchange = () => {
  $('ocrDebug').hidden = !$('ocrDebugEnabled').checked;
  ocrDebugGeneration++;
  $('ocrDebugAttempts').replaceChildren();
  $('ocrDebugQR').textContent = '';
  $('ocrDebugStatus').textContent = '等待下一次识别；请选择“二维码＋领取码”模式。';
};
function debugOCRAttempt(surface, method) {
  if (!$('ocrDebugEnabled').checked) return null;
  const card = node('div', 'ocr-debug-attempt');
  const caption = node(
    'p',
    '',
    method + ' · ' + surface.width + ' × ' + surface.height + ' · 识别中…'
  );
  const preview = document.createElement('canvas');
  preview.width = surface.width;
  preview.height = surface.height;
  preview.setAttribute('aria-label', '校正后的领取码裁图');
  preview.getContext('2d').drawImage(surface, 0, 0);
  const text = node('pre', '', '等待识别结果…');
  card.append(caption, preview, text);
  $('ocrDebugAttempts').append(card);
  return { caption, text, generation: ocrDebugGeneration };
}
function claimSurface(crop) {
  const surface = document.createElement('canvas');
  surface.width = crop.width;
  surface.height = crop.height;
  surface.getContext('2d').putImageData(new ImageData(crop.data, crop.width, crop.height), 0, 0);
  return surface;
}
async function recognizeClaimByApi(surface, signal, compressLargePng) {
  let image = await new Promise(resolve => surface.toBlob(resolve, 'image/png'));
  if (!image) throw Error('领取码裁图生成失败');
  if (compressLargePng && image.size > claimPngUploadThreshold) {
    const jpeg = await new Promise(resolve => surface.toBlob(resolve, 'image/jpeg', claimJpegQuality));
    if (jpeg?.type === 'image/jpeg' && jpeg.size < image.size) image = jpeg;
  }

  const response = await fetch('api/claim-code', { method: 'POST', body: image, signal });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    if (typeof result?.error === 'string') throw Error(result.error);
    if (!result?.error && (response.status === 404 || response.status === 405)) {
      throw Error('当前部署未启用领取码 API');
    }

    const messages = {
      401: 'DeepSeek API 鉴权失败',
      402: 'DeepSeek API 余额不足',
      403: 'DeepSeek API 鉴权失败',
      429: 'DeepSeek API 请求过于频繁'
    };
    const message = messages[response.status] || 'DeepSeek API 请求失败';
    throw Error(`${message}（HTTP ${response.status}）`);
  }

  const choice = result?.choices?.[0];
  if (choice?.finish_reason === 'stop' && typeof choice.message?.content === 'string') {
    const code = choice.message.content.trim();
    if (code === 'NONE') return '';
    if (/^\d+$/.test(code)) return code;
  }
  throw Error('领取码 API 返回格式无效');
}
async function scanClaim(content, frame, location, context) {
  if (ocrBusy || !scanContextCurrent(context)) return;
  const now = Date.now();
  if (claimApiScan?.content === content) claimApiScan.lastSeenAt = now;
  else claimApiScan = null;

  // Once acknowledged, don't recognize the same stationary QR again.
  if (last && JSON.parse(last)[0] === content) {
    lastAt = now;
    return;
  }
  const useApi = context.claimMethod === 'api';
  const apiScan = useApi
    ? (claimApiScan ??= { content, attempts: 0, retryAt: 0, lastSeenAt: now })
    : null;
  if (apiScan && (apiScan.attempts >= maxClaimApiAttempts || now < apiScan.retryAt)) return;
  const firstApiAttempt = apiScan?.attempts === 0;

  ocrBusy = true;
  const current = () => scanContextCurrent(context);
  const method = useApi ? 'DeepSeek API' : '本地 OCR';
  try {
    if ($('ocrDebugEnabled').checked) {
      $('ocrDebugAttempts').replaceChildren();
      $('ocrDebugQR').textContent = '二维码：' + content;
      $('ocrDebugStatus').textContent = '二维码已识别，正在准备领取码识别…';
    }
    message('已识别二维码，正在通过' + method + '识别领取码…');
    const worker = useApi ? null : await getOCRWorker();
    if (!current()) return;
    const recognize = async crop => {
      const surface = claimSurface(crop);
      const debug = debugOCRAttempt(surface, method);
      const started = performance.now();
      if ($('ocrDebugEnabled').checked)
        $('ocrDebugStatus').textContent = '正在识别校正后的领取码裁图…';
      const result = useApi
        ? { text: await recognizeClaimByApi(surface, claimRequest.signal, firstApiAttempt) }
        : (await worker.recognize(surface)).data;
      if (current() && debug && debug.generation === ocrDebugGeneration) {
        const confidence = useApi ? '' : ' · 置信度 ' + result.confidence;
        debug.caption.textContent =
          `${method} · ${surface.width} × ${surface.height}${confidence} · ` +
          Math.round(performance.now() - started) + ' ms';
        debug.text.textContent = result.text || '（未识别到领取码）';
      }
      return result.text;
    };
    if (apiScan) {
      claimRequest = new AbortController();
      apiScan.attempts++;
    }
    const code = useApi
      ? await recognize(
          TicketOCR.claimCrop(frame, location, firstApiAttempt ? 840 : 1400, context.claimPosition)
        )
      : await TicketOCR.recognizeClaim(frame, location, recognize, current, context.claimPosition);
    if (!current()) return;
    const retryLimitMessage =
      apiScan?.attempts === maxClaimApiAttempts
        ? '未识别到领取码，已达自动重试上限。请移开二维码后重新扫描。'
        : '';
    if ($('ocrDebugEnabled').checked)
      $('ocrDebugStatus').textContent = code
        ? '提取到领取码：' + code
        : retryLimitMessage || '未提取到唯一领取码，等待新画面重试';
    if (code) await record(content, code, context);
    else {
      if (apiScan) apiScan.retryAt = Date.now() + claimApiRetryDelayMs;
      message(
        retryLimitMessage ||
          `尚未识别到唯一领取码，请拍清二维码${claimDirection(context.claimPosition)}的文字，暂未保存`
      );
    }
  } catch (e) {
    if (!useApi) {
      const failed = ocrWorkerPromise;
      ocrWorkerPromise = null;
      if (failed) failed.then(worker => worker.terminate()).catch(() => {});
    }
    if (current()) {
      const detail = useApi ? e.message : '本地 OCR 加载或识别失败';
      if ($('ocrDebugEnabled').checked) $('ocrDebugStatus').textContent = detail;
      stop();
      message(detail + '，暂未保存。请点击继续扫描重试。', true);
    }
  } finally {
    // No frames are checked while an API request is pending.
    if (apiScan) apiScan.lastSeenAt = Date.now();
    claimRequest = null;
    ocrBusy = false;
  }
}
async function loop(id) {
  if (!running || id !== session) return;
  const v = $('video');
  try {
    if (v.readyState >= 2 && !ocrBusy) {
      const context = scanContext();
      // Capture once; QR coordinates and OCR pixels must belong to this same frame.
      const snapshot = context.mode === 'both' ? captureCanvas : v;
      if (context.mode === 'both') {
        snapshot.width = v.videoWidth;
        snapshot.height = v.videoHeight;
        captureContext.drawImage(v, 0, 0);
      }
      const scale = Math.min(1, 900 / v.videoWidth);
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      ctx.drawImage(snapshot, 0, 0, canvas.width, canvas.height);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const result = jsQR(pixels.data, pixels.width, pixels.height, {
        inversionAttempts: 'attemptBoth'
      });
      const content = result?.data;
      if (typeof content === 'string' && (context.mode === 'qr' ? content : content.trim())) {
        if (context.mode === 'qr') await record(content, '', context);
        else {
          const location = {};
          for (const name of [
            'topLeftCorner',
            'topRightCorner',
            'bottomRightCorner',
            'bottomLeftCorner'
          ])
            location[name] = {
              x: (result.location[name].x * snapshot.width) / canvas.width,
              y: (result.location[name].y * snapshot.height) / canvas.height
            };
          await scanClaim(
            content,
            captureContext.getImageData(0, 0, snapshot.width, snapshot.height),
            location,
            context
          );
        }
      } else {
        const now = Date.now();
        if (now - lastAt > qrDisappearanceMs) last = '';
        if (claimApiScan && now - claimApiScan.lastSeenAt > qrDisappearanceMs) claimApiScan = null;
      }
    }
  } catch (e) {
    if (id === session) {
      stop();
      message('识别发生错误，请重新开始扫描。', true);
    }
    return;
  }
  if (running && id === session) setTimeout(() => loop(id), 160);
}
$('start').onclick = start;
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (running || starting)) stop();
});
window.addEventListener('pagehide', stop);
window.addEventListener('storage', e => {
  if (e.key === KEY) {
    try {
      invalidateScan();
      state = read();
      render();
    } catch (e) {
      stop();
      message('本地数据读取失败，请保留现有页面并导出。', true);
    }
  }
});
render();

function siteCode(address) {
  const url = new URL(address);
  url.hash = '';
  const code = qrcode(0, 'M');
  code.addData(url.href);
  code.make();
  return { address: url.href, code };
}
$('share').onclick = () => {
  try {
    const { address, code } = siteCode(window.location.href);
    const canvas = $('shareCode'),
      ctx = canvas.getContext('2d');
    const quiet = 4,
      scale = 6,
      size = code.getModuleCount();
    canvas.width = canvas.height = (size + quiet * 2) * scale;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let row = 0; row < size; row++)
      for (let col = 0; col < size; col++)
        if (code.isDark(row, col))
          ctx.fillRect((col + quiet) * scale, (row + quiet) * scale, scale, scale);
    $('shareAddress').textContent = address;
    $('shareDialog').showModal();
  } catch (e) {
    message('网站二维码生成失败，当前地址可能过长。', true);
  }
};
