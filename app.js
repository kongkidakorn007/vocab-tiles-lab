'use strict';
/* Vocab Tiles Lab — app.js v2 (ไม่มี Token/ความลับในโค้ด) */

/* ===== ค่าที่ปรับได้ ===== */
const APP_VERSION = '2.0.0';
const NEW_PER_SESSION = 10;
const MAX_PER_SESSION = 30;
const PUSH_BATCH = 200;
const FETCH_TIMEOUT_MS = 20000;
const PREFIX = 'vtl_';
const URL_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[^/\s]+|macros)\/s\/[\w-]+\/exec$/;

/* ===== Storage: ใช้เฉพาะคีย์ vtl_ เพราะ github.io ใช้ origin ร่วมกับ repo อื่น ===== */
const LS = {
  get(k, d) { try { const v = localStorage.getItem(PREFIX + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch { toast('พื้นที่เก็บข้อมูลในเครื่องเต็ม กรุณา Sync'); } },
  clearAll() { Object.keys(localStorage).filter(k => k.startsWith(PREFIX)).forEach(k => localStorage.removeItem(k)); }
};
const asArr = v => (Array.isArray(v) ? v : []);
const asObj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

const S = {
  config: { url: '', token: '', ...asObj(LS.get('config', {})) },
  decks: asArr(LS.get('decks', [])),
  items: asArr(LS.get('items', [])),
  progress: asObj(LS.get('progress', {})),
  dirty: asArr(LS.get('dirty', [])),
  logs: asArr(LS.get('logs', [])),
  warnings: asArr(LS.get('warnings', [])),
  lastSync: LS.get('lastSync', null),
  lastError: '',
  view: 'home',
  session: null,
  syncing: false,
  keys: null
};
S.dirty = S.dirty.filter(id => S.progress[id]);           // แก้ "รอส่ง" ค้างถาวร
const ALL_KEYS = ['config', 'decks', 'items', 'progress', 'dirty', 'logs', 'warnings', 'lastSync'];
function persist(keys = ALL_KEYS) { keys.forEach(k => LS.set(k, S[k])); updateStatus(); }

/* ===== Utils ===== */
const $ = id => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'disabled') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  kids.flat(Infinity).forEach(c => { if (c != null && c !== false) el.append(c instanceof Node ? c : String(c)); });
  return el;
}
function render(...nodes) {
  S.keys = null;
  $('app').replaceChildren(...nodes.flat(Infinity).filter(Boolean));
  window.scrollTo(0, 0);
}
function toast(msg) {
  const t = $('toast'); if (!t) return;
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 3200);
}
const uid = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const nowISO = () => new Date().toISOString();
const ms = s => { const t = Date.parse(s); return Number.isNaN(t) ? 0 : t; };
function shuffle(a) { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const getP = id => S.progress[String(id)];
const isDue = id => { const p = getP(id); return !p || ms(p.due_at) <= Date.now(); }; // วันที่เสีย = ถึงกำหนด
const itemsOf = deckId => S.items.filter(i => i.deck_id === String(deckId));
const pendingCount = () => S.logs.length + S.dirty.length;
const uniqueMeanings = list => [...new Set(list.map(x => x.meaning))];

function updateStatus(text) {
  const el = $('netStatus'); if (!el) return;
  const n = pendingCount();
  el.textContent = text || (navigator.onLine ? 'ออนไลน์' : 'ออฟไลน์') + (n ? ` · รอส่ง ${n}` : '');
  el.dataset.state = text ? 'busy' : !navigator.onLine ? 'off' : n ? 'pending' : 'ok';
}

/* ===== SRS: SM-2 ===== */
function sm2(itemId, grade) {
  const id = String(itemId), p = getP(id) || {};
  let ef = Number(p.ease_factor); if (!Number.isFinite(ef)) ef = 2.5;
  let interval = Number(p.interval_days); if (!Number.isFinite(interval) || interval < 0) interval = 0;
  let reps = parseInt(p.repetitions, 10); if (!Number.isFinite(reps) || reps < 0) reps = 0;
  let due;
  if (grade < 3) { reps = 0; interval = 0; due = Date.now() + 10 * 60 * 1000; }   // ลืม: ทบทวนใหม่ใน 10 นาที
  else {
    reps += 1;
    interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.max(1, Math.round(interval * ef));
    due = Date.now() + interval * 86400000;
  }
  ef = Math.min(5, Math.max(1.3, ef + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02))));
  const t = nowISO();
  S.progress[id] = {
    item_id: id, ease_factor: ef.toFixed(2), interval_days: String(interval), repetitions: String(reps),
    due_at: new Date(due).toISOString(), last_reviewed_at: t, updated_at: t
  };
  if (!S.dirty.includes(id)) S.dirty.push(id);
}
function logAttempt(itemId, mode, correct, grade, spent) {
  S.logs.push({ log_id: uid(), item_id: String(itemId), mode, correct: correct ? '1' : '0',
                grade: String(grade), duration_ms: String(Math.max(0, spent)), created_at: nowISO() });
}

