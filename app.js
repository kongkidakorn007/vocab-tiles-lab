'use strict';
/* ===== ค่าที่ปรับได้ ===== */
const NEW_PER_SESSION = 10;   // คำใหม่ต่อรอบ
const MAX_PER_SESSION = 30;   // จำนวนคำสูงสุดต่อรอบ

/* ===== Storage ===== */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('vtl_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('vtl_' + k, JSON.stringify(v)); }
};
const S = {
  config: LS.get('config', { url: '', token: '' }),
  decks: LS.get('decks', []),
  items: LS.get('items', []),
  progress: LS.get('progress', {}),  // item_id -> ข้อมูล SRS
  dirty: LS.get('dirty', []),        // item_id ที่ยังไม่ได้ส่งขึ้นชีต
  logs: LS.get('logs', []),          // คิว attempt_logs
  lastSync: LS.get('lastSync', null),
  view: 'home',
  session: null
};
function save() {
  ['config', 'decks', 'items', 'progress', 'dirty', 'logs', 'lastSync'].forEach(k => LS.set(k, S[k]));
  updateStatus();
}

/* ===== Utils ===== */
const $app = document.getElementById('app');
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  children.flat().forEach(c => {
    if (c == null || c === false) return;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  });
  return el;
}
function render(...nodes) { $app.replaceChildren(...nodes); window.scrollTo(0, 0); }
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 2800);
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const nowISO = () => new Date().toISOString();
function shuffle(a) { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const itemsOf = deckId => S.items.filter(i => String(i.deck_id) === String(deckId) && i.term && i.meaning);
const getP = id => S.progress[String(id)];
const isDue = item => { const p = getP(item.item_id); return !p || new Date(p.due_at).getTime() <= Date.now(); };

function updateStatus(text) {
  const el = document.getElementById('netStatus');
  const pending = S.logs.length + S.dirty.length;
  el.textContent = text || ((navigator.onLine ? 'ออนไลน์' : 'ออฟไลน์') + (pending ? ` · รอส่ง ${pending}` : ''));
}

/* ===== SRS: SM-2 ===== */
function sm2(itemId, grade) {               // grade 0–5
  const id = String(itemId);
  const p = getP(id) || {};
  let ef = parseFloat(p.ease_factor) || 2.5;
  let interval = parseFloat(p.interval_days) || 0;
  let reps = parseInt(p.repetitions) || 0;
  let dueMs;
  if (grade < 3) {                          // ตอบผิดหรือลืม: เริ่มนับใหม่ แล้วทบทวนอีกครั้งใน 10 นาที
    reps = 0; interval = 0; dueMs = Date.now() + 10 * 60 * 1000;
  } else {
    reps += 1;
    interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(interval * ef);
    dueMs = Date.now() + interval * 86400000;
  }
  ef = Math.max(1.3, ef + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)));
  S.progress[id] = {
    item_id: id, ease_factor: ef.toFixed(2), interval_days: String(interval), repetitions: String(reps),
    due_at: new Date(dueMs).toISOString(), last_reviewed_at: nowISO(), updated_at: nowISO()
  };
  if (!S.dirty.includes(id)) S.dirty.push(id);
  save();
}
function logAttempt(itemId, mode, correct, grade, ms) {
  S.logs.push({ log_id: uid(), item_id: String(itemId), mode, correct: correct ? '1' : '0',
                grade: String(grade), duration_ms: String(ms), created_at: nowISO() });
  save();
}

/* ===== Sync ===== */
async function api(method, body) {
  const { url, token } = S.config;
  const isGet = method === 'GET';
  const full = isGet ? `${url}?token=${encodeURIComponent(token)}&t=${Date.now()}` : url;
  const opt = isGet ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // เลี่ยง CORS preflight
    body: JSON.stringify(body)
  };
  const res = await fetch(full, opt);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('เซิร์ฟเวอร์ไม่ได้ตอบเป็น JSON (ตรวจ URL หรือการ Deploy)'); }
  if (!data.ok) throw new Error(data.error === 'unauthorized' ? 'Token ไม่ถูกต้อง' : data.error);
  return data;
}