/* ===== API ===== */
const ERR = {
  unauthorized: 'Token ไม่ถูกต้อง',
  server_not_setup: 'ยังไม่ได้รัน setup ใน Apps Script',
  unknown_action: 'Apps Script ยังเป็นเวอร์ชันเก่า ให้ Deploy แบบ New version',
  'unknown action': 'Apps Script ยังเป็นเวอร์ชันเก่า ให้ Deploy แบบ New version',
  bad_json: 'ส่งข้อมูลผิดรูปแบบ',
  busy: 'เซิร์ฟเวอร์ไม่ว่าง ลองใหม่อีกครั้ง',
  batch_too_large: 'ข้อมูลรอส่งมากเกินไป',
  missing_sheet: 'ไม่พบแท็บในชีต (รัน setup)',
  schema_mismatch: 'หัวคอลัมน์ในชีตไม่ตรงกับระบบ'
};
function errText(code) {
  const s = String(code || 'unknown'), i = s.indexOf(':');
  const key = i < 0 ? s : s.slice(0, i);
  return ERR[key] ? ERR[key] + (i < 0 ? '' : ' — ' + s.slice(i + 1)) : s;
}
async function api(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  let text;
  try {
    const res = await fetch(S.config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // simple request = ไม่มี CORS preflight
      body: JSON.stringify({ ...payload, token: S.config.token }),
      cache: 'no-store', redirect: 'follow', credentials: 'omit', signal: ctrl.signal
    });
    text = await res.text();
  } catch (e) {
    throw new Error(e.name === 'AbortError'
      ? 'หมดเวลาเชื่อมต่อ ลองใหม่อีกครั้ง'
      : 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ (ตรวจเน็ต, URL และสิทธิ์ Who has access = Anyone)');
  } finally { clearTimeout(timer); }
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('เซิร์ฟเวอร์ไม่ได้ตอบเป็น JSON (ตรวจว่าใช้ URL /exec และ Deploy แล้ว)'); }
  if (!data || data.ok !== true) throw new Error(errText(data && data.error));
  return data;
}