let syncing = false;
async function sync(silent = false) {
  if (!S.config.url || !S.config.token) { if (!silent) toast('กรุณาตั้งค่า URL และ Token ก่อน'); return; }
  if (!navigator.onLine) { if (!silent) toast('ตอนนี้ออฟไลน์ ข้อมูลถูกเก็บไว้ในเครื่องแล้ว'); return; }
  if (syncing) return;
  syncing = true; updateStatus('กำลัง Sync...');
  try {
    // 1) ส่งข้อมูลที่ค้างอยู่ขึ้นชีต
    if (S.logs.length || S.dirty.length) {
      const logs = S.logs.slice();
      const progress = S.dirty.map(id => S.progress[id]).filter(Boolean);
      await api('POST', { action: 'push', token: S.config.token, logs, progress });
      const sentLogs = new Set(logs.map(l => l.log_id));
      const snap = Object.fromEntries(progress.map(p => [p.item_id, p.updated_at]));
      S.logs = S.logs.filter(l => !sentLogs.has(l.log_id));
      S.dirty = S.dirty.filter(id => snap[id] === undefined || S.progress[id].updated_at !== snap[id]);
      save();
    }
    // 2) ดึงข้อมูลล่าสุดลงมา และรวมกับข้อมูลในเครื่อง โดยใช้ updated_at ที่ใหม่กว่า
    const d = await api('GET');
    S.decks = d.decks; S.items = d.vocab_items;
    const merged = {};
    d.srs_progress.forEach(p => { merged[String(p.item_id)] = p; });
    Object.values(S.progress).forEach(p => {
      const s = merged[p.item_id];
      if (!s || (p.updated_at || '') > (s.updated_at || '')) merged[p.item_id] = p;
    });
    S.progress = merged;
    S.lastSync = nowISO(); save();
    if (!silent) toast('Sync สำเร็จ ✓');
  } catch (e) {
    toast('Sync ไม่สำเร็จ: ' + e.message);
  } finally {
    syncing = false; updateStatus();
    if (S.view === 'home') renderHome();
  }
}

/* ===== หน้าหลัก ===== */
function renderHome() {
  if (!S.config.url || !S.config.token) return renderSettings();
  S.view = 'home';
  const pending = S.logs.length + S.dirty.length;
  const head = h('div', { class: 'card' },
    h('div', { class: 'muted' }, 'Sync ล่าสุด: ' + (S.lastSync ? new Date(S.lastSync).toLocaleString('th-TH') : 'ยังไม่เคย')),
    h('div', { class: 'muted' }, `รอส่งขึ้นชีต: ${pending} รายการ`),
    h('div', { class: 'row', style: 'margin-top:10px' },
      h('button', { class: 'btn', onclick: () => sync() }, 'Sync'),
      h('button', { class: 'btn sec', onclick: renderSettings }, 'ตั้งค่า')));
  const list = S.decks.length ? S.decks.map(d => {
    const items = itemsOf(d.deck_id);
    const due = items.filter(i => getP(i.item_id) && isDue(i)).length;
    const fresh = items.filter(i => !getP(i.item_id)).length;
    return h('div', { class: 'card' },
      h('h3', {}, d.name || d.deck_id),
      d.description ? h('div', { class: 'muted' }, d.description) : null,
      h('div', { class: 'muted', style: 'margin:6px 0 10px' }, `ทั้งหมด ${items.length} คำ · ถึงกำหนด ${due} · ใหม่ ${fresh}`),
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => startSession(d.deck_id, 'flash') }, 'ทบทวน (การ์ด)'),
        h('button', { class: 'btn g4', onclick: () => startSession(d.deck_id, 'tiles') }, 'โหมด Tiles')));
  }) : [h('div', { class: 'card muted' }, 'ยังไม่มีข้อมูล กด Sync เพื่อดึงคำศัพท์จาก Google Sheets')];
  render(head, ...list);
}

/* ===== ตั้งค่า ===== */
function renderSettings() {
  S.view = 'settings';
  const url = h('input', { placeholder: 'https://script.google.com/macros/s/.../exec', value: S.config.url });
  const tok = h('input', { placeholder: 'Token', value: S.config.token, type: 'password' });
  render(
    h('div', { class: 'card' },
      h('h3', {}, 'ตั้งค่าการเชื่อมต่อ'),
      h('label', {}, 'Web App URL'), url,
      h('label', {}, 'Token'), tok,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: async () => {
          const u = url.value.trim(), t = tok.value.trim();
          if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(u)) return toast('URL ต้องขึ้นต้นด้วย https://script.google.com และลงท้ายด้วย /exec');
          if (!t) return toast('กรุณาใส่ Token');
          S.config = { url: u, token: t }; save();
          await sync(); renderHome();
        } }, 'บันทึกและ Sync'),
        S.config.url ? h('button', { class: 'btn sec', onclick: renderHome }, 'กลับ') : null)),
    h('div', { class: 'card' },
      h('h3', {}, 'ล้างข้อมูลในเครื่อง'),
      h('p', { class: 'muted' }, 'ใช้เมื่อต้องการเริ่มใหม่ ข้อมูลที่ยังไม่ได้ Sync จะหายไป'),
      h('button', { class: 'btn g1', onclick: () => {
        if (confirm('ยืนยันล้างข้อมูลทั้งหมดในเครื่อง?')) { localStorage.clear(); location.reload(); }
      } }, 'ล้างข้อมูล')));
}