/* ===== Sync: ส่ง Outbox ก่อน แล้วค่อยดึง ===== */
async function pushAll() {
  S.dirty = S.dirty.filter(id => S.progress[id]);
  while (S.logs.length || S.dirty.length) {
    const logs = S.logs.slice(0, PUSH_BATCH);
    const progress = S.dirty.slice(0, PUSH_BATCH).map(id => ({ ...S.progress[id] }));
    await api({ action: 'push', logs, progress });
    const sent = new Set(logs.map(l => l.log_id));
    const snap = new Map(progress.map(p => [p.item_id, p.updated_at]));
    S.logs = S.logs.filter(l => !sent.has(l.log_id));
    // ถ้าระหว่างส่งมีการท่องคำเดิมซ้ำ (updated_at เปลี่ยน) ให้คงไว้ส่งรอบถัดไป
    S.dirty = S.dirty.filter(id => !snap.has(id) || (S.progress[id] && S.progress[id].updated_at !== snap.get(id)));
    persist(['logs', 'dirty']);
  }
}
function applyPull(d) {
  if (!Array.isArray(d.decks) || !Array.isArray(d.vocab_items) || !Array.isArray(d.srs_progress)) {
    throw new Error('รูปแบบข้อมูลจากเซิร์ฟเวอร์ไม่ถูกต้อง');
  }
  const str = v => (v == null ? '' : String(v)).trim();
  const deckIds = new Set();
  S.decks = d.decks
    .map(x => ({ deck_id: str(x.deck_id), name: str(x.name), description: str(x.description) }))
    .filter(x => x.deck_id && !deckIds.has(x.deck_id) && deckIds.add(x.deck_id));

  const seen = new Set(); let dup = 0, orphan = 0, incomplete = 0;
  S.items = [];
  d.vocab_items.forEach(x => {
    const it = { item_id: str(x.item_id), deck_id: str(x.deck_id), term: str(x.term), meaning: str(x.meaning), example: str(x.example) };
    if (!it.item_id || !it.term || !it.meaning) { incomplete++; return; }
    if (seen.has(it.item_id)) { dup++; return; }
    seen.add(it.item_id);
    if (!deckIds.has(it.deck_id)) orphan++;
    S.items.push(it);
  });
  const w = [];
  if (dup) w.push(`พบ item_id ซ้ำ ${dup} แถว (ใช้แถวแรก ข้ามแถวที่ซ้ำ)`);
  if (orphan) w.push(`มี ${orphan} คำที่ deck_id ไม่ตรงกับแท็บ decks จึงไม่แสดงในชุดใด`);
  if (incomplete) w.push(`มี ${incomplete} แถวที่ขาด item_id, term หรือ meaning จึงถูกข้าม`);
  S.warnings = w;

  const merged = {};
  d.srs_progress.forEach(p => { const id = str(p.item_id); if (id) merged[id] = { ...p, item_id: id }; });
  Object.values(S.progress).forEach(p => {
    const id = str(p && p.item_id); if (!id) return;
    const s = merged[id];
    if (!s || ms(p.updated_at) > ms(s.updated_at)) merged[id] = p;   // เทียบเวลาจริง ไม่เทียบ string
  });
  S.progress = merged;
}
async function sync({ silent = false } = {}) {
  if (!S.config.url || !S.config.token) { if (!silent) toast('กรุณาตั้งค่า URL และ Token ก่อน'); return false; }
  if (!navigator.onLine) { if (!silent) toast('ออฟไลน์อยู่ ข้อมูลเก็บไว้ในเครื่องแล้ว'); return false; }
  if (S.syncing) { if (!silent) toast('กำลัง Sync อยู่'); return false; }
  S.syncing = true; updateStatus('กำลัง Sync…');
  try {
    await pushAll();
    applyPull(await api({ action: 'pull' }));
    S.lastSync = nowISO(); S.lastError = '';
    persist();
    if (!silent) toast('Sync สำเร็จ ✓');
    return true;
  } catch (e) {
    S.lastError = 'Sync ไม่สำเร็จ: ' + e.message;
    if (!silent) toast(S.lastError);
    return false;
  } finally {
    S.syncing = false; updateStatus();
    if (S.view === 'home') renderHome();
  }
}

/* ===== หน้าหลัก ===== */
function renderHome() {
  if (!S.config.url || !S.config.token) return renderSettings();
  S.view = 'home';
  const n = pendingCount();
  const dueAll = S.items.filter(i => getP(i.item_id) && isDue(i.item_id)).length;
  const last = S.lastSync ? new Date(S.lastSync).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' }) : 'ยังไม่เคย';
  const hero = h('section', { class: 'card hero' },
    h('div', { class: 'hero-row' },
      h('div', {}, h('p', { class: 'eyebrow' }, 'ถึงกำหนดทบทวน'), h('p', { class: 'big' }, `${dueAll} คำ`)),
      h('button', { class: 'btn btn-soft btn-sm', disabled: S.syncing, onclick: () => sync() }, S.syncing ? 'กำลัง Sync…' : '⟳ Sync')),
    h('p', { class: 'muted small' }, `Sync ล่าสุด ${last}` + (n ? ` · รอส่ง ${n} รายการ` : '')),
    S.lastError ? h('p', { class: 'alert alert-bad' }, S.lastError) : null,
    S.warnings.map(w => h('p', { class: 'alert alert-warn' }, w)));
  const decks = S.decks.length ? S.decks.map(deckCard) : h('section', { class: 'card empty' },
    h('p', { class: 'emoji', 'aria-hidden': 'true' }, '📭'),
    h('p', { class: 'muted' }, 'ยังไม่มีชุดคำศัพท์ กด Sync เพื่อดึงข้อมูลจาก Google Sheets'));
  render(hero, h('h2', { class: 'section-title' }, 'ชุดคำศัพท์'), decks,
    h('div', { class: 'footer-actions' }, h('button', { class: 'btn btn-ghost btn-sm', onclick: renderSettings }, '⚙ ตั้งค่า')));
}
function deckCard(d) {
  const items = itemsOf(d.deck_id);
  const due = items.filter(i => getP(i.item_id) && isDue(i.item_id)).length;
  const fresh = items.filter(i => !getP(i.item_id)).length;
  return h('section', { class: 'card' },
    h('h3', {}, d.name || d.deck_id),
    d.description ? h('p', { class: 'muted small' }, d.description) : null,
    h('div', { class: 'chips' },
      h('span', { class: 'chip' }, `${items.length} คำ`),
      due ? h('span', { class: 'chip chip-due' }, `ถึงกำหนด ${due}`) : null,
      fresh ? h('span', { class: 'chip chip-new' }, `ใหม่ ${fresh}`) : null),
    h('div', { class: 'row' },
      h('button', { class: 'btn btn-primary', onclick: () => startSession(d.deck_id, 'flash') }, 'ท่องการ์ด'),
      h('button', { class: 'btn btn-soft', onclick: () => startSession(d.deck_id, 'tiles') }, 'โหมด Tiles')));
}

/* ===== ตั้งค่า ===== */
function renderSettings() {
  S.view = 'settings';
  const hasCfg = !!(S.config.url && S.config.token);
  const url = h('input', { id: 'cfgUrl', type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
                           placeholder: 'https://script.google.com/macros/s/…/exec', value: S.config.url });
  const tok = h('input', { id: 'cfgTok', type: 'password', autocomplete: 'off', spellcheck: 'false',
                           placeholder: 'vtl_…', value: S.config.token });
  const eye = h('button', { class: 'btn btn-soft btn-sm', type: 'button', 'aria-label': 'แสดงหรือซ่อน Token',
                            onclick: () => { tok.type = tok.type === 'password' ? 'text' : 'password'; } }, '👁');
  const saveBtn = h('button', { class: 'btn btn-primary', onclick: async () => {
    const u = url.value.trim(), t = tok.value.trim();
    if (!URL_RE.test(u)) return toast('URL ต้องเป็นลิงก์ Web App ที่ลงท้ายด้วย /exec');
    if (t.length < 16) return toast('Token สั้นเกินไป (ดูได้จากฟังก์ชัน showToken ใน Apps Script)');
    S.config = { url: u, token: t }; S.lastError = ''; persist(['config']);
    if (!navigator.onLine) { toast('บันทึกแล้ว จะ Sync เมื่อกลับมาออนไลน์'); return renderHome(); }
    saveBtn.disabled = true; saveBtn.textContent = 'กำลังทดสอบ…';
    if (await sync()) renderHome();
    else { saveBtn.disabled = false; saveBtn.textContent = 'บันทึกและทดสอบ'; }
  } }, 'บันทึกและทดสอบ');

  render(
    h('section', { class: 'card' },
      h('h2', {}, 'ตั้งค่าการเชื่อมต่อ'),
      h('p', { class: 'muted small' }, 'ข้อมูลนี้เก็บเฉพาะในเครื่องนี้ ไม่ถูกอัปโหลดขึ้น GitHub'),
      h('div', { class: 'field' },
        h('label', { for: 'cfgUrl' }, 'Web App URL'), url,
        h('p', { class: 'hint' }, 'จาก Apps Script → Deploy → Web app (ลงท้ายด้วย /exec)')),
      h('div', { class: 'field' },
        h('label', { for: 'cfgTok' }, 'Token'), h('div', { class: 'input-row' }, tok, eye),
        h('p', { class: 'hint' }, 'ดูได้จาก Apps Script → รันฟังก์ชัน showToken → Execution log')),
      h('div', { class: 'row' }, saveBtn, hasCfg ? h('button', { class: 'btn', onclick: renderHome }, 'กลับ') : null)),
    h('section', { class: 'card' },
      h('h3', {}, 'ล้างข้อมูลในเครื่อง'),
      h('p', { class: 'muted small' }, 'ข้อมูลในชีตไม่หาย แต่รายการที่ยังไม่ได้ Sync จะหายถาวร'),
      h('div', { class: 'row' }, h('button', { class: 'btn btn-danger', onclick: () => {
        const n = pendingCount();
        if (!confirm(n ? `ยังมี ${n} รายการที่ยังไม่ได้ Sync จะหายถาวร ยืนยันไหม?` : 'ยืนยันล้างข้อมูลในเครื่อง?')) return;
        LS.clearAll(); location.reload();
      } }, 'ล้างข้อมูลในเครื่อง'))),
    h('p', { class: 'version' }, `Vocab Tiles Lab v${APP_VERSION}`));
}