/* ===== รอบการท่อง ===== */
function startSession(deckId, mode) {
  const items = itemsOf(deckId);
  if (mode === 'tiles' && items.length < 4) return toast('โหมด Tiles ต้องมีอย่างน้อย 4 คำในชุด');
  const due = shuffle(items.filter(i => getP(i.item_id) && isDue(i)));
  const fresh = items.filter(i => !getP(i.item_id)).slice(0, NEW_PER_SESSION);
  let queue = [...due, ...fresh].slice(0, MAX_PER_SESSION);
  let practice = false;
  if (!queue.length) {
    if (!confirm('ยังไม่มีคำที่ถึงกำหนดทบทวน\nต้องการฝึกซ้ำแบบไม่นับใน SRS ไหม?')) return;
    queue = shuffle(items).slice(0, 20); practice = true;
  }
  S.session = { deckId, mode, queue, pool: items, total: queue.length, done: 0, wrong: new Set(), practice };
  nextCard();
}
function nextCard() {
  const s = S.session;
  if (!s.queue.length) return renderSummary();
  s.current = s.queue[0]; s.shownAt = Date.now();
  s.mode === 'tiles' ? renderTiles() : renderFlash();
}
function answer(grade, correct) {
  const s = S.session, item = s.current;
  s.queue.shift();
  if (!s.practice) sm2(item.item_id, grade);
  logAttempt(item.item_id, s.mode, correct, grade, Date.now() - s.shownAt);
  if (grade < 3) { s.wrong.add(item.item_id); s.queue.push(item); }  // ตอบผิด: นำกลับไปถามท้ายรอบ
  else s.done++;
  nextCard();
}
function sessionHeader() {
  const s = S.session;
  return [
    h('div', { class: 'row', style: 'justify-content:space-between;align-items:center;margin-bottom:8px' },
      h('span', { class: 'muted' }, `${s.done}/${s.total}` + (s.practice ? ' · โหมดฝึก' : '')),
      h('button', { class: 'btn sec', style: 'flex:0 0 auto', onclick: () => { if (confirm('ออกจากรอบนี้?')) finishSession(); } }, 'ออก')),
    h('div', { class: 'bar' }, h('div', { style: `width:${s.total ? (s.done / s.total) * 100 : 0}%` }))
  ];
}

/* โหมดการ์ด */
function renderFlash() {
  S.view = 'session';
  const it = S.session.current;
  const back = h('div', { class: 'hidden' },
    h('div', { class: 'meaning' }, it.meaning),
    it.example ? h('div', { class: 'example' }, it.example) : null,
    h('div', { class: 'grades' },
      [[1, 'ลืม', 'g1'], [3, 'ยาก', 'g3'], [4, 'จำได้', 'g4'], [5, 'ง่าย', 'g5']]
        .map(([g, t, c]) => h('button', { class: 'btn ' + c, onclick: () => answer(g, g >= 3) }, t))));
  const showBtn = h('button', { class: 'btn', style: 'width:100%;margin-top:16px',
    onclick: () => { back.classList.remove('hidden'); showBtn.remove(); } }, 'แสดงคำตอบ');
  render(...sessionHeader(), h('div', { class: 'card' }, h('div', { class: 'term' }, it.term), back, showBtn));
}

/* โหมด Tiles */
function renderTiles() {
  S.view = 'session';
  const s = S.session, it = s.current;
  let cands = s.pool.filter(x => x.meaning !== it.meaning);
  if (new Set(cands.map(x => x.meaning)).size < 3) cands = S.items.filter(x => x.meaning && x.meaning !== it.meaning);
  const wrongs = shuffle([...new Set(cands.map(x => x.meaning))]).slice(0, 3);
  const options = shuffle([it.meaning, ...wrongs]);
  let locked = false;
  const tiles = options.map(m => h('button', { class: 'tile', onclick: e => {
    if (locked) return; locked = true;
    const ok = m === it.meaning;
    const ms = Date.now() - s.shownAt;
    tiles.forEach(t => { if (t.textContent === it.meaning) t.classList.add('ok'); });
    if (!ok) e.currentTarget.classList.add('bad');
    setTimeout(() => answer(ok ? (ms < 4000 ? 5 : 4) : 1, ok), ok ? 700 : 1600);
  } }, m));
  render(...sessionHeader(), h('div', { class: 'card' },
    h('div', { class: 'term' }, it.term),
    h('div', { class: 'muted', style: 'text-align:center' }, 'เลือกความหมายที่ถูกต้อง'),
    h('div', { class: 'tiles' }, tiles)));
}

/* สรุปผล */
function renderSummary() {
  const s = S.session; S.view = 'summary';
  const first = s.total - s.wrong.size;
  render(h('div', { class: 'card' },
    h('h3', {}, 'จบรอบแล้ว 🎉'),
    h('div', { class: 'stat' }, `${first}/${s.total}`),
    h('div', { class: 'muted', style: 'text-align:center' }, 'ตอบถูกตั้งแต่ครั้งแรก'),
    h('button', { class: 'btn', style: 'width:100%;margin-top:16px', onclick: finishSession }, 'กลับหน้าหลัก')));
  sync(true);
}
function finishSession() { S.session = null; renderHome(); sync(true); }

/* ===== เริ่มต้นแอป ===== */
window.addEventListener('online', () => { updateStatus(); sync(true); });
window.addEventListener('offline', () => updateStatus());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(console.error);
updateStatus();
renderHome();
if (S.config.url && navigator.onLine) sync(true);