/* ===== รอบการท่อง ===== */
function startSession(deckId, mode) {
  const items = itemsOf(deckId);
  if (!items.length) return toast('ชุดนี้ยังไม่มีคำศัพท์');
  let pool = items;
  if (mode === 'tiles' && uniqueMeanings(pool).length < 4) {
    pool = S.items;
    if (uniqueMeanings(pool).length < 4) return toast('โหมด Tiles ต้องมีความหมายที่ไม่ซ้ำกันอย่างน้อย 4 แบบ');
  }
  const due = shuffle(items.filter(i => getP(i.item_id) && isDue(i.item_id)));
  const fresh = items.filter(i => !getP(i.item_id)).slice(0, NEW_PER_SESSION);
  let queue = [...due, ...fresh].slice(0, MAX_PER_SESSION), practice = false;
  if (!queue.length) {
    if (!confirm('ยังไม่มีคำที่ถึงกำหนดทบทวน\nต้องการฝึกซ้ำแบบไม่นับใน SRS ไหม?')) return;
    queue = shuffle(items).slice(0, 20); practice = true;
  }
  S.session = { deckId, mode, queue, pool, total: queue.length, done: 0, wrong: new Set(), practice, busy: false };
  nextCard();
}
function nextCard() {
  const s = S.session; if (!s) return;
  s.busy = false;
  if (!s.queue.length) return renderSummary();
  s.current = s.queue[0]; s.shownAt = Date.now();
  s.mode === 'tiles' ? renderTiles() : renderFlash();
}
function answer(grade, correct) {
  const s = S.session; if (!s || s.busy) return;
  s.busy = true;
  const it = s.queue.shift();
  if (!s.practice) sm2(it.item_id, grade);
  logAttempt(it.item_id, s.mode, correct, grade, Date.now() - s.shownAt);
  if (grade < 3) { s.wrong.add(it.item_id); s.queue.push(it); }    // ผิด: วนกลับมาท้ายรอบ
  else s.done++;
  persist(['progress', 'dirty', 'logs']);
  nextCard();
}
function exitSession() {
  if (!confirm('ออกจากรอบนี้? คำที่ตอบไปแล้วถูกบันทึกไว้')) return;
  S.session = null; renderHome();
  if (pendingCount()) sync({ silent: true });
}
function sessionHeader() {
  const s = S.session;
  const fill = h('div', { class: 'bar-fill' });
  fill.style.width = `${s.total ? Math.round((s.done / s.total) * 100) : 0}%`;   // CSSOM ผ่าน CSP ได้
  return h('div', { class: 'session-head' },
    h('button', { class: 'btn btn-ghost btn-sm', 'aria-label': 'ออกจากรอบ', onclick: exitSession }, '✕'),
    h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': s.total, 'aria-valuenow': s.done }, fill),
    h('span', { class: 'muted small' }, `${s.done}/${s.total}`),
    s.practice ? h('span', { class: 'chip' }, 'ฝึก') : null);
}

/* โหมดการ์ด */
function renderFlash() {
  S.view = 'session';
  const it = S.session.current;
  const grades = [[1, 'ลืม', 'g-forget'], [3, 'ยาก', 'g-hard'], [4, 'จำได้', 'g-good'], [5, 'ง่าย', 'g-easy']];
  const back = h('div', { class: 'back', hidden: true },
    h('p', { class: 'meaning' }, it.meaning),
    it.example ? h('p', { class: 'example' }, it.example) : null,
    h('div', { class: 'grades' }, grades.map(([g, t, c], i) =>
      h('button', { class: `btn ${c}`, onclick: () => answer(g, g >= 3) }, t, h('span', { class: 'kbd' }, i + 1)))));
  const reveal = () => {
    if (!back.hidden) return;
    back.hidden = false; showBtn.remove();
    const first = back.querySelector('button'); if (first) first.focus({ preventScroll: true });
  };
  const showBtn = h('button', { class: 'btn btn-primary btn-block', onclick: reveal }, 'แสดงคำตอบ', h('span', { class: 'kbd' }, 'Space'));
  render(sessionHeader(), h('section', { class: 'card study' }, h('p', { class: 'term' }, it.term), back, showBtn));
  S.keys = e => {
    if ((e.key === ' ' || e.key === 'Enter') && back.hidden) { e.preventDefault(); reveal(); }
    else if (!back.hidden && /^[1-4]$/.test(e.key)) { const g = grades[Number(e.key) - 1][0]; answer(g, g >= 3); }
  };
}

/* โหมด Tiles */
function renderTiles() {
  S.view = 'session';
  const s = S.session, it = s.current;
  let cands = uniqueMeanings(s.pool).filter(m => m !== it.meaning);
  if (cands.length < 3) cands = uniqueMeanings(S.items).filter(m => m !== it.meaning);
  const options = shuffle([it.meaning, ...shuffle(cands).slice(0, 3)]);
  const feedback = h('p', { class: 'feedback', role: 'status', 'aria-live': 'polite' });
  let locked = false;
  const pick = (btn, m) => {
    if (locked) return; locked = true;
    const ok = m === it.meaning, spent = Date.now() - s.shownAt;
    tiles.forEach(t => { t.disabled = true; if (t.dataset.v === it.meaning) t.classList.add('is-ok'); });
    if (!ok) btn.classList.add('is-bad');
    feedback.textContent = ok ? 'ถูกต้อง! 🎉' : `คำตอบคือ “${it.meaning}”`;
    setTimeout(() => {
      if (S.session === s && s.current === it) answer(ok ? (spent < 4000 ? 5 : 4) : 1, ok);   // กัน race ตอนกดออก
    }, ok ? 650 : 1600);
  };
  const tiles = options.map((m, i) => {
    const b = h('button', { class: 'tile', 'data-v': m, onclick: () => pick(b, m) }, h('span', { class: 'kbd' }, i + 1), m);
    return b;
  });
  render(sessionHeader(), h('section', { class: 'card study' },
    h('p', { class: 'term' }, it.term),
    h('p', { class: 'prompt' }, 'เลือกความหมายที่ถูกต้อง'),
    h('div', { class: 'tiles' }, tiles), feedback));
  S.keys = e => { const i = Number(e.key) - 1; if (i >= 0 && i < tiles.length) pick(tiles[i], options[i]); };
}

/* สรุปผล */
function renderSummary() {
  const s = S.session; S.view = 'summary';
  const first = s.total - s.wrong.size;
  const pct = s.total ? Math.round((first / s.total) * 100) : 0;
  render(h('section', { class: 'card summary' },
    h('p', { class: 'emoji', 'aria-hidden': 'true' }, pct >= 80 ? '🌟' : pct >= 50 ? '👍' : '💪'),
    h('h2', {}, 'จบรอบแล้ว'),
    h('p', { class: 'stat' }, `${first}/${s.total}`),
    h('p', { class: 'muted' }, `ตอบถูกตั้งแต่ครั้งแรก ${pct}%`),
    h('button', { class: 'btn btn-primary btn-block', onclick: finishSession }, 'กลับหน้าหลัก')));
  S.keys = e => { if (e.key === 'Enter') { e.preventDefault(); finishSession(); } };
  sync({ silent: true });
}
function finishSession() { S.session = null; renderHome(); }

/* ===== เริ่มต้นแอป ===== */
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.key === 'Escape' && S.view === 'session') return exitSession();
  if (S.keys) S.keys(e);
});
window.addEventListener('online', () => { updateStatus(); sync({ silent: true }); });
window.addEventListener('offline', () => updateStatus());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && navigator.onLine && pendingCount()) sync({ silent: true });
});
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(err => console.warn('SW:', err)));
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

updateStatus();
renderHome();
if (S.config.url && S.config.token && navigator.onLine) sync({ silent: true });
