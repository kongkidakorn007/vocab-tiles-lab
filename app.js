'use strict';
/* Vocab Tiles Lab — app.js v3.1.1
 * Offline-first · IndexedDB (512px images) · Outbox Sync (LWW) · 7 Game Modes
 * Smart Distractor · SRS + Confidence · Duplicate Guard · Import/Export · Dashboard */

const APP_VERSION = '3.1.1';
const PREFIX = 'vtl3_';
const LEGACY_PREFIX = 'vtl_';
const PUSH_BATCH = 200;
const FETCH_TIMEOUT_MS = 25000;
const SLOW_MS = 5000;
const MAX_LOCAL_LOGS = 5000;
const URL_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[^/\s]+|macros)\/s\/[\w-]+\/exec$/;

const MODES = [
  { id: 'tile', ico: '🧩', name: 'Tile Reveal', desc: 'เปิดแผ่นป้ายคำใบ้ แล้วทายคำศัพท์' },
  { id: 'meaning', ico: '🔤', name: 'Word → Meaning', desc: 'เลือกความหมายด้วยตัวหลอกอัจฉริยะ' },
  { id: 'cloze', ico: '✍️', name: 'Cloze', desc: 'เติมคำในประโยค รองรับรูปผันคำ' },
  { id: 'clash', ico: '⚔️', name: 'Synonym Clash', desc: 'แยกคู่คำหน้าตาคล้าย/เคยสับสน' },
  { id: 'spell', ico: '⌨️', name: 'Spelling', desc: 'พิมพ์สะกดเอง พร้อมใบ้สลับตัวอักษร' },
  { id: 'pic_flash', ico: '🖼️', name: 'แฟลชการ์ดภาพ', desc: 'ดูรูป + ฟังเสียงปริศนา แล้วเลือกคำศัพท์' },
  { id: 'audio', ico: '🎧', name: 'Audio-First', desc: 'ฟังเสียงก่อนเลือกความหมาย' }
];
const MODE_MAP = Object.fromEntries(MODES.map(m => [m.id, m]));
const POS_LIST = ['', 'n.', 'v.', 'adj.', 'adv.', 'prep.', 'conj.', 'phr.', 'idiom'];

/* ===== LocalStorage ===== */
const LS = {
  get(k, d) {
    try { const v = localStorage.getItem(PREFIX + k); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch { toast('พื้นที่เก็บข้อมูลในเครื่องเต็ม กรุณา Sync/ล้างข้อมูลเก่า'); }
  },
  clearAll() {
    Object.keys(localStorage).filter(k => k.startsWith(PREFIX)).forEach(k => localStorage.removeItem(k));
  }
};

/* ===== IndexedDB สำหรับเก็บรูปภาพ (ย่อ 512px) ===== */
const IDB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('เบราว์เซอร์ไม่รองรับ IndexedDB'));
      const req = indexedDB.open('vtl_media_v3', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('images')) req.result.createObjectStore('images');
      };
      req.onsuccess = () => { this.db = req.result; resolve(this.db); };
      req.onerror = () => reject(req.error);
    });
  },
  async put(key, blob) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('images', 'readwrite');
      tx.objectStore('images').put(blob, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('images', 'readonly');
      const req = tx.objectStore('images').get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },
  async clear() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('images', 'readwrite');
      tx.objectStore('images').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
};
const imgUrlCache = new Map();

async function resizeImageFile(file, maxSize = 512) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('อ่านไฟล์รูปไม่สำเร็จ'));
      el.src = url;
    });
    const ratio = Math.min(1, maxSize / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * ratio));
    const h = Math.max(1, Math.round(img.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.82))
      || await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.84));
    const key = 'img_' + uid();
    await IDB.put(key, blob);
    return 'idb:' + key;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ===== Helpers ===== */
const asArr = v => (Array.isArray(v) ? v : []);
const asObj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const str = v => (v == null ? '' : String(v)).trim();
const uid = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const nowISO = () => new Date().toISOString();
const ms = s => { const t = Date.parse(s); return Number.isNaN(t) ? 0 : t; };
const isDel = x => !x || String(x.deleted || '0') === '1' || x.deleted === true;
const pKey = (itemId, mode) => `${itemId}||${mode}`;
const normWord = s => str(s).toLowerCase().replace(/\s+/g, ' ');
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
function shuffle(a) {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function levenshtein(a, b) {
  a = normWord(a); b = normWord(b);
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[n];
}
function parseTags(s) {
  return [...new Set(str(s).split(',').map(x => x.trim()).filter(Boolean))];
}
function getLevel(it) {
  const found = parseTags(it.tags).find(t => t.startsWith('level:'));
  return found ? found.slice(6) : '';
}
const IRREGULAR_FORMS = {
  be: ['am', 'is', 'are', 'was', 'were', 'been', 'being'],
  go: ['goes', 'went', 'gone', 'going'],
  do: ['does', 'did', 'done', 'doing'],
  have: ['has', 'had', 'having'],
  carry: ['carries', 'carried', 'carrying'],
  study: ['studies', 'studied', 'studying'],
  try: ['tries', 'tried', 'trying']
};

function maskWordInSentence(sentence, word) {
  const s = str(sentence), w = str(word);
  if (!s || !w) return s;
  const lowerW = w.toLowerCase();
  const variants = new Set([lowerW, ...(IRREGULAR_FORMS[lowerW] || [])]);
  const parts = w.split(/\s+/).map(p => {
    const lower = p.toLowerCase();
    if (lower.length > 3 && lower.endsWith('y') && !/[aeiou]y$/.test(lower)) {
      return escapeRegex(lower.slice(0, -1)) + '(?:y|ies|ied|ying)';
    }
    if (lower.length > 3 && lower.endsWith('e')) {
      return escapeRegex(lower.slice(0, -1)) + '(?:e|es|ed|ing|er|est|ly)?';
    }
    if (lower.length >= 3 && /[^aeiou][aeiou][^aeiouwxy]$/.test(lower)) {
      const last = lower.slice(-1);
      return escapeRegex(lower) + '(?:' + escapeRegex(last) + '?(?:ed|ing|er|est)|s|es)?';
    }
    return escapeRegex(lower) + '(?:s|es|ed|ing|er|est|ly|d)?';
  });
  variants.add(parts.join('\\s+'));
  const pattern = [...variants].map(v => v.includes('\\') ? v : escapeRegex(v)).join('|');
  const re = new RegExp('\\b(?:' + pattern + ')\\b', 'gi');
  return s.replace(re, '______');
}
function scrambleWord(w) {
  const chars = str(w).split('');
  if (chars.length <= 2) return chars.join(' ');
  let out = shuffle(chars);
  if (out.join('') === chars.join('')) out = chars.reverse();
  return out.join(' ');
}

/* ===== Media Helpers (Safe Image + IDB + Emoji Fallback) ===== */
const FAILED_IMAGE_URLS = new Set();

function isImageRefUrl(ref) {
  const s = str(ref);
  if (!s) return false;
  return /^(https?:\/\/|data:image\/|\.{0,2}\/|assets\/)/i.test(s) ||
    /\.(webp|png|jpe?g|gif|svg|avif)(\?.*)?$/i.test(s);
}

function fallbackEmojiByPos(pos) {
  const p = str(pos).toLowerCase();
  if (p.includes('v')) return '⚡';
  if (p.includes('adj')) return '✨';
  if (p.includes('adv')) return '🧭';
  return '📘';
}

function applyFallbackToMedia(wrap, fallbackEmoji) {
  wrap.classList.add('is-fallback');
  wrap.textContent = fallbackEmoji;
}

function renderMediaEl(imageRef, cls = 'thumb', opts = {}) {
  const wrap = h('div', { class: cls });
  const r = str(imageRef);
  const fallbackEmoji = opts.fallbackEmoji || fallbackEmojiByPos(opts.pos);

  if (!r) {
    applyFallbackToMedia(wrap, fallbackEmoji);
    return wrap;
  }

  if (r.startsWith('idb:')) {
    const key = r.slice(4);
    const cached = imgUrlCache.get(key);
    if (cached) {
      const img = h('img', { src: cached, alt: str(opts.word) });
      img.onerror = () => applyFallbackToMedia(wrap, fallbackEmoji);
      wrap.append(img);
    } else {
      applyFallbackToMedia(wrap, fallbackEmoji);
      IDB.get(key).then(blob => {
        if (!blob || !wrap.isConnected) return;
        const url = URL.createObjectURL(blob);
        imgUrlCache.set(key, url);
        const img = h('img', { src: url, alt: str(opts.word) });
        img.onerror = () => applyFallbackToMedia(wrap, fallbackEmoji);
        wrap.classList.remove('is-fallback');
        wrap.replaceChildren(img);
      }).catch(() => {});
    }
    return wrap;
  }

  if (!isImageRefUrl(r) || FAILED_IMAGE_URLS.has(r)) {
    const isEmoji = !isImageRefUrl(r);
    applyFallbackToMedia(wrap, isEmoji ? r : fallbackEmoji);
    return wrap;
  }

  const img = h('img', { src: r, alt: str(opts.word), loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => {
    FAILED_IMAGE_URLS.add(r);
    applyFallbackToMedia(wrap, fallbackEmoji);
  }, { once: true });
  wrap.append(img);
  return wrap;
}

function renderVocabMediaEl(item, cls = 'study-media pic-flash-media') {
  return renderMediaEl(item && item.image_ref, cls, {
    pos: item && item.pos,
    word: item && item.word
  });
}

/* ===== State + Auto-migrate v2 → v3 ===== */
function migrateLegacyIfNeeded() {
  if (localStorage.getItem(PREFIX + 'config') != null || localStorage.getItem(PREFIX + 'decks') != null) return;
  try {
    const oldCfg = JSON.parse(localStorage.getItem(LEGACY_PREFIX + 'config') || 'null');
    if (oldCfg && (oldCfg.url || oldCfg.token)) LS.set('config', { url: str(oldCfg.url), token: str(oldCfg.token) });
    const oldDecks = JSON.parse(localStorage.getItem(LEGACY_PREFIX + 'decks') || '[]');
    const oldItems = JSON.parse(localStorage.getItem(LEGACY_PREFIX + 'items') || '[]');
    const oldProg = JSON.parse(localStorage.getItem(LEGACY_PREFIX + 'progress') || '{}');
    const now = nowISO();
    if (Array.isArray(oldDecks) && oldDecks.length) {
      LS.set('decks', oldDecks.map(d => ({
        id: str(d.id || d.deck_id), name: str(d.name), description: str(d.description),
        created_at: str(d.created_at) || now, updated_at: str(d.updated_at) || now, deleted: '0'
      })).filter(d => d.id));
    }
    if (Array.isArray(oldItems) && oldItems.length) {
      LS.set('items', oldItems.map(i => ({
        id: str(i.id || i.item_id), deck_id: str(i.deck_id), word: str(i.word || i.term),
        pos: str(i.pos), meaning_th: str(i.meaning_th || i.meaning), definition_en: str(i.definition_en),
        collocation: str(i.collocation), example: str(i.example), image_ref: str(i.image_ref),
        audio_ref: str(i.audio_ref), tags: str(i.tags), created_at: str(i.created_at) || now,
        updated_at: str(i.updated_at) || now, deleted: '0'
      })).filter(i => i.id && i.word));
    }
    if (oldProg && typeof oldProg === 'object') {
      const migrated = {};
      Object.values(oldProg).forEach(p => {
        const id = str(p && p.item_id);
        if (!id) return;
        const m = str(p.mode) || 'meaning';
        const reps = parseInt(p.repetitions, 10) || 0;
        const iv = Number(p.interval_days) || 0;
        migrated[pKey(id, m)] = {
          item_id: id, mode: m, ease_factor: str(p.ease_factor) || '2.50', interval_days: String(iv),
          repetitions: String(reps), due_at: str(p.due_at) || now,
          mastery_status: str(p.mastery_status) || (reps === 0 ? 'Learning' : iv >= 21 ? 'Mastered' : 'Review'),
          last_confidence: str(p.last_confidence), avg_response_ms: str(p.avg_response_ms) || '0',
          updated_at: str(p.updated_at || p.last_reviewed_at) || now
        };
      });
      if (Object.keys(migrated).length) LS.set('progress', migrated);
    }
  } catch { /* ignore */ }
}
migrateLegacyIfNeeded();

const S = {
  config: { url: '', token: '', autoEnrich: true, ...asObj(LS.get('config', {})) },
  decks: asArr(LS.get('decks', [])),
  items: asArr(LS.get('items', [])),
  progress: asObj(LS.get('progress', {})),
  logs: asArr(LS.get('logs', [])),
  outbox: { decks: [], items: [], progress: [], logs: [], ...asObj(LS.get('outbox', {})) },
  lastSync: LS.get('lastSync', null),
  lastError: '',
  tab: 'decks',
  selectedDeckId: null,
  deckSearch: '',
  wordSearch: '',
  wordFilter: 'all',
  addMode: 'quick',
  editingItemId: null,
  playDeckId: 'all',
  playCount: 10,
  playPractice: false,
  statsLedgerFilter: 'all',
  importState: null,
  session: null,
  syncing: false,
  keys: null
};

const ALL_PERSIST = ['config', 'decks', 'items', 'progress', 'logs', 'outbox', 'lastSync'];
function persist(keys = ALL_PERSIST) {
  keys.forEach(k => LS.set(k, S[k]));
  updateStatus();
}
function activeDecks() { return S.decks.filter(d => !isDel(d)); }
function activeItems() { return S.items.filter(i => !isDel(i)); }
function itemsOfDeck(deckId) {
  return deckId === 'all' ? activeItems() : activeItems().filter(i => i.deck_id === deckId);
}
function deckNameById(id) {
  const d = S.decks.find(x => x.id === id);
  return d ? d.name : 'ไม่ระบุชุด';
}
function pendingCount() {
  return (S.outbox.decks.length + S.outbox.items.length + S.outbox.progress.length + S.outbox.logs.length);
}
function queueOutbox(kind, id) {
  if (!S.outbox[kind].includes(id)) S.outbox[kind].push(id);
}

/* ===== DOM Builder ===== */
const $ = id => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'disabled' || k === 'checked' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  kids.flat(Infinity).forEach(c => {
    if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  });
  return el;
}
function svgEl(tag, attrs, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v != null) el.setAttribute(k, String(v));
  }
  kids.flat(Infinity).forEach(c => { if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c))); });
  return el;
}
function render(...nodes) {
  S.keys = null;
  $('app').replaceChildren(...nodes.flat(Infinity).filter(Boolean));
  window.scrollTo(0, 0);
  syncNavActive();
}
function syncNavActive() {
  document.querySelectorAll('#bottomNav .nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === S.tab);
  });
  $('bottomNav').hidden = !!S.session;
}
function toast(msg) {
  const t = $('toast'); if (!t) return;
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3200);
}
function updateStatus(text) {
  const el = $('netStatus'); if (!el) return;
  const n = pendingCount();
  el.textContent = text || (navigator.onLine ? 'ออนไลน์' : 'ออฟไลน์') + (n ? ` · รอส่ง ${n}` : '');
  el.dataset.state = text ? 'busy' : !navigator.onLine ? 'off' : n ? 'pending' : 'ok';
}
function stopSpeech() {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}
function speakWord(item) {
  stopSpeech();
  const ref = str(item.audio_ref);
  if (ref && (ref.startsWith('https://') || ref.startsWith('data:'))) {
    const a = new Audio(ref);
    a.play().catch(() => ttsSpeak(item.word));
    return true;
  }
  return ttsSpeak(item.word);
}
function ttsSpeak(text) {
  if (!('speechSynthesis' in window)) {
    toast('เบราว์เซอร์นี้ไม่รองรับการอ่านออกเสียง');
    return false;
  }
  const u = new SpeechSynthesisUtterance(str(text));
  u.lang = 'en-US'; u.rate = 0.92;
  window.speechSynthesis.speak(u);
  return true;
}

/* ===== Duplicate Guard ===== */
function findDuplicates(word, excludeId = null) {
  const target = normWord(word);
  if (!target) return [];
  const exact = [];
  const near = [];
  activeItems().forEach(it => {
    if (excludeId && it.id === excludeId) return;
    const w = normWord(it.word);
    if (w === target) exact.push({ item: it, kind: 'exact' });
    else if (target.length >= 4 && Math.abs(w.length - target.length) <= 1 && levenshtein(w, target) === 1) {
      near.push({ item: it, kind: 'near' });
    }
  });
  return [...exact, ...near].slice(0, 5);
}

/* ===== SRS + Confidence Engine ===== */
function getItemBestStatus(itemId) {
  const ps = MODES.map(m => S.progress[pKey(itemId, m.id)]).filter(Boolean);
  if (!ps.length) return 'Learning';
  if (ps.some(p => p.mastery_status === 'Mastered')) return 'Mastered';
  if (ps.some(p => p.mastery_status === 'Review')) return 'Review';
  return 'Learning';
}
function isProgAtRisk(p, itemId) {
  if (!p) return false;
  const overdueDays = (Date.now() - ms(p.due_at)) / 86400000;
  if (overdueDays > 1) return true;
  if (p.last_confidence === 'guess' || p.last_confidence === 'forgot') return true;
  if (p.mastery_status === 'Learning' && S.logs.some(l => l.item_id === itemId && l.mode === p.mode)) return true;
  return false;
}
function isItemAtRisk(itemId) {
  return MODES.some(m => isProgAtRisk(S.progress[pKey(itemId, m.id)], itemId));
}
function isDue(itemId, mode) {
  const p = S.progress[pKey(itemId, mode)];
  return !p || ms(p.due_at) <= Date.now();
}
function applySRS(itemId, mode, isCorrect, confidence, responseMs, hinted) {
  const key = pKey(itemId, mode);
  const p = S.progress[key] || {};
  let ef = Number(p.ease_factor); if (!Number.isFinite(ef)) ef = 2.5;
  let interval = Number(p.interval_days); if (!Number.isFinite(interval) || interval < 0) interval = 0;
  let reps = parseInt(p.repetitions, 10); if (!Number.isFinite(reps) || reps < 0) reps = 0;
  const prevAvg = Number(p.avg_response_ms) || 0;
  const avgMs = prevAvg ? Math.round(prevAvg * 0.7 + responseMs * 0.3) : Math.round(responseMs);
  let grade = 4, due = Date.now(), note = '';

  if (!isCorrect && confidence === 'sure') {
    grade = 0; reps = 0; interval = 0;
    ef = clamp(ef - 0.8, 1.3, 5);
    due = Date.now() + 5 * 60 * 1000;
    note = 'misconception';
  } else if (confidence === 'forgot' || !isCorrect) {
    grade = 1; reps = 0; interval = 0;
    ef = clamp(ef - 0.54, 1.3, 5);
    due = Date.now() + 10 * 60 * 1000;
  } else if (confidence === 'guess') {
    grade = 3;
    reps = Math.max(1, reps + 1);
    interval = interval <= 0 ? 1 : Math.max(1, Math.round(interval * 1.2));
    ef = clamp(ef - 0.14, 1.3, 5);
    due = Date.now() + interval * 86400000;
  } else if (responseMs >= SLOW_MS || hinted) {
    grade = 4;
    reps += 1;
    interval = reps === 1 ? 1 : reps === 2 ? 5 : Math.max(1, Math.round(interval * ef * 0.85));
    due = Date.now() + interval * 86400000;
  } else {
    grade = 5;
    reps += 1;
    interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.max(1, Math.round(interval * ef));
    ef = clamp(ef + 0.1, 1.3, 5);
    due = Date.now() + interval * 86400000;
  }

  const mastery = reps === 0 ? 'Learning' : (interval >= 21 && confidence !== 'guess' && confidence !== 'forgot' ? 'Mastered' : 'Review');
  S.progress[key] = {
    item_id: itemId, mode, ease_factor: ef.toFixed(2), interval_days: String(interval),
    repetitions: String(reps), due_at: new Date(due).toISOString(), mastery_status: mastery,
    last_confidence: confidence, avg_response_ms: String(avgMs), updated_at: nowISO()
  };
  queueOutbox('progress', key);
  return { grade, note, interval, mastery };
}

/* ===== Smart Distractor Scoring ===== */
function buildConfusionStats() {
  const pairCount = new Map();
  const wrongCount = new Map();
  S.logs.forEach(l => {
    if (String(l.is_correct) === '0') {
      wrongCount.set(l.item_id, (wrongCount.get(l.item_id) || 0) + 1);
      if (l.chosen_id && l.chosen_id !== l.item_id) {
        const k1 = `${l.item_id}||${l.chosen_id}`;
        pairCount.set(k1, (pairCount.get(k1) || 0) + 1);
      }
    }
  });
  return { pairCount, wrongCount };
}
function commonPrefixLen(a, b) {
  a = normWord(a); b = normWord(b);
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}
function pickSmartDistractors(target, pool, count, displayFn, stats = buildConfusionStats()) {
  const targetText = normWord(displayFn(target));
  const usedTexts = new Set([targetText]);
  const allActive = activeItems();
  const primarySet = new Set(pool.map(x => x.id));
  const ordered = [
    ...pool.filter(x => x.id !== target.id),
    ...allActive.filter(x => x.id !== target.id && !primarySet.has(x.id))
  ];
  const tTags = new Set(parseTags(target.tags));

  const scored = ordered.map(c => {
    let score = Math.random() * 0.8;
    const conf = (stats.pairCount.get(`${target.id}||${c.id}`) || 0) + (stats.pairCount.get(`${c.id}||${target.id}`) || 0);
    if (conf > 0) score += 4 + (conf - 1);
    if (target.pos && c.pos && target.pos === c.pos) score += 3;
    const pref = commonPrefixLen(target.word, c.word);
    const maxDist = Math.min(target.word.length, c.word.length) <= 5 ? 2 : 3;
    if (pref >= 3 || (Math.min(target.word.length, c.word.length) >= 4 && levenshtein(target.word, c.word) <= maxDist)) {
      score += 2.5;
    }
    if (parseTags(c.tags).some(t => tTags.has(t))) score += 1;
    const wc = stats.wrongCount.get(c.id) || 0;
    if (wc > 0) score += Math.min(2, wc * 0.5);
    return { item: c, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const picks = [];
  for (const s of scored) {
    const txt = normWord(displayFn(s.item));
    if (!txt || usedTexts.has(txt)) continue;
    usedTexts.add(txt);
    picks.push(s.item);
    if (picks.length >= count) break;
  }
  return picks;
}

/* ===== API & Outbox Sync ===== */
const ERR = {
  unauthorized: 'Token ไม่ถูกต้อง',
  server_not_setup: 'ยังไม่ได้รัน setup() ใน Apps Script',
  unknown_action: 'Apps Script ยังเป็นเวอร์ชันเก่า ให้ Deploy แบบ New version',
  bad_json: 'รูปแบบข้อมูลผิดพลาด',
  busy: 'เซิร์ฟเวอร์ไม่ว่าง ลองใหม่อีกครั้ง',
  batch_too_large: 'ข้อมูลรอส่งต่อรอบเกินขนาด',
  missing_sheet: 'ไม่พบแท็บในชีต (รัน setup())',
  schema_mismatch: 'หัวคอลัมน์ในชีตไม่ตรง v3 (รัน setup())'
};
function errText(code) {
  const s = str(code || 'unknown');
  const i = s.indexOf(':');
  const k = i < 0 ? s : s.slice(0, i);
  return ERR[k] ? ERR[k] + (i < 0 ? '' : ' — ' + s.slice(i + 1)) : s;
}
async function api(payload) {
  if (!S.config.url || !S.config.token) throw new Error('ยังไม่ได้ตั้งค่า URL และ Token');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  let text;
  try {
    const res = await fetch(S.config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, token: S.config.token }),
      cache: 'no-store', redirect: 'follow', credentials: 'omit', signal: ctrl.signal
    });
    text = await res.text();
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'หมดเวลาเชื่อมต่อ ลองใหม่' : 'เชื่อมต่อไม่ได้ (ตรวจเน็ต, URL และสิทธิ์ Anyone)');
  } finally {
    clearTimeout(timer);
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('เซิร์ฟเวอร์ไม่ได้ตอบเป็น JSON (ตรวจ URL /exec และ Deploy)'); }
  if (!data || data.ok !== true) throw new Error(errText(data && data.error));
  return data;
}
async function pushOutbox() {
  while (pendingCount() > 0) {
    const dIds = S.outbox.decks.slice(0, PUSH_BATCH);
    const iIds = S.outbox.items.slice(0, PUSH_BATCH);
    const pKeys = S.outbox.progress.slice(0, PUSH_BATCH);
    const lIds = S.outbox.logs.slice(0, PUSH_BATCH);

    const decks = dIds.map(id => S.decks.find(x => x.id === id)).filter(Boolean);
    const vocab_items = iIds.map(id => S.items.find(x => x.id === id)).filter(Boolean);
    const srs_progress = pKeys.map(k => S.progress[k]).filter(Boolean);
    const attempt_logs = lIds.map(id => S.logs.find(x => x.attempt_id === id)).filter(Boolean);

    const snapD = new Map(decks.map(x => [x.id, x.updated_at]));
    const snapI = new Map(vocab_items.map(x => [x.id, x.updated_at]));
    const snapP = new Map(srs_progress.map(x => [pKey(x.item_id, x.mode), x.updated_at]));
    const sentL = new Set(lIds);

    await api({
      action: 'push',
      auto_enrich: !!S.config.autoEnrich,
      decks, vocab_items, srs_progress, attempt_logs
    });

    S.outbox.decks = S.outbox.decks.filter(id => {
      if (!dIds.includes(id)) return true;
      const cur = S.decks.find(x => x.id === id);
      return cur && snapD.has(id) && cur.updated_at !== snapD.get(id);
    });
    S.outbox.items = S.outbox.items.filter(id => {
      if (!iIds.includes(id)) return true;
      const cur = S.items.find(x => x.id === id);
      return cur && snapI.has(id) && cur.updated_at !== snapI.get(id);
    });
    S.outbox.progress = S.outbox.progress.filter(k => {
      if (!pKeys.includes(k)) return true;
      const cur = S.progress[k];
      return cur && snapP.has(k) && cur.updated_at !== snapP.get(k);
    });
    S.outbox.logs = S.outbox.logs.filter(id => !sentL.has(id));
    persist(['outbox']);
  }
}
function mergeEnrichedFields(loc, srv) {
  const out = { ...srv };
  ['definition_en', 'collocation', 'example', 'audio_ref', 'tags', 'image_ref', 'pos', 'meaning_th'].forEach(f => {
    if (!str(out[f]) && str(loc[f])) out[f] = loc[f];
  });
  return out;
}
function mergeLWW(localArr, serverArr, keyFn, dirtySet) {
  const map = new Map();
  localArr.forEach(x => { const k = keyFn(x); if (k) map.set(k, x); });
  serverArr.forEach(s => {
    const k = keyFn(s); if (!k) return;
    const loc = map.get(k);
    if (!loc) { map.set(k, s); return; }
    if (dirtySet.has(k) && ms(loc.updated_at) > ms(s.updated_at)) {
      map.set(k, mergeEnrichedFields(s, loc));
      return;
    }
    if (ms(s.updated_at) >= ms(loc.updated_at)) {
      map.set(k, mergeEnrichedFields(loc, s));
    }
  });
  return [...map.values()];
}
function applyPull(d) {
  FAILED_IMAGE_URLS.clear();
  S.decks = mergeLWW(S.decks, asArr(d.decks), x => str(x.id), new Set(S.outbox.decks));
  S.items = mergeLWW(S.items, asArr(d.vocab_items), x => str(x.id), new Set(S.outbox.items));

  const dirtyP = new Set(S.outbox.progress);
  asArr(d.srs_progress).forEach(s => {
    const k = pKey(str(s.item_id), str(s.mode) || 'meaning');
    const loc = S.progress[k];
    if (!loc || (!dirtyP.has(k) && ms(s.updated_at) >= ms(loc.updated_at)) || ms(s.updated_at) > ms(loc.updated_at)) {
      S.progress[k] = { ...s, item_id: str(s.item_id), mode: str(s.mode) || 'meaning' };
    }
  });

  const logMap = new Map();
  S.logs.forEach(l => { if (l.attempt_id) logMap.set(l.attempt_id, l); });
  asArr(d.attempt_logs).forEach(l => { if (l.attempt_id && !logMap.has(l.attempt_id)) logMap.set(l.attempt_id, l); });
  S.logs = [...logMap.values()].sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
  if (S.logs.length > MAX_LOCAL_LOGS) S.logs = S.logs.slice(-MAX_LOCAL_LOGS);
}
async function sync({ silent = false, enrichOnly = false } = {}) {
  if (!S.config.url || !S.config.token) { if (!silent) toast('กรุณาตั้งค่า URL และ Token ในแท็บตั้งค่าก่อน'); return false; }
  if (!navigator.onLine) { if (!silent) toast('ออฟไลน์อยู่ ข้อมูลเก็บไว้ในเครื่องแล้ว'); return false; }
  if (S.syncing) { if (!silent) toast('กำลัง Sync อยู่'); return false; }
  S.syncing = true; updateStatus(enrichOnly ? 'กำลังเติมข้อมูล…' : 'กำลัง Sync…');
  try {
    await pushOutbox();
    if (enrichOnly) {
      await api({ action: 'enrich_missing', limit: 25 });
    }
    const d = await api({ action: 'pull' });
    applyPull(d);
    S.lastSync = nowISO(); S.lastError = '';
    persist();
    if (!silent) toast(enrichOnly ? 'เติมช่องว่างจากชีตสำเร็จ ✓' : 'Sync สำเร็จ ✓');
    return true;
  } catch (e) {
    S.lastError = 'Sync ไม่สำเร็จ: ' + e.message;
    if (!silent) toast(S.lastError);
    return false;
  } finally {
    S.syncing = false; updateStatus();
    if (!S.session && S.tab === 'settings') renderSettings();
    else if (!S.session && S.tab === 'decks' && !S.selectedDeckId && !S.importState) renderDecks();
  }
}

/* ===== CSV/TSV Parser & Exporter ===== */
function parseDelimited(text, delim) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], cur = '', inQ = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i], next = clean[i + 1];
    if (inQ) {
      if (ch === '"' && next === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === delim) { row.push(cur.trim()); cur = ''; }
      else if (ch === '\r' && next === '\n') { row.push(cur.trim()); rows.push(row); row = []; cur = ''; i++; }
      else if (ch === '\n' || ch === '\r') { row.push(cur.trim()); rows.push(row); row = []; cur = ''; }
      else cur += ch;
    }
  }
  if (cur.length > 0 || row.length > 0) { row.push(cur.trim()); rows.push(row); }
  return rows.filter(r => r.some(c => c !== ''));
}
function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function downloadFile(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportJSON() {
  const data = { version: APP_VERSION, exported_at: nowISO(), decks: S.decks, vocab_items: S.items, srs_progress: S.progress, attempt_logs: S.logs };
  downloadFile(`vocab-tiles-backup-${nowISO().slice(0, 10)}.json`, JSON.stringify(data, null, 2), 'application/json');
  toast('ส่งออก JSON สำเร็จ');
}
function exportCSV() {
  const cols = ['deck_name', 'word', 'pos', 'meaning_th', 'definition_en', 'collocation', 'example', 'image_ref', 'audio_ref', 'tags'];
  const lines = [cols.join(',')];
  activeItems().forEach(it => {
    const row = [deckNameById(it.deck_id), it.word, it.pos, it.meaning_th, it.definition_en, it.collocation, it.example, it.image_ref, it.audio_ref, it.tags];
    lines.push(row.map(csvEscape).join(','));
  });
  downloadFile(`vocab-tiles-${nowISO().slice(0, 10)}.csv`, '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  toast('ส่งออก CSV สำเร็จ');
}

/* ===== Navigation ===== */
function goTab(tab, opts = {}) {
  stopSpeech();
  S.tab = tab;
  if (opts.clearDeck) S.selectedDeckId = null;
  if (opts.clearImport) S.importState = null;
  if (tab !== 'add') S.editingItemId = null;
  if (tab === 'decks') S.importState ? renderImport() : (S.selectedDeckId ? renderDeckDetail(S.selectedDeckId) : renderDecks());
  else if (tab === 'add') renderAdd();
  else if (tab === 'play') renderPlayHub();
  else if (tab === 'stats') renderStats();
  else if (tab === 'settings') renderSettings();
}

/* ===== TAB 1: คลังคำ ===== */
function renderDecks() {
  const items = activeItems();
  const dueCount = items.filter(i => MODES.some(m => isDue(i.id, m.id))).length;
  const riskCount = items.filter(i => isItemAtRisk(i.id)).length;

  const newDeckInput = h('input', { type: 'text', placeholder: 'ชื่อชุดคำใหม่ เช่น TOEIC บท 1' });
  const newDeckDesc = h('input', { type: 'text', placeholder: 'คำอธิบายสั้น ๆ (ไม่บังคับ)' });
  const addDeckForm = h('div', { class: 'card', hidden: true },
    h('h3', {}, 'สร้างชุดคำใหม่'),
    h('div', { class: 'field' }, newDeckInput),
    h('div', { class: 'field' }, newDeckDesc),
    h('div', { class: 'row' },
      h('button', { class: 'btn btn-primary btn-sm', onclick: () => {
        const name = str(newDeckInput.value);
        if (!name) return toast('กรุณากรอกชื่อชุดคำ');
        const now = nowISO();
        const d = { id: 'deck_' + uid(), name, description: str(newDeckDesc.value), created_at: now, updated_at: now, deleted: '0' };
        S.decks.push(d); queueOutbox('decks', d.id); persist(['decks', 'outbox']);
        toast('สร้างชุดคำแล้ว'); renderDecks();
      } }, 'บันทึกชุดคำ'),
      h('button', { class: 'btn btn-sm', onclick: () => { addDeckForm.hidden = true; } }, 'ยกเลิก')
    )
  );

  const hero = h('section', { class: 'card' },
    h('div', { class: 'grid-3' },
      h('div', { class: 'kpi info' }, h('span', { class: 'val' }, String(items.length)), h('span', { class: 'lbl' }, 'คำทั้งหมด')),
      h('div', { class: 'kpi warn' }, h('span', { class: 'val' }, String(dueCount)), h('span', { class: 'lbl' }, 'รอทบทวน')),
      h('div', { class: 'kpi bad' }, h('span', { class: 'val' }, String(riskCount)), h('span', { class: 'lbl' }, 'เสี่ยงลืม'))
    ),
    h('div', { class: 'row mt-2' },
      h('button', { class: 'btn btn-primary btn-sm', onclick: () => { addDeckForm.hidden = !addDeckForm.hidden; if (!addDeckForm.hidden) newDeckInput.focus(); } }, '＋ สร้างชุดคำ'),
      h('button', { class: 'btn btn-soft btn-sm', onclick: () => { S.importState = { step: 'source' }; renderImport(); } }, '⇅ นำเข้า / ส่งออก'),
      h('button', { class: 'btn btn-sm', onclick: () => sync() }, '⟳ Sync')
    )
  );

  const search = h('input', { type: 'search', placeholder: 'ค้นหาชุดคำ…', value: S.deckSearch, oninput: e => { S.deckSearch = e.target.value; renderDecksList(); } });
  const listWrap = h('div', { class: 'mt-1' });
  function renderDecksList() {
    const filtered = activeDecks().filter(d => !S.deckSearch || normWord(d.name + ' ' + d.description).includes(normWord(S.deckSearch)));
    if (!filtered.length) {
      listWrap.replaceChildren(h('section', { class: 'card empty' },
        h('p', { class: 'empty-ico' }, '📭'),
        h('p', { class: 'muted' }, 'ยังไม่มีชุดคำศัพท์ สร้างชุดใหม่ เพิ่มคำ หรือโหลดชุดตัวอย่างได้ในแท็บตั้งค่า'),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-primary btn-sm', onclick: () => { loadSampleDeck(); renderDecks(); } }, '✨ เพิ่มชุดคำตัวอย่าง 12 คำ')
        )
      ));
      return;
    }
    listWrap.replaceChildren(...filtered.map(d => {
      const its = itemsOfDeck(d.id);
      const due = its.filter(i => MODES.some(m => isDue(i.id, m.id))).length;
      const mastered = its.filter(i => getItemBestStatus(i.id) === 'Mastered').length;
      return h('section', { class: 'card' },
        h('div', { class: 'row-between' },
          h('div', { class: 'grow' },
            h('h3', {}, d.name),
            d.description ? h('p', { class: 'muted small mb-0' }, d.description) : null
          ),
          h('button', { class: 'btn btn-primary btn-sm', onclick: () => { S.playDeckId = d.id; goTab('play'); } }, 'เล่น')
        ),
        h('div', { class: 'chips' },
          h('span', { class: 'chip' }, `${its.length} คำ`),
          due ? h('span', { class: 'chip chip-due' }, `รอทวน ${due}`) : null,
          mastered ? h('span', { class: 'chip chip-ok' }, `Mastered ${mastered}`) : null
        ),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-soft btn-sm', onclick: () => { S.selectedDeckId = d.id; S.wordSearch = ''; S.wordFilter = 'all'; renderDeckDetail(d.id); } }, 'ดูคำศัพท์ในชุด'),
          h('button', { class: 'btn btn-sm', onclick: () => { S.selectedDeckId = d.id; S.editingItemId = null; goTab('add'); } }, '＋ เพิ่มคำ')
        )
      );
    }));
  }
  renderDecksList();

  render(hero, addDeckForm, h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, 'ชุดคำศัพท์ทั้งหมด')), search, listWrap);
}

function renderDeckDetail(deckId) {
  const deck = S.decks.find(d => d.id === deckId);
  if (!deck || isDel(deck)) { S.selectedDeckId = null; return renderDecks(); }

  const head = h('section', { class: 'card' },
    h('div', { class: 'row-between' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { S.selectedDeckId = null; renderDecks(); } }, '← คลังคำ'),
      h('div', { class: 'row' },
        h('button', { class: 'btn btn-sm', onclick: () => {
          const n = prompt('แก้ไขชื่อชุดคำ', deck.name);
          if (n == null || !str(n)) return;
          deck.name = str(n); deck.updated_at = nowISO();
          queueOutbox('decks', deck.id); persist(['decks', 'outbox']); renderDeckDetail(deckId);
        } }, 'แก้ชื่อ'),
        h('button', { class: 'btn btn-danger btn-sm', onclick: () => {
          if (!confirm(`ลบชุดคำ "${deck.name}" และคำศัพท์ทั้งหมดในชุดนี้?`)) return;
          const now = nowISO();
          deck.deleted = '1'; deck.updated_at = now; queueOutbox('decks', deck.id);
          S.items.filter(i => i.deck_id === deck.id && !isDel(i)).forEach(i => {
            i.deleted = '1'; i.updated_at = now; queueOutbox('items', i.id);
          });
          persist(['decks', 'items', 'outbox']);
          S.selectedDeckId = null; toast('ลบชุดคำแล้ว'); renderDecks();
        } }, 'ลบชุด')
      )
    ),
    h('h2', { class: 'mt-1' }, deck.name),
    deck.description ? h('p', { class: 'muted small' }, deck.description) : null,
    h('div', { class: 'row mt-1' },
      h('button', { class: 'btn btn-primary btn-sm', onclick: () => { S.playDeckId = deck.id; goTab('play'); } }, '▶ เล่นชุดนี้'),
      h('button', { class: 'btn btn-soft btn-sm', onclick: () => { S.selectedDeckId = deck.id; S.editingItemId = null; goTab('add'); } }, '＋ เพิ่มคำ')
    )
  );

  const search = h('input', { type: 'search', placeholder: 'ค้นหาคำ ความหมาย แท็ก…', value: S.wordSearch, oninput: e => { S.wordSearch = e.target.value; drawList(); } });
  const filterSel = h('select', { onchange: e => { S.wordFilter = e.target.value; drawList(); } },
    [['all', 'ทุกสถานะ'], ['Learning', 'Learning'], ['Review', 'Review'], ['Mastered', 'Mastered'], ['risk', 'เสี่ยงลืม']]
      .map(([v, t]) => h('option', { value: v, selected: S.wordFilter === v }, t))
  );
  const listWrap = h('div', { class: 'mt-1' });
  function drawList() {
    const q = normWord(S.wordSearch);
    const its = itemsOfDeck(deckId).filter(it => {
      if (q && !normWord(`${it.word} ${it.meaning_th} ${it.definition_en} ${it.tags}`).includes(q)) return false;
      if (S.wordFilter === 'risk') return isItemAtRisk(it.id);
      if (S.wordFilter !== 'all') return getItemBestStatus(it.id) === S.wordFilter;
      return true;
    });
    if (!its.length) {
      listWrap.replaceChildren(h('section', { class: 'card empty' }, h('p', { class: 'muted' }, 'ไม่พบคำศัพท์ตามเงื่อนไข')));
      return;
    }
    listWrap.replaceChildren(...its.map(it => {
      const st = getItemBestStatus(it.id);
      const stClass = st === 'Mastered' ? 'chip-ok' : st === 'Review' ? 'chip-info' : '';
      const risk = isItemAtRisk(it.id);
      return h('div', { class: 'word-card' },
        renderMediaEl(it.image_ref, 'thumb', { pos: it.pos, word: it.word }),
        h('div', { class: 'grow' },
          h('p', { class: 'word-title' }, it.word, it.pos ? h('span', { class: 'word-pos' }, it.pos) : null),
          h('p', { class: 'word-meaning' }, it.meaning_th || '(มีรูปภาพ)'),
          it.example ? h('p', { class: 'muted tiny mt-1 mb-0' }, it.example) : null,
          h('div', { class: 'chips' },
            h('span', { class: `chip ${stClass}` }, st),
            risk ? h('span', { class: 'chip chip-bad' }, 'เสี่ยงลืม') : null,
            parseTags(it.tags).map(t => h('span', { class: 'chip' }, t))
          )
        ),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-xs', onclick: () => speakWord(it), 'aria-label': 'ฟังเสียง' }, '🔊'),
          h('button', { class: 'btn btn-xs', onclick: () => { S.editingItemId = it.id; S.selectedDeckId = it.deck_id; S.addMode = 'full'; goTab('add'); } }, 'แก้'),
          h('button', { class: 'btn btn-danger btn-xs', onclick: () => {
            if (!confirm(`ลบคำ "${it.word}" ?`)) return;
            it.deleted = '1'; it.updated_at = nowISO();
            queueOutbox('items', it.id); persist(['items', 'outbox']); drawList();
          } }, 'ลบ')
        )
      );
    }));
  }
  drawList();

  render(head, h('div', { class: 'grid-2' }, search, filterSel), listWrap);
}

/* ===== Import / Export + Mapper + Preview + Validation ===== */
const MAP_FIELDS = [
  ['', '— ข้าม —'], ['word', 'word (คำศัพท์)'], ['meaning_th', 'meaning_th (ความหมายไทย)'],
  ['pos', 'pos (ชนิดคำ)'], ['definition_en', 'definition_en'], ['collocation', 'collocation'],
  ['example', 'example'], ['tags', 'tags'], ['image_ref', 'image_ref'], ['audio_ref', 'audio_ref'],
  ['deck_name', 'ชื่อชุดคำ (deck_name)']
];
function autoMapHeader(hName) {
  const s = normWord(hName);
  if (/^(word|term|vocab|english|en)$/.test(s)) return 'word';
  if (/^(meaning_th|meaning|thai|th|translation)$/.test(s)) return 'meaning_th';
  if (/^(pos|part_of_speech|type)$/.test(s)) return 'pos';
  if (/^(definition_en|definition|def)$/.test(s)) return 'definition_en';
  if (/^collocation/.test(s)) return 'collocation';
  if (/^(example|sentence)/.test(s)) return 'example';
  if (/^tags?$/.test(s)) return 'tags';
  if (/^image/.test(s)) return 'image_ref';
  if (/^audio/.test(s)) return 'audio_ref';
  if (/^(deck|deck_name|set)$/.test(s)) return 'deck_name';
  return '';
}
function loadParsedRows(rawRows, hasHeader) {
  if (!rawRows.length) return toast('ไม่พบข้อมูลในไฟล์/ข้อความ');
  const maxCols = Math.max(...rawRows.map(r => r.length));
  const headers = hasHeader
    ? Array.from({ length: maxCols }, (_, i) => rawRows[0][i] || `คอลัมน์ ${i + 1}`)
    : Array.from({ length: maxCols }, (_, i) => `คอลัมน์ ${i + 1}`);
  const data = hasHeader ? rawRows.slice(1) : rawRows;
  const mapping = headers.map((hd, i) => hasHeader ? autoMapHeader(hd) : (i === 0 ? 'word' : i === 1 ? 'meaning_th' : i === 2 ? 'pos' : i === 3 ? 'example' : ''));
  const firstDeck = activeDecks()[0];
  S.importState = {
    step: 'map', headers, data, mapping,
    targetDeckId: S.selectedDeckId || (firstDeck ? firstDeck.id : ''),
    dupMode: 'skip'
  };
  renderImport();
}
function renderImport() {
  const st = S.importState || { step: 'source' };
  const backBtn = h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { S.importState = null; renderDecks(); } }, '← คลังคำ');

  if (st.step === 'source') {
    const pasteArea = h('textarea', { placeholder: 'วางข้อมูล เช่น\napple, แอปเปิล, n.\nresilient\tยืดหยุ่น ฟื้นตัวเร็ว\nmitigate - บรรเทาให้เบาลง' });
    const hasHeaderChk = h('input', { type: 'checkbox', checked: true });
    const sheetUrlIn = h('input', { type: 'url', placeholder: 'https://docs.google.com/spreadsheets/d/...' });
    const fileIn = h('input', { type: 'file', accept: '.csv,.tsv,.json,text/csv,text/tab-separated-values,application/json' });
    const folderIn = h('input', { type: 'file', accept: 'image/*', multiple: true });
    folderIn.setAttribute('webkitdirectory', '');
    const deckOptSel = h('select', {}, activeDecks().map(d => h('option', { value: d.id, selected: d.id === S.selectedDeckId }, d.name)));
    const createMissingChk = h('input', { type: 'checkbox', checked: false });

    fileIn.addEventListener('change', async () => {
      const f = fileIn.files[0]; if (!f) return;
      const text = await f.text();
      if (f.name.toLowerCase().endsWith('.json')) {
        try {
          const obj = JSON.parse(text);
          if (Array.isArray(obj.vocab_items) || Array.isArray(obj.decks)) {
            if (confirm(`พบไฟล์สำรอง Vocab Tiles Lab (ชุดคำ ${asArr(obj.decks).length}, คำศัพท์ ${asArr(obj.vocab_items).length})\nต้องการนำเข้าผสานกับข้อมูลเดิมไหม?`)) {
              importFullBackup(obj);
              S.importState = null; renderDecks();
            }
          } else if (Array.isArray(obj)) {
            const keys = [...new Set(obj.flatMap(o => Object.keys(o || {})))];
            loadParsedRows([keys, ...obj.map(o => keys.map(k => str(o && o[k])))], true);
          } else toast('รูปแบบ JSON ไม่รองรับ');
        } catch { toast('อ่านไฟล์ JSON ไม่สำเร็จ'); }
        return;
      }
      const delim = f.name.toLowerCase().endsWith('.tsv') ? '\t' : ',';
      loadParsedRows(parseDelimited(text, delim), true);
    });

    folderIn.addEventListener('change', async () => {
      const files = [...folderIn.files].filter(f => f.type.startsWith('image/'));
      if (!files.length) return toast('ไม่พบไฟล์รูปในโฟลเดอร์');
      const targetDeckId = deckOptSel.value || (activeDecks()[0] && activeDecks()[0].id) || ensureDefaultDeck().id;
      const createMissing = createMissingChk.checked;
      let matched = 0, created = 0;
      toast(`กำลังย่อและนำเข้ารูป ${files.length} ไฟล์…`);
      for (const f of files) {
        const stem = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
        const ref = await resizeImageFile(f, 512);
        const existing = activeItems().find(i => normWord(i.word) === normWord(stem));
        if (existing) {
          existing.image_ref = ref; existing.updated_at = nowISO();
          queueOutbox('items', existing.id); matched++;
        } else if (createMissing && stem) {
          const now = nowISO();
          const it = {
            id: 'it_' + uid(), deck_id: targetDeckId, word: stem, pos: '', meaning_th: '',
            definition_en: '', collocation: '', example: '', image_ref: ref, audio_ref: '',
            tags: '', created_at: now, updated_at: now, deleted: '0'
          };
          S.items.push(it); queueOutbox('items', it.id); created++;
        }
      }
      persist(['items', 'outbox']);
      toast(`นำเข้ารูปเสร็จ: จับคู่ได้ ${matched} คำ${created ? ` · สร้างใหม่ ${created} คำ` : ''}`);
    });

    return render(
      h('section', { class: 'card' },
        backBtn,
        h('h2', { class: 'mt-1' }, 'ส่งออก / สำรองข้อมูล'),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-soft btn-sm', onclick: exportJSON }, '⬇ ส่งออก JSON ทั้งหมด'),
          h('button', { class: 'btn btn-soft btn-sm', onclick: exportCSV }, '⬇ ส่งออก CSV (เปิดใน Excel ได้)')
        )
      ),
      h('section', { class: 'card' },
        h('h3', {}, '1. นำเข้าไฟล์ CSV / TSV / JSON'),
        fileIn
      ),
      h('section', { class: 'card' },
        h('h3', {}, '2. วางข้อความ (CSV / TSV / word - meaning)'),
        pasteArea,
        h('div', { class: 'row-between mt-1' },
          h('label', { class: 'check-row' }, hasHeaderChk, 'แถวแรกเป็นชื่อคอลัมน์'),
          h('button', { class: 'btn btn-primary btn-sm', onclick: () => {
            const raw = str(pasteArea.value);
            if (!raw) return toast('กรุณาวางข้อความก่อน');
            const firstLine = raw.split(/\r?\n/)[0];
            let rows;
            if (firstLine.includes('\t')) rows = parseDelimited(raw, '\t');
            else if (firstLine.includes(',')) rows = parseDelimited(raw, ',');
            else rows = raw.split(/\r?\n/).map(line => line.split(/\s*[-:–]\s*/).map(x => x.trim())).filter(r => r[0]);
            loadParsedRows(rows, hasHeaderChk.checked);
          } }, 'ไปหน้าจับคู่คอลัมน์ →')
        )
      ),
      h('section', { class: 'card' },
        h('h3', {}, '3. นำเข้าจากลิงก์ Google Sheets'),
        h('p', { class: 'hint' }, 'ชีตต้องตั้งแชร์เป็น "ทุกคนที่มีลิงก์ → ผู้มีสิทธิ์อ่าน" และเชื่อม Apps Script แล้ว'),
        h('div', { class: 'input-row mt-1' }, sheetUrlIn, h('button', { class: 'btn btn-primary btn-sm', onclick: async () => {
          const u = str(sheetUrlIn.value);
          if (!u) return toast('กรุณาวางลิงก์ Google Sheets');
          try {
            toast('กำลังดึงข้อมูลชีต…');
            const res = await api({ action: 'import_sheet_csv', url: u });
            loadParsedRows(parseDelimited(res.csv, ','), true);
          } catch (e) { toast('ดึงไม่สำเร็จ: ' + e.message); }
        } }, 'ดึงข้อมูล'))
      ),
      h('section', { class: 'card' },
        h('h3', {}, '4. นำเข้ารูปภาพทั้งโฟลเดอร์'),
        h('p', { class: 'hint' }, 'ชื่อไฟล์เช่น apple.png จะจับคู่กับคำว่า apple แล้วย่อเหลือ 512px เก็บใน IndexedDB'),
        h('div', { class: 'field mt-1' }, h('label', {}, 'ชุดคำปลายทาง (กรณีสร้างคำใหม่)'), deckOptSel),
        h('label', { class: 'check-row mb-0' }, createMissingChk, 'สร้างคำใหม่ถ้าชื่อไฟล์ยังไม่ตรงกับคำที่มีอยู่'),
        h('div', { class: 'mt-1' }, folderIn)
      )
    );
  }

  const existingWords = new Set(activeItems().map(i => normWord(i.word)));
  const previewRows = st.data.slice(0, 12).map(row => {
    const obj = {};
    st.mapping.forEach((field, i) => { if (field) obj[field] = str(row[i]); });
    const valid = !!obj.word && (!!obj.meaning_th || !!obj.image_ref || !!S.config.autoEnrich);
    const dup = valid && existingWords.has(normWord(obj.word));
    return { obj, valid, dup };
  });
  let validAll = 0, dupAll = 0, badAll = 0;
  st.data.forEach(row => {
    const obj = {};
    st.mapping.forEach((field, i) => { if (field) obj[field] = str(row[i]); });
    if (!obj.word || (!obj.meaning_th && !obj.image_ref && !S.config.autoEnrich)) badAll++;
    else if (existingWords.has(normWord(obj.word))) dupAll++;
    else validAll++;
  });

  const targetSel = h('select', { onchange: e => { st.targetDeckId = e.target.value; } },
    activeDecks().map(d => h('option', { value: d.id, selected: d.id === st.targetDeckId }, d.name)),
    h('option', { value: '__new__', selected: !activeDecks().length || st.targetDeckId === '__new__' }, '＋ สร้างชุดใหม่ (Imported)')
  );
  const dupSel = h('select', { onchange: e => { st.dupMode = e.target.value; } },
    [['skip', 'ข้ามคำที่ซ้ำ'], ['update', 'อัปเดตทับคำเดิม'], ['add', 'นำเข้าเพิ่มเป็นรายการใหม่']]
      .map(([v, t]) => h('option', { value: v, selected: st.dupMode === v }, t))
  );

  render(
    h('section', { class: 'card' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { S.importState = { step: 'source' }; renderImport(); } }, '← เลือกแหล่งข้อมูลใหม่'),
      h('h2', { class: 'mt-1' }, 'จับคู่คอลัมน์และตรวจสอบข้อมูล'),
      h('div', { class: 'grid-2 mt-1' },
        h('div', { class: 'field' }, h('label', {}, 'ชุดคำปลายทาง'), targetSel),
        h('div', { class: 'field' }, h('label', {}, 'เมื่อพบคำซ้ำ'), dupSel)
      ),
      h('div', { class: 'chips' },
        h('span', { class: 'chip chip-ok' }, `พร้อมเพิ่ม ${validAll}`),
        dupAll ? h('span', { class: 'chip chip-due' }, `ซ้ำ ${dupAll}`) : null,
        badAll ? h('span', { class: 'chip chip-bad' }, `ข้อมูลไม่ครบ ${badAll}`) : null
      ),
      h('h3', { class: 'mt-2' }, 'จับคู่หัวคอลัมน์'),
      st.headers.map((hd, idx) => h('div', { class: 'row-between mt-1' },
        h('span', { class: 'small grow' }, `${hd} (ตัวอย่าง: ${str(st.data[0] && st.data[0][idx]).slice(0, 28) || '-'})`),
        h('select', { class: 'grow', onchange: e => { st.mapping[idx] = e.target.value; renderImport(); } },
          MAP_FIELDS.map(([v, label]) => h('option', { value: v, selected: st.mapping[idx] === v }, label))
        )
      ))
    ),
    h('section', { class: 'card' },
      h('h3', {}, `ตัวอย่างข้อมูล (แสดง ${previewRows.length} จาก ${st.data.length} แถว)`),
      h('div', { class: 'table-wrap mt-1' },
        h('table', { class: 'tbl' },
          h('thead', {}, h('tr', {}, h('th', {}, 'สถานะ'), h('th', {}, 'word'), h('th', {}, 'meaning_th'), h('th', {}, 'pos'), h('th', {}, 'example'))),
          h('tbody', {}, previewRows.map(p => h('tr', {},
            h('td', {}, !p.valid ? '❌ ขาดข้อมูล' : p.dup ? '⚠️ ซ้ำ' : '✅ ใหม่'),
            h('td', {}, p.obj.word || ''),
            h('td', {}, p.obj.meaning_th || p.obj.image_ref || ''),
            h('td', {}, p.obj.pos || ''),
            h('td', {}, str(p.obj.example).slice(0, 40))
          )))
        )
      ),
      h('div', { class: 'row mt-2' },
        h('button', { class: 'btn btn-primary btn-block', onclick: () => {
          let added = 0, updated = 0, skipped = 0;
          const now = nowISO();
          const deckCache = new Map(activeDecks().map(d => [normWord(d.name), d.id]));
          const ensureDeckByName = (name) => {
            if (!name) {
              if (!st.targetDeckId || st.targetDeckId === '__new__') {
                const nd = { id: 'deck_' + uid(), name: 'Imported ' + now.slice(0, 10), description: '', created_at: now, updated_at: now, deleted: '0' };
                S.decks.push(nd); queueOutbox('decks', nd.id); st.targetDeckId = nd.id;
                deckCache.set(normWord(nd.name), nd.id);
              }
              return st.targetDeckId;
            }
            const key = normWord(name);
            if (deckCache.has(key)) return deckCache.get(key);
            const nd = { id: 'deck_' + uid(), name, description: '', created_at: now, updated_at: now, deleted: '0' };
            S.decks.push(nd); queueOutbox('decks', nd.id); deckCache.set(key, nd.id);
            return nd.id;
          };

          st.data.forEach(row => {
            const obj = {};
            st.mapping.forEach((field, i) => { if (field) obj[field] = str(row[i]); });
            if (!obj.word || (!obj.meaning_th && !obj.image_ref && !S.config.autoEnrich)) { skipped++; return; }
            const dId = ensureDeckByName(obj.deck_name);
            const exist = activeItems().find(i => normWord(i.word) === normWord(obj.word));
            if (exist && st.dupMode === 'skip') { skipped++; return; }
            if (exist && st.dupMode === 'update') {
              ['pos', 'meaning_th', 'definition_en', 'collocation', 'example', 'image_ref', 'audio_ref', 'tags'].forEach(f => {
                if (obj[f]) exist[f] = obj[f];
              });
              exist.updated_at = now; queueOutbox('items', exist.id); updated++;
            } else {
              const it = {
                id: 'it_' + uid(), deck_id: dId, word: obj.word, pos: obj.pos || '',
                meaning_th: obj.meaning_th || '', definition_en: obj.definition_en || '',
                collocation: obj.collocation || '', example: obj.example || '',
                image_ref: obj.image_ref || '', audio_ref: obj.audio_ref || '',
                tags: obj.tags || '', created_at: now, updated_at: now, deleted: '0'
              };
              S.items.push(it); queueOutbox('items', it.id); added++;
            }
          });
          persist(['decks', 'items', 'outbox']);
          S.importState = null;
          toast(`นำเข้าเสร็จ: เพิ่ม ${added} · อัปเดต ${updated} · ข้าม ${skipped}`);
          renderDecks();
          if (S.config.autoEnrich && S.config.url && S.config.token && navigator.onLine) {
            sync({ silent: true, enrichOnly: true });
          }
        } }, `ยืนยันนำเข้า (${validAll + (st.dupMode === 'skip' ? 0 : dupAll)} คำ)`)
      )
    )
  );
}
function importFullBackup(obj) {
  const progObj = asObj(obj.srs_progress);
  applyPull({
    decks: asArr(obj.decks), vocab_items: asArr(obj.vocab_items),
    srs_progress: Object.values(progObj), attempt_logs: asArr(obj.attempt_logs)
  });
  asArr(obj.decks).forEach(d => d && d.id && queueOutbox('decks', d.id));
  asArr(obj.vocab_items).forEach(i => i && i.id && queueOutbox('items', i.id));
  Object.values(progObj).forEach(p => {
    if (p && p.item_id) queueOutbox('progress', pKey(str(p.item_id), str(p.mode) || 'meaning'));
  });
  persist();
  toast('นำเข้าข้อมูลสำรองเรียบร้อย');
}
function ensureDefaultDeck() {
  const existing = activeDecks()[0];
  if (existing) return existing;
  const now = nowISO();
  const d = { id: 'deck_' + uid(), name: 'คำศัพท์ทั่วไป', description: '', created_at: now, updated_at: now, deleted: '0' };
  S.decks.push(d); queueOutbox('decks', d.id); persist(['decks', 'outbox']);
  return d;
}

/* ===== TAB 2: เพิ่มคำ ===== */
function renderAdd() {
  const editItem = S.editingItemId ? S.items.find(i => i.id === S.editingItemId) : null;
  const decks = activeDecks();
  const defaultDeckId = editItem ? editItem.deck_id : (S.selectedDeckId && decks.some(d => d.id === S.selectedDeckId) ? S.selectedDeckId : (decks[0] ? decks[0].id : ''));

  const seg = editItem ? null : h('div', { class: 'seg' },
    h('button', { class: S.addMode === 'quick' ? 'active' : '', onclick: () => { S.addMode = 'quick'; renderAdd(); } }, 'Quick Add'),
    h('button', { class: S.addMode === 'full' ? 'active' : '', onclick: () => { S.addMode = 'full'; renderAdd(); } }, 'Editor เต็ม')
  );

  const deckSel = h('select', {},
    decks.map(d => h('option', { value: d.id, selected: d.id === defaultDeckId }, d.name)),
    h('option', { value: '__new__', selected: !decks.length }, '＋ สร้างชุด "คำศัพท์ทั่วไป" อัตโนมัติ')
  );
  const wordIn = h('input', { type: 'text', placeholder: 'เช่น resilient', value: editItem ? editItem.word : '' });
  const dupBox = h('div', {});
  const meaningIn = h('input', { type: 'text', placeholder: 'เช่น ยืดหยุ่น, ฟื้นตัวเร็ว', value: editItem ? editItem.meaning_th : '' });
  const posSel = h('select', {}, POS_LIST.map(p => h('option', { value: p, selected: (editItem && editItem.pos === p) }, p || '— ไม่ระบุ —')));
  const defIn = h('input', { type: 'text', placeholder: 'able to recover quickly from difficulties', value: editItem ? editItem.definition_en : '' });
  const colIn = h('input', { type: 'text', placeholder: 'resilient economy', value: editItem ? editItem.collocation : '' });
  const exIn = h('textarea', { placeholder: 'She is resilient enough to bounce back.' }, editItem ? editItem.example : '');
  const curTags = editItem ? parseTags(editItem.tags) : [];
  const curLevel = editItem ? getLevel(editItem) : '';
  const levelSel = h('select', {},
    [['', '— ไม่ระบุ —'], ['easy', 'easy'], ['medium', 'medium'], ['hard', 'hard']]
      .map(([v, t]) => h('option', { value: v, selected: curLevel === v }, t))
  );
  const tagsIn = h('input', { type: 'text', placeholder: 'academic, toeic (คั่นด้วยจุลภาค)', value: curTags.filter(t => !t.startsWith('level:')).join(', ') });
  const imgRefIn = h('input', { type: 'text', placeholder: 'อีโมจิ เช่น 🧠 หรือ URL https://…', value: editItem ? editItem.image_ref : '' });
  const audioRefIn = h('input', { type: 'text', placeholder: 'เว้นว่างเพื่อใช้เสียง TTS หรือเติมจากชีต', value: editItem ? editItem.audio_ref : '' });
  const previewWrap = h('div', {}, renderMediaEl(editItem ? editItem.image_ref : '', 'media-preview', { pos: editItem && editItem.pos, word: editItem && editItem.word }));
  const imgFile = h('input', { type: 'file', accept: 'image/*' });

  imgFile.addEventListener('change', async () => {
    const f = imgFile.files[0]; if (!f) return;
    try {
      const ref = await resizeImageFile(f, 512);
      imgRefIn.value = ref;
      previewWrap.replaceChildren(renderMediaEl(ref, 'media-preview', { pos: posSel.value, word: wordIn.value }));
      toast('ย่อรูปและเตรียมบันทึกแล้ว');
    } catch (e) { toast(e.message); }
  });
  imgRefIn.addEventListener('input', () => previewWrap.replaceChildren(renderMediaEl(imgRefIn.value, 'media-preview', { pos: posSel.value, word: wordIn.value })));

  function updateDup() {
    const dups = findDuplicates(wordIn.value, editItem ? editItem.id : null);
    if (!dups.length) { dupBox.replaceChildren(); return; }
    dupBox.replaceChildren(h('div', { class: 'alert alert-warn' },
      dups.map(d => h('div', {}, `${d.kind === 'exact' ? '⚠️ พบคำซ้ำ' : 'ℹ️ คำใกล้เคียง'}: ${d.item.word} (${d.item.meaning_th}) — ชุด ${deckNameById(d.item.deck_id)}`))
    ));
  }
  wordIn.addEventListener('input', updateDup);
  updateDup();

  const assistBtn = h('button', { class: 'btn btn-soft btn-sm', type: 'button', onclick: async () => {
    const w = str(wordIn.value);
    if (!w) return toast('พิมพ์คำศัพท์ก่อนกดช่วยแปล');
    assistBtn.disabled = true; assistBtn.textContent = 'กำลังแปล…';
    try {
      const res = await api({ action: 'assist', text: w, direction: 'en2th' });
      meaningIn.value = res.translation;
      toast('Draft Assist เติมคำแปลแล้ว (ตรวจทานก่อนบันทึก)');
    } catch (e) {
      toast('ช่วยแปลไม่ได้: ' + e.message);
    } finally {
      assistBtn.disabled = false; assistBtn.textContent = '✨ แปลไทย';
    }
  } }, '✨ แปลไทย');

  const saveWord = (keepAdding) => {
    const word = str(wordIn.value);
    const meaning_th = str(meaningIn.value);
    const image_ref = str(imgRefIn.value);
    if (!word) return toast('กรุณากรอกคำศัพท์ (word)');
    if (!meaning_th && !image_ref && !S.config.autoEnrich) {
      return toast('ต้องกรอก meaning_th หรือใส่รูปภาพ หรือเปิด Auto-Enrich ในตั้งค่า');
    }

    let deckId = deckSel.value;
    if (deckId === '__new__' || !deckId) deckId = ensureDefaultDeck().id;
    const tagList = parseTags(tagsIn.value).filter(t => !t.startsWith('level:'));
    if (levelSel.value) tagList.push('level:' + levelSel.value);
    const now = nowISO();

    if (editItem) {
      Object.assign(editItem, {
        deck_id: deckId, word, pos: posSel.value, meaning_th, definition_en: str(defIn.value),
        collocation: str(colIn.value), example: str(exIn.value), image_ref,
        audio_ref: str(audioRefIn.value), tags: tagList.join(','), updated_at: now
      });
      queueOutbox('items', editItem.id);
      persist(['items', 'outbox']);
      toast('แก้ไขคำศัพท์เรียบร้อย');
      S.editingItemId = null; S.selectedDeckId = deckId;
      goTab('decks');
    } else {
      const it = {
        id: 'it_' + uid(), deck_id: deckId, word, pos: posSel.value, meaning_th,
        definition_en: str(defIn.value), collocation: str(colIn.value), example: str(exIn.value),
        image_ref, audio_ref: str(audioRefIn.value), tags: tagList.join(','),
        created_at: now, updated_at: now, deleted: '0'
      };
      S.items.push(it);
      queueOutbox('items', it.id);
      persist(['items', 'outbox']);
      toast(`เพิ่ม "${word}" เรียบร้อย`);
      if (keepAdding) {
        S.selectedDeckId = deckId;
        wordIn.value = ''; meaningIn.value = ''; defIn.value = ''; colIn.value = ''; exIn.value = ''; imgRefIn.value = ''; audioRefIn.value = '';
        dupBox.replaceChildren(); previewWrap.replaceChildren(renderMediaEl('', 'media-preview'));
        wordIn.focus();
      } else {
        S.selectedDeckId = deckId; goTab('decks');
      }
    }
    if (S.config.autoEnrich && S.config.url && S.config.token && navigator.onLine) {
      sync({ silent: true, enrichOnly: true });
    }
  };

  const fullFields = (editItem || S.addMode === 'full') ? [
    h('div', { class: 'grid-2' },
      h('div', { class: 'field' }, h('label', {}, 'ชนิดคำ (POS)'), posSel),
      h('div', { class: 'field' }, h('label', {}, 'ระดับความยาก'), levelSel)
    ),
    h('div', { class: 'field' }, h('label', {}, 'คำอธิบายภาษาอังกฤษ (definition_en)'), defIn),
    h('div', { class: 'field' }, h('label', {}, 'Collocation'), colIn),
    h('div', { class: 'field' }, h('label', {}, 'ตัวอย่างประโยค (example — ใช้ในโหมด Cloze)'), exIn),
    h('div', { class: 'field' }, h('label', {}, 'แท็ก (tags)'), tagsIn),
    h('div', { class: 'field' },
      h('label', {}, 'รูปภาพ / อีโมจิ (image_ref — ย่อเหลือ 512px อัตโนมัติ)'),
      h('div', { class: 'row-nowrap' }, previewWrap, h('div', { class: 'grow' }, imgRefIn, h('div', { class: 'mt-1' }, imgFile)))
    ),
    h('div', { class: 'field' },
      h('label', {}, 'ลิงก์เสียง (audio_ref — ไม่บังคับ)'),
      h('div', { class: 'input-row' }, audioRefIn, h('button', { class: 'btn btn-sm', type: 'button', onclick: () => speakWord({ word: wordIn.value, audio_ref: audioRefIn.value }) }, '🔊 ทดสอบ'))
    )
  ] : [];

  render(
    h('section', { class: 'card' },
      h('div', { class: 'row-between' },
        h('h2', {}, editItem ? 'แก้ไขคำศัพท์' : 'เพิ่มคำศัพท์ใหม่'),
        editItem ? h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { S.editingItemId = null; goTab('decks'); } }, 'ยกเลิก') : null
      ),
      seg,
      h('div', { class: 'field' }, h('label', {}, 'ชุดคำ'), deckSel),
      h('div', { class: 'field' }, h('label', {}, 'คำศัพท์ (word) *'), h('div', { class: 'input-row' }, wordIn, assistBtn), dupBox),
      h('div', { class: 'field' }, h('label', {}, 'ความหมายไทย (meaning_th)'), meaningIn),
      fullFields,
      h('div', { class: 'row mt-2' },
        h('button', { class: 'btn btn-primary grow', onclick: () => saveWord(!editItem) }, editItem ? 'บันทึกการแก้ไข' : 'บันทึกและเพิ่มคำถัดไป'),
        !editItem ? h('button', { class: 'btn', onclick: () => saveWord(false) }, 'บันทึกแล้วดูคลังคำ') : null
      )
    )
  );
}

/* ===== TAB 3: เล่น ===== */
function renderPlayHub() {
  const decks = activeDecks();
  const pool = itemsOfDeck(S.playDeckId);
  const dueAll = pool.filter(i => MODES.some(m => isDue(i.id, m.id))).length;

  const deckSel = h('select', { onchange: e => { S.playDeckId = e.target.value; renderPlayHub(); } },
    h('option', { value: 'all', selected: S.playDeckId === 'all' }, `ทุกชุดคำ (${activeItems().length} คำ)`),
    decks.map(d => h('option', { value: d.id, selected: S.playDeckId === d.id }, `${d.name} (${itemsOfDeck(d.id).length} คำ)`))
  );
  const countSel = h('select', { onchange: e => { S.playCount = Number(e.target.value); } },
    [5, 10, 15, 20].map(n => h('option', { value: n, selected: S.playCount === n }, `${n} คำ / รอบ`))
  );
  const practiceChk = h('input', { type: 'checkbox', checked: S.playPractice, onchange: e => { S.playPractice = e.target.checked; } });

  const modeGrid = h('div', { class: 'grid-2 mt-1' }, MODES.map(m => {
    const due = pool.filter(i => isDue(i.id, m.id)).length;
    const minNeed = (m.id === 'spell') ? 1 : 2;
    const disabled = pool.length < minNeed;
    return h('button', { class: 'mode-card', disabled, onclick: () => startGame(m.id) },
      h('span', { class: 'mode-ico' }, m.ico),
      h('span', { class: 'mode-title' }, m.name),
      h('span', { class: 'mode-desc' }, m.desc),
      h('span', { class: `chip mt-1 ${due ? 'chip-due' : ''}` }, due ? `รอทวน ${due}` : 'พร้อมฝึกซ้ำ')
    );
  }));

  render(
    h('section', { class: 'card' },
      h('h2', {}, 'เลือกชุดคำและโหมดเกม'),
      h('div', { class: 'grid-2 mt-1' },
        h('div', { class: 'field' }, h('label', {}, 'ชุดคำ'), deckSel),
        h('div', { class: 'field' }, h('label', {}, 'จำนวนคำต่อรอบ'), countSel)
      ),
      h('label', { class: 'check-row' }, practiceChk, 'โหมดฝึกซ้ำ (ไม่บันทึกผลลง SRS)'),
      h('p', { class: 'muted small mt-1 mb-0' }, `ในชุดที่เลือกมี ${pool.length} คำ · ถึงกำหนดทบทวนอย่างน้อย 1 โหมด: ${dueAll} คำ`)
    ),
    !pool.length ? h('section', { class: 'card empty' },
      h('p', { class: 'empty-ico' }, '🎯'),
      h('p', { class: 'muted' }, 'ยังไม่มีคำศัพท์ให้เล่น เพิ่มคำเองหรือกดโหลดชุดตัวอย่าง'),
      h('button', { class: 'btn btn-primary btn-sm', onclick: () => { loadSampleDeck(); renderPlayHub(); } }, '✨ เพิ่มชุดคำตัวอย่าง 12 คำ')
    ) : modeGrid
  );
}

function startGame(modeId) {
  let pool = itemsOfDeck(S.playDeckId);
  if (!pool.length) return toast('ไม่มีคำศัพท์ในชุดที่เลือก');
  if (modeId === 'cloze') {
    const withEx = pool.filter(i => i.example && maskWordInSentence(i.example, i.word) !== i.example);
    if (!withEx.length) {
      toast('โหมด Cloze ใช้ได้ดีที่สุดเมื่อมีตัวอย่างประโยค — จะแสดงคำอธิบาย/บริบทแทน');
    }
  }
  const due = shuffle(pool.filter(i => S.progress[pKey(i.id, modeId)] && isDue(i.id, modeId)));
  const fresh = shuffle(pool.filter(i => !S.progress[pKey(i.id, modeId)]));
  let queue = [...due, ...fresh].slice(0, S.playCount);
  let practice = S.playPractice;
  if (!queue.length) {
    if (!practice && !confirm('ยังไม่มีคำที่ถึงกำหนดทบทวนในโหมดนี้\nต้องการฝึกซ้ำแบบไม่นับ SRS ไหม?')) return;
    queue = shuffle(pool).slice(0, S.playCount);
    practice = true;
  }
  S.session = {
    id: 'ses_' + uid(), mode: modeId, pool, queue, total: queue.length,
    done: 0, practice, results: [], stats: buildConfusionStats(),
    current: null, answered: false, chosenId: '', isCorrect: false,
    answerMs: 0, shownAt: 0, hinted: false
  };
  syncNavActive();
  nextPlayCard();
}

function nextPlayCard() {
  stopSpeech();
  const s = S.session; if (!s) return;
  if (!s.queue.length) return renderSessionReview();
  s.current = s.queue[0];
  s.answered = false; s.chosenId = ''; s.isCorrect = false;
  s.hinted = false; s.answerMs = 0; s.shownAt = Date.now();
  s.lastDistractorIds = [];
  renderActivePlay();
  if (s.mode === 'audio') setTimeout(() => { if (S.session === s) speakWord(s.current); }, 120);
}

function exitGame() {
  if (!confirm('ออกจากรอบนี้? คำที่ประเมินไปแล้วถูกบันทึกไว้')) return;
  stopSpeech(); S.session = null; syncNavActive(); renderPlayHub();
  if (pendingCount()) sync({ silent: true });
}

function renderActivePlay() {
  const s = S.session, it = s.current;
  const mInfo = MODE_MAP[s.mode];
  const fill = h('div', { class: 'bar-fill' });
  fill.style.width = `${s.total ? Math.round((s.done / s.total) * 100) : 0}%`;

  const head = h('div', { class: 'session-head' },
    h('button', { class: 'btn btn-ghost btn-sm', onclick: exitGame, 'aria-label': 'ออก' }, '✕'),
    h('div', { class: 'bar' }, fill),
    h('span', { class: 'muted small' }, `${s.done}/${s.total}`),
    h('span', { class: 'chip chip-primary' }, `${mInfo.ico} ${mInfo.name}`)
  );

  const hintBox = h('div', { class: 'alert alert-info', hidden: true });
  const hintBtn = h('button', { class: 'btn btn-sm btn-ghost', onclick: () => {
    s.hinted = true;
    const maskedCol = it.collocation ? maskWordInSentence(it.collocation, it.word) : '';
    const maskedEx = it.example ? maskWordInSentence(it.example, it.word) : '';
    const text = s.mode === 'spell'
      ? `ตัวอักษรสลับ: ${scrambleWord(it.word)}`
      : (maskedCol ? `บริบท: ${maskedCol}` : (it.definition_en ? `EN: ${maskWordInSentence(it.definition_en, it.word)}` : (maskedEx ? `ประโยค: ${maskedEx}` : `ขึ้นต้นด้วย: ${it.word.slice(0, 1)}… (${it.word.length} ตัวอักษร)`)));
    hintBox.textContent = text;
    hintBox.hidden = false;
  } }, s.mode === 'spell' ? '🔀 ใบ้สลับตัวอักษร' : '💡 ดูบริบท');

  const skipForgotBtn = h('button', { class: 'btn btn-sm btn-ghost', onclick: () => {
    if (s.answered) return;
    s.answerMs = Date.now() - s.shownAt;
    commitConfidence('forgot', false, '');
  } }, 'ลืมเลย (ข้าม)');

  const bodyCard = h('section', { class: 'card' });
  const feedback = h('div', { class: 'mt-1' });
  const confArea = h('div', {});

  const showConfidenceStep = (isCorrect, chosenId, msgText, msgCls) => {
    s.answered = true;
    s.isCorrect = isCorrect;
    s.chosenId = chosenId || '';
    s.answerMs = Date.now() - s.shownAt;
    feedback.replaceChildren(h('div', { class: `alert ${msgCls}` }, msgText));
    const buttons = [
      ['sure', isCorrect ? 'แม่น (จำได้จริง)' : 'แม่น (มั่นใจแต่ผิด!)', isCorrect ? 'btn-ok' : 'btn-danger'],
      ['guess', 'เดา', 'btn-guess'],
      ['forgot', 'ลืม', 'btn-warn']
    ];
    confArea.replaceChildren(
      h('div', { class: 'conf-box' },
        h('p', { class: 'conf-title' }, 'ประเมินความมั่นใจของคุณ (กด 1–3 ได้)'),
        h('div', { class: 'grid-3' }, buttons.map(([tag, label, cls], i) =>
          h('button', { class: `btn btn-sm ${cls}`, onclick: () => commitConfidence(tag, isCorrect, s.chosenId) },
            h('span', { class: 'kbd' }, i + 1), label)
        ))
      )
    );
    S.keys = e => {
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < buttons.length) commitConfidence(buttons[idx][0], isCorrect, s.chosenId);
    };
  };

  if (s.mode === 'pic_flash') {
    const distractors = pickSmartDistractors(it, s.pool, 3, x => x.word, s.stats);
    s.lastDistractorIds = distractors.map(d => d.id);
    const opts = shuffle([it, ...distractors]);
    const btns = [];
    opts.forEach((opt, i) => {
      const b = h('button', { class: 'choice-btn', onclick: () => {
        if (s.answered) return;
        const ok = opt.id === it.id;
        btns.forEach(x => { x.btn.disabled = true; if (x.id === it.id) x.btn.classList.add('is-ok'); });
        if (!ok) b.classList.add('is-bad');
        showConfidenceStep(
          ok,
          ok ? '' : opt.id,
          ok ? `ถูกต้อง! ${it.word} = ${it.meaning_th}` : `คำตอบคือ “${it.word}” (${it.meaning_th})`,
          ok ? 'alert-ok' : 'alert-bad'
        );
      } }, h('span', { class: 'kbd' }, i + 1), opt.word);
      btns.push({ btn: b, id: opt.id });
    });

    const audioBtn = h('button', {
      type: 'button',
      class: 'btn btn-soft btn-sm',
      onclick: () => speakWord(it)
    }, '🔊 ฟังเสียงคำปริศนา');

    bodyCard.append(
      renderVocabMediaEl(it, 'study-media pic-flash-media'),
      h('div', { class: 'row-between mt-1' },
        h('p', { class: 'study-sub mb-0' }, 'ดูภาพและฟังเสียงปริศนา แล้วเลือกคำศัพท์ให้ถูกต้อง'),
        audioBtn
      ),
      h('div', { class: 'choices mt-2' }, btns.map(x => x.btn))
    );
    S.keys = e => {
      if (e.key.toLowerCase() === 'r') return speakWord(it);
      const i = Number(e.key) - 1;
      if (!s.answered && i >= 0 && i < btns.length) btns[i].btn.click();
    };

  } else if (s.mode === 'tile') {
    const clues = [
      { label: 'ความหมายไทย', val: it.meaning_th || '(ไม่มี)', open: true },
      { label: 'ภาพประกอบ', val: it.image_ref || '', isMedia: true, open: !it.meaning_th && !!it.image_ref },
      { label: 'ชนิดคำ / ระดับ', val: [it.pos, getLevel(it)].filter(Boolean).join(' · ') || 'ไม่ระบุ', open: false },
      { label: 'คำอธิบาย (EN)', val: it.definition_en ? maskWordInSentence(it.definition_en, it.word) : (it.collocation ? maskWordInSentence(it.collocation, it.word) : 'ไม่มีคำอธิบาย'), open: false }
    ];
    const grid = h('div', { class: 'clue-grid' }, clues.map(cl => {
      const tile = h('button', { class: `clue-tile ${cl.open ? 'revealed' : ''}`, type: 'button' });
      const drawTile = () => {
        if (cl.open) {
          tile.classList.add('revealed');
          tile.replaceChildren(h('span', { class: 'clue-label' }, cl.label), cl.isMedia && cl.val ? renderMediaEl(cl.val, 'thumb', { pos: it.pos, word: it.word }) : h('span', {}, cl.val || 'ไม่มีภาพ'));
        } else {
          tile.replaceChildren(h('span', { class: 'clue-label' }, 'แผ่นป้ายปิดอยู่'), h('span', {}, `แตะเพื่อเปิด: ${cl.label}`));
        }
      };
      drawTile();
      tile.addEventListener('click', () => {
        if (cl.open || s.answered) return;
        cl.open = true; s.hinted = true; drawTile();
      });
      return tile;
    }));
    const distractors = pickSmartDistractors(it, s.pool, 3, x => x.word, s.stats);
    s.lastDistractorIds = distractors.map(d => d.id);
    const opts = shuffle([it, ...distractors]);
    const btns = [];
    opts.forEach((opt, i) => {
      const b = h('button', { class: 'choice-btn', onclick: () => {
        if (s.answered) return;
        const ok = opt.id === it.id;
        btns.forEach(x => { x.btn.disabled = true; if (x.id === it.id) x.btn.classList.add('is-ok'); });
        if (!ok) b.classList.add('is-bad');
        showConfidenceStep(ok, ok ? '' : opt.id, ok ? `ถูกต้อง! ${it.word} = ${it.meaning_th}` : `คำตอบที่ถูกคือ “${it.word}” (${it.meaning_th})`, ok ? 'alert-ok' : 'alert-bad');
      } }, h('span', { class: 'kbd' }, i + 1), opt.word);
      btns.push({ btn: b, id: opt.id });
    });
    bodyCard.append(h('p', { class: 'study-sub' }, 'แตะเปิดแผ่นป้ายให้น้อยที่สุด แล้วทายคำศัพท์'), grid, h('div', { class: 'choices' }, btns.map(x => x.btn)));
    S.keys = e => { const i = Number(e.key) - 1; if (!s.answered && i >= 0 && i < btns.length) btns[i].btn.click(); };

  } else if (s.mode === 'meaning' || s.mode === 'audio') {
    const distractors = pickSmartDistractors(it, s.pool, 3, x => x.meaning_th || x.image_ref, s.stats);
    s.lastDistractorIds = distractors.map(d => d.id);
    const opts = shuffle([it, ...distractors]);
    const btns = [];
    opts.forEach((opt, i) => {
      const label = opt.meaning_th || opt.image_ref || opt.word;
      const b = h('button', { class: 'choice-btn', onclick: () => {
        if (s.answered) return;
        const ok = opt.id === it.id;
        btns.forEach(x => { x.btn.disabled = true; if (x.id === it.id) x.btn.classList.add('is-ok'); });
        if (!ok) b.classList.add('is-bad');
        showConfidenceStep(ok, ok ? '' : opt.id, ok ? `ถูกต้อง! ${it.word} — ${it.meaning_th}` : `คำตอบคือ “${it.word}” = ${it.meaning_th}`, ok ? 'alert-ok' : 'alert-bad');
      } }, h('span', { class: 'kbd' }, i + 1), label);
      btns.push({ btn: b, id: opt.id });
    });
    if (s.mode === 'audio') {
      bodyCard.append(
        h('p', { class: 'study-sub' }, 'ฟังเสียงให้ดี แล้วเลือกความหมายที่ถูกต้อง'),
        h('div', { class: 'text-center' }, h('button', { class: 'btn btn-primary', onclick: () => speakWord(it) }, '🔊 เล่นเสียงอีกครั้ง')),
        h('div', { class: 'choices mt-2' }, btns.map(x => x.btn))
      );
    } else {
      bodyCard.append(
        it.image_ref ? renderMediaEl(it.image_ref, 'study-media', { pos: it.pos, word: it.word }) : null,
        h('p', { class: 'study-term' }, it.word),
        h('p', { class: 'study-sub' }, [it.pos, getLevel(it)].filter(Boolean).join(' · ') || 'เลือกความหมายที่ถูกต้อง'),
        h('div', { class: 'choices' }, btns.map(x => x.btn))
      );
    }
    S.keys = e => { const i = Number(e.key) - 1; if (!s.answered && i >= 0 && i < btns.length) btns[i].btn.click(); };

  } else if (s.mode === 'cloze' || s.mode === 'clash') {
    const distractors = pickSmartDistractors(it, s.pool, 3, x => x.word, s.stats);
    s.lastDistractorIds = distractors.map(d => d.id);
    const opts = shuffle([it, ...distractors]);
    const btns = [];
    opts.forEach((opt, i) => {
      const b = h('button', { class: 'choice-btn', onclick: () => {
        if (s.answered) return;
        const ok = opt.id === it.id;
        btns.forEach(x => { x.btn.disabled = true; if (x.id === it.id) x.btn.classList.add('is-ok'); });
        if (!ok) b.classList.add('is-bad');
        showConfidenceStep(ok, ok ? '' : opt.id, ok ? `ถูกต้อง! ${it.word} (${it.meaning_th})` : `คำตอบคือ “${it.word}” (${it.meaning_th})`, ok ? 'alert-ok' : 'alert-bad');
      } }, h('span', { class: 'kbd' }, i + 1), opt.word);
      btns.push({ btn: b, id: opt.id });
    });
    if (s.mode === 'cloze') {
      const masked = it.example ? maskWordInSentence(it.example, it.word) : '';
      const hasBlank = masked.includes('______');
      bodyCard.append(
        h('p', { class: 'study-sub' }, hasBlank ? 'เลือกคำที่เติมลงในช่องว่างได้ถูกต้อง' : 'คำนี้ยังไม่มีประโยคตัวอย่าง — เลือกจากความหมาย/คำอธิบาย'),
        h('div', { class: 'cloze-box' }, hasBlank ? masked : (it.definition_en ? maskWordInSentence(it.definition_en, it.word) : it.meaning_th)),
        h('div', { class: 'choices' }, btns.map(x => x.btn))
      );
    } else {
      bodyCard.append(
        h('p', { class: 'study-sub' }, '⚔️ แยกคำที่คล้ายกันให้ถูก'),
        h('div', { class: 'cloze-box' }, it.meaning_th || it.definition_en || it.example),
        h('div', { class: 'choices' }, btns.map(x => x.btn))
      );
    }
    S.keys = e => { const i = Number(e.key) - 1; if (!s.answered && i >= 0 && i < btns.length) btns[i].btn.click(); };

  } else if (s.mode === 'spell') {
    const inp = h('input', { type: 'text', placeholder: 'พิมพ์คำศัพท์ภาษาอังกฤษ…', autocomplete: 'off', spellcheck: 'false' });
    const submitBtn = h('button', { class: 'btn btn-primary btn-block mt-1', type: 'button', onclick: () => {
      if (s.answered) return;
      const ans = normWord(inp.value);
      if (!ans) return toast('กรุณาพิมพ์คำตอบก่อน');
      const ok = ans === normWord(it.word);
      inp.disabled = true; submitBtn.disabled = true;
      showConfidenceStep(ok, ok ? '' : 'typo:' + ans, ok ? `สะกดถูกต้อง! ${it.word}` : `คำที่ถูกคือ “${it.word}” (คุณพิมพ์: ${inp.value})`, ok ? 'alert-ok' : 'alert-bad');
    } }, 'ตรวจคำตอบ');
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submitBtn.click(); } });
    bodyCard.append(
      it.image_ref ? renderMediaEl(it.image_ref, 'study-media', { pos: it.pos, word: it.word }) : null,
      h('p', { class: 'study-term' }, it.meaning_th || '(ดูภาพด้านบน)'),
      it.pos ? h('p', { class: 'study-sub' }, it.pos) : null,
      inp, submitBtn
    );
    setTimeout(() => inp.focus(), 60);
  }

  bodyCard.append(
    h('div', { class: 'row-between mt-2' }, hintBtn, skipForgotBtn),
    hintBox, feedback, confArea
  );
  render(head, bodyCard);
}

function commitConfidence(confidence, isCorrect, chosenId) {
  const s = S.session; if (!s || !s.current) return;
  const it = s.queue.shift();
  const attempt = {
    attempt_id: 'att_' + uid(),
    session_id: s.id,
    item_id: it.id,
    mode: s.mode,
    is_correct: isCorrect ? '1' : '0',
    confidence_tag: confidence,
    response_ms: String(Math.max(0, s.answerMs)),
    distractor_ids: (s.lastDistractorIds || []).join(','),
    chosen_id: chosenId || '',
    hinted: s.hinted ? '1' : '0',
    timestamp: nowISO()
  };

  let srsNote = '';
  if (!s.practice) {
    const res = applySRS(it.id, s.mode, isCorrect, confidence, s.answerMs, s.hinted);
    srsNote = res.note;
    if (srsNote === 'misconception') toast('บันทึกเป็น "เข้าใจผิด" — จะทวนใหม่ใน 5 นาที');
  }

  S.logs.push(attempt);
  if (S.logs.length > MAX_LOCAL_LOGS) S.logs = S.logs.slice(-MAX_LOCAL_LOGS);
  queueOutbox('logs', attempt.attempt_id);
  persist(['progress', 'logs', 'outbox']);

  s.results.push({ item: it, isCorrect, confidence, ms: s.answerMs, hinted: s.hinted, note: srsNote });
  if (!isCorrect || confidence === 'forgot') {
    s.queue.push(it);
  } else {
    s.done++;
  }
  nextPlayCard();
}

function renderSessionReview() {
  const s = S.session;
  const totalAns = s.results.length;
  const okCount = s.results.filter(r => r.isCorrect).length;
  const acc = totalAns ? Math.round((okCount / totalAns) * 100) : 0;
  const misCount = s.results.filter(r => r.note === 'misconception').length;
  const slowOk = s.results.filter(r => r.isCorrect && r.ms >= SLOW_MS).length;

  render(
    h('section', { class: 'card text-center' },
      h('p', { class: 'empty-ico' }, acc >= 80 ? '🌟' : acc >= 50 ? '👍' : '💪'),
      h('h2', {}, 'จบรอบแล้ว!'),
      h('div', { class: 'grid-3 mt-1' },
        h('div', { class: 'kpi ok' }, h('span', { class: 'val' }, `${acc}%`), h('span', { class: 'lbl' }, 'ความแม่นยำ')),
        h('div', { class: 'kpi warn' }, h('span', { class: 'val' }, String(slowOk)), h('span', { class: 'lbl' }, 'ถูกแต่ช้า')),
        h('div', { class: 'kpi bad' }, h('span', { class: 'val' }, String(misCount)), h('span', { class: 'lbl' }, 'เข้าใจผิด'))
      ),
      h('div', { class: 'row mt-2' },
        h('button', { class: 'btn btn-primary grow', onclick: () => { S.session = null; syncNavActive(); renderPlayHub(); sync({ silent: true }); } }, 'กลับหน้าเล่น'),
        h('button', { class: 'btn btn-soft grow', onclick: () => { S.session = null; goTab('stats'); sync({ silent: true }); } }, 'ดูสถิติ')
      )
    ),
    h('section', { class: 'card' },
      h('h3', {}, 'สรุปรายคำในรอบนี้'),
      s.results.map(r => h('div', { class: 'ledger-row' },
        h('div', {}, h('strong', {}, r.item.word), h('span', { class: 'muted small' }, ` — ${r.item.meaning_th}`)),
        h('span', { class: `chip ${r.note === 'misconception' ? 'chip-bad' : r.isCorrect ? (r.confidence === 'guess' ? 'chip-info' : 'chip-ok') : 'chip-due'}` },
          r.note === 'misconception' ? 'เข้าใจผิด' : !r.isCorrect ? 'ผิด' : r.confidence === 'guess' ? 'เดาถูก' : `${(r.ms / 1000).toFixed(1)}s`
        )
      ))
    )
  );
  sync({ silent: true });
}

/* ===== TAB 4: สถิติและแดชบอร์ด ===== */
function renderStats() {
  const items = activeItems();
  const byId = new Map(S.items.map(i => [i.id, i]));
  let learn = 0, rev = 0, mast = 0, risk = 0;
  items.forEach(it => {
    const st = getItemBestStatus(it.id);
    if (st === 'Mastered') mast++;
    else if (st === 'Review') rev++;
    else learn++;
    if (isItemAtRisk(it.id)) risk++;
  });

  const modeBars = MODES.map(m => {
    const ls = S.logs.filter(l => l.mode === m.id);
    const ok = ls.filter(l => String(l.is_correct) === '1').length;
    const pct = ls.length ? Math.round((ok / ls.length) * 100) : 0;
    const fill = h('div', { class: `stat-bar-fill ${pct < 50 ? 'bad' : pct < 75 ? 'warn' : ''}` });
    fill.style.width = `${pct}%`;
    return h('div', { class: 'stat-bar-row' },
      h('div', { class: 'row-between tiny' }, h('span', {}, `${m.ico} ${m.name}`), h('span', { class: 'muted' }, ls.length ? `${ok}/${ls.length} (${pct}%)` : 'ยังไม่มีข้อมูล')),
      h('div', { class: 'stat-bar-track' }, fill)
    );
  });

  const slowMap = new Map();
  S.logs.forEach(l => {
    const t = Number(l.response_ms) || 0;
    if (String(l.is_correct) === '1' && t >= SLOW_MS) {
      const prev = slowMap.get(l.item_id) || { sum: 0, n: 0 };
      slowMap.set(l.item_id, { sum: prev.sum + t, n: prev.n + 1 });
    }
  });
  const slowList = [...slowMap.entries()].map(([id, v]) => ({ item: byId.get(id), avg: v.sum / v.n, n: v.n }))
    .filter(x => x.item).sort((a, b) => b.avg - a.avg).slice(0, 8);

  const misLogs = S.logs.filter(l => String(l.is_correct) === '0' && l.confidence_tag === 'sure');
  const guessLogs = S.logs.filter(l => String(l.is_correct) === '1' && l.confidence_tag === 'guess');
  const pairStats = buildConfusionStats().pairCount;
  const pairs = [...pairStats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, cnt]) => {
    const [a, b] = k.split('||');
    return { a: byId.get(a), b: byId.get(b), cnt };
  }).filter(p => p.a && p.b);

  const ledgerSeg = h('div', { class: 'seg' },
    [['all', 'ทั้งหมด'], ['mis', `เข้าใจผิด (${misLogs.length})`], ['guess', `เดาถูก (${guessLogs.length})`], ['pairs', `คู่สับสน (${pairs.length})`]]
      .map(([v, label]) => h('button', { class: S.statsLedgerFilter === v ? 'active' : '', onclick: () => { S.statsLedgerFilter = v; renderStats(); } }, label))
  );
  const ledgerBody = [];
  if (S.statsLedgerFilter === 'pairs') {
    pairs.forEach(p => ledgerBody.push(h('div', { class: 'ledger-row' },
      h('span', {}, `${p.a.word} ↔ ${p.b.word}`),
      h('span', { class: 'chip chip-bad' }, `สับสน ${p.cnt} ครั้ง`)
    )));
  } else {
    let list = S.statsLedgerFilter === 'mis' ? misLogs
      : S.statsLedgerFilter === 'guess' ? guessLogs
      : [...misLogs, ...guessLogs];
    list = list.slice(-20).reverse();
    list.forEach(l => {
      const it = byId.get(l.item_id);
      if (!it) return;
      const isMis = String(l.is_correct) === '0' && l.confidence_tag === 'sure';
      ledgerBody.push(h('div', { class: 'ledger-row' },
        h('div', {}, h('strong', {}, it.word), h('span', { class: 'muted tiny' }, ` · ${MODE_MAP[l.mode] ? MODE_MAP[l.mode].name : l.mode}`)),
        h('span', { class: `chip ${isMis ? 'chip-bad' : 'chip-info'}` }, isMis ? 'เข้าใจผิด' : 'เดาถูก')
      ));
    });
  }

  const days = [];
  for (let i = 13; i >= 0; i--) {
    const dt = new Date(Date.now() - i * 86400000);
    const key = dt.toISOString().slice(0, 10);
    days.push({ key, label: `${dt.getDate()}/${dt.getMonth() + 1}`, total: 0, ok: 0 });
  }
  const dayMap = new Map(days.map(d => [d.key, d]));
  S.logs.forEach(l => {
    const d = dayMap.get(str(l.timestamp).slice(0, 10));
    if (d) { d.total++; if (String(l.is_correct) === '1') d.ok++; }
  });
  const maxTot = Math.max(5, ...days.map(d => d.total));
  const W = 560, H = 170, PL = 28, PR = 12, PT = 14, PB = 28;
  const plotW = W - PL - PR, plotH = H - PT - PB;
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-svg' });
  [0, 50, 100].forEach(pct => {
    const y = PT + plotH * (1 - pct / 100);
    svg.append(svgEl('line', { x1: PL, y1: y, x2: W - PR, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }));
    svg.append(svgEl('text', { x: 2, y: y + 4, fill: '#64748b', 'font-size': 9 }, `${pct}%`));
  });
  const stepX = plotW / days.length;
  const pts = [];
  days.forEach((d, idx) => {
    const x = PL + idx * stepX + stepX / 2;
    const bh = (d.total / maxTot) * plotH;
    svg.append(svgEl('rect', { x: x - 8, y: PT + plotH - bh, width: 16, height: bh, rx: 3, fill: '#cbd5e1' }));
    if (idx % 2 === 0 || idx === days.length - 1) {
      svg.append(svgEl('text', { x, y: H - 8, fill: '#64748b', 'font-size': 9, 'text-anchor': 'middle' }, d.label));
    }
    if (d.total > 0) {
      const py = PT + plotH * (1 - d.ok / d.total);
      pts.push({ x, y: py });
    }
  });
  if (pts.length > 1) {
    svg.append(svgEl('polyline', {
      fill: 'none', stroke: '#059669', 'stroke-width': 2.2,
      points: pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
    }));
  }
  pts.forEach(p => svg.append(svgEl('circle', { cx: p.x, cy: p.y, r: 3.2, fill: '#059669' })));

  render(
    h('section', { class: 'card' },
      h('h2', {}, 'ภาพรวมความก้าวหน้า'),
      h('div', { class: 'grid-kpi mt-1' },
        h('div', { class: 'kpi' }, h('span', { class: 'val' }, String(items.length)), h('span', { class: 'lbl' }, 'คำทั้งหมด')),
        h('div', { class: 'kpi' }, h('span', { class: 'val' }, String(learn)), h('span', { class: 'lbl' }, 'Learning')),
        h('div', { class: 'kpi info' }, h('span', { class: 'val' }, String(rev)), h('span', { class: 'lbl' }, 'Review')),
        h('div', { class: 'kpi ok' }, h('span', { class: 'val' }, String(mast)), h('span', { class: 'lbl' }, 'Mastered')),
        h('div', { class: 'kpi bad' }, h('span', { class: 'val' }, String(risk)), h('span', { class: 'lbl' }, 'เสี่ยงลืม'))
      )
    ),
    h('section', { class: 'card' }, h('h3', {}, 'แนวโน้ม 14 วันล่าสุด (แท่ง = จำนวนครั้ง · เส้นเขียว = % ถูก)'), h('div', { class: 'chart-wrap mt-1' }, svg)),
    h('section', { class: 'card' }, h('h3', {}, 'ความแม่นยำรายโหมด'), modeBars),
    h('section', { class: 'card' },
      h('h3', {}, 'ตอบถูกแต่ช้า (≥ 5 วินาที)'),
      slowList.length ? slowList.map(x => h('div', { class: 'ledger-row' },
        h('span', {}, `${x.item.word} (${x.item.meaning_th})`),
        h('span', { class: 'chip chip-due' }, `เฉลี่ย ${(x.avg / 1000).toFixed(1)} วิ`)
      )) : h('p', { class: 'muted small mb-0' }, 'ยังไม่มีคำที่ตอบถูกช้า')
    ),
    h('section', { class: 'card' },
      h('h3', {}, 'Error & Guess Ledger'),
      ledgerSeg,
      ledgerBody.length ? ledgerBody : h('p', { class: 'muted small mb-0' }, 'ยังไม่มีรายการในหมวดนี้')
    )
  );
}

/* ===== TAB 5: ตั้งค่า + ชุดคำตัวอย่าง ===== */
function loadSampleDeck() {
  const now = nowISO();
  let deck = activeDecks().find(d => d.id === 'deck_sample_v3');
  if (!deck) {
    deck = { id: 'deck_sample_v3', name: 'Sample: Academic & Confusables', description: 'ชุดตัวอย่างสำหรับทดลองเล่นครบทั้ง 7 โหมด', created_at: now, updated_at: now, deleted: '0' };
    S.decks.push(deck); queueOutbox('decks', deck.id);
  }
  const samples = [
    ['affect', 'v.', 'ส่งผลกระทบต่อ', 'to produce a change in someone or something', 'affect the outcome', 'Sleep loss can affect your memory.', '⚡', 'level:medium,confusable'],
    ['effect', 'n.', 'ผลลัพธ์, ผลกระทบ', 'a result or consequence of an action', 'side effect', 'The new policy had a positive effect.', '🎯', 'level:medium,confusable'],
    ['economic', 'adj.', 'เกี่ยวกับเศรษฐกิจ', 'related to trade, industry, or money', 'economic growth', 'The country faces economic challenges.', '📈', 'level:medium,confusable'],
    ['economical', 'adj.', 'ประหยัด, คุ้มค่า', 'using no more than necessary', 'economical car', 'This lamp is very economical to run.', '💡', 'level:medium,confusable'],
    ['resilient', 'adj.', 'ยืดหยุ่น, ฟื้นตัวเร็ว', 'able to recover quickly from hardship', 'resilient community', 'Plants here are resilient to drought.', '🌱', 'level:medium,academic'],
    ['mitigate', 'v.', 'บรรเทา, ลดความรุนแรง', 'to make something less severe or painful', 'mitigate the risk', 'Trees help mitigate urban heat.', '🛡️', 'level:hard,academic'],
    ['ambiguous', 'adj.', 'คลุมเครือ, กำกวม', 'having more than one possible meaning', 'ambiguous answer', 'His reply was somewhat ambiguous.', '🌫️', 'level:hard,academic'],
    ['pragmatic', 'adj.', 'เน้นใช้งานจริง', 'dealing with things sensibly and realistically', 'pragmatic approach', 'We need a pragmatic plan for the project.', '🧭', 'level:hard,academic'],
    ['carry', 'v.', 'ถือ, ขน, นำพา', 'to hold and move something', 'carry out', 'She carried the box up the stairs.', '📦', 'level:easy'],
    ['scarce', 'adj.', 'หายาก, ขาดแคลน', 'insufficient for demand', 'scarce resource', 'Clean water became scarce in summer.', '🏜️', 'level:medium,academic'],
    ['abundant', 'adj.', 'อุดมสมบูรณ์, มีมากมาย', 'existing in large quantities', 'abundant supply', 'The island has abundant wildlife.', '🌿', 'level:medium,academic'],
    ['vivid', 'adj.', 'ชัดเจน, สดใส', 'producing clear images in the mind', 'vivid memory', 'I have a vivid memory of that trip.', '🎨', 'level:easy,academic']
  ];
  let added = 0;
  samples.forEach(([word, pos, meaning_th, definition_en, collocation, example, image_ref, tags]) => {
    if (activeItems().some(i => normWord(i.word) === normWord(word))) return;
    const it = {
      id: 'it_' + uid(), deck_id: deck.id, word, pos, meaning_th, definition_en, collocation,
      example, image_ref, audio_ref: '', tags, created_at: now, updated_at: now, deleted: '0'
    };
    S.items.push(it); queueOutbox('items', it.id); added++;
  });
  persist(['decks', 'items', 'outbox']);
  toast(added ? `เพิ่มชุดคำตัวอย่างแล้ว ${added} คำ` : 'มีชุดคำตัวอย่างครบแล้ว');
}

function renderSettings() {
  const urlIn = h('input', { type: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://script.google.com/macros/s/…/exec', value: S.config.url });
  const tokIn = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'กรอก Token ของคุณ', value: S.config.token });
  const enrichChk = h('input', { type: 'checkbox', checked: !!S.config.autoEnrich });
  const eyeBtn = h('button', { class: 'btn btn-soft btn-sm', type: 'button', onclick: () => { tokIn.type = tokIn.type === 'password' ? 'text' : 'password'; } }, '👁');
  const saveBtn = h('button', { class: 'btn btn-primary grow', onclick: async () => {
    const u = str(urlIn.value), t = str(tokIn.value);
    if (!URL_RE.test(u)) return toast('URL ต้องเป็นลิงก์ Web App ที่ลงท้ายด้วย /exec');
    if (!t) return toast('กรุณากรอก Token');
    S.config = { url: u, token: t, autoEnrich: !!enrichChk.checked }; S.lastError = ''; persist(['config']);
    if (!navigator.onLine) return toast('บันทึกแล้ว จะ Sync เมื่อออนไลน์');
    saveBtn.disabled = true; saveBtn.textContent = 'กำลังทดสอบ…';
    await sync();
    saveBtn.disabled = false; saveBtn.textContent = 'บันทึกและทดสอบ Sync';
  } }, 'บันทึกและทดสอบ Sync');

  const last = S.lastSync ? new Date(S.lastSync).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' }) : 'ยังไม่เคย';
  render(
    h('section', { class: 'card' },
      h('h2', {}, 'เชื่อมต่อ Google Sheets (API v3)'),
      h('p', { class: 'muted small' }, 'เก็บเฉพาะในเครื่องนี้ ไม่ถูกอัปโหลดขึ้น GitHub · ใช้งานออฟไลน์ได้แม้ไม่เชื่อมต่อ'),
      h('div', { class: 'field' }, h('label', {}, 'Web App URL'), urlIn, h('p', { class: 'hint' }, 'Apps Script → Deploy → Web app (ลงท้าย /exec)')),
      h('div', { class: 'field' }, h('label', {}, 'Token'), h('div', { class: 'input-row' }, tokIn, eyeBtn), h('p', { class: 'hint' }, 'ต้องตรงกับค่า API_TOKEN ใน Script Properties (แนะนำ 16 ตัวขึ้นไป)')),
      h('label', { class: 'check-row' }, enrichChk, 'เติมช่องว่างอัตโนมัติในชีต (definition_en, collocation, example, audio_ref, tags, image_ref)'),
      h('div', { class: 'row' },
        saveBtn,
        h('button', { class: 'btn btn-sm', onclick: () => sync() }, '⟳ Sync'),
        h('button', { class: 'btn btn-soft btn-sm', onclick: () => sync({ enrichOnly: true }) }, '✨ เติมช่องว่าง')
      ),
      h('p', { class: 'muted tiny mt-1 mb-0' }, `Sync ล่าสุด: ${last} · คิวรอส่ง: ${pendingCount()} รายการ`),
      S.lastError ? h('p', { class: 'alert alert-bad' }, S.lastError) : null
    ),
    h('section', { class: 'card' },
      h('h3', {}, 'เครื่องมือข้อมูล'),
      h('div', { class: 'row mt-1' },
        h('button', { class: 'btn btn-soft btn-sm', onclick: loadSampleDeck }, '✨ เพิ่มชุดคำตัวอย่าง 12 คำ'),
        h('button', { class: 'btn btn-sm', onclick: exportJSON }, '⬇ สำรอง JSON'),
        h('button', { class: 'btn btn-sm', onclick: exportCSV }, '⬇ ส่งออก CSV')
      )
    ),
    h('section', { class: 'card' },
      h('h3', {}, 'ล้างข้อมูลในเครื่อง'),
      h('p', { class: 'muted small' }, 'ข้อมูลบนชีตไม่หาย แต่รายการที่ยังไม่ Sync และรูปในเครื่อง (IndexedDB) จะถูกล้าง'),
      h('button', { class: 'btn btn-danger btn-sm', onclick: async () => {
        const n = pendingCount();
        if (!confirm(n ? `ยังมี ${n} รายการที่รอส่ง Sync จะหายถาวร ยืนยันไหม?` : 'ยืนยันล้างข้อมูลในเครื่องทั้งหมด?')) return;
        LS.clearAll();
        try { await IDB.clear(); } catch {}
        location.reload();
      } }, 'ล้างข้อมูลในเครื่อง')
    ),
    h('p', { class: 'version' }, `Vocab Tiles Lab v${APP_VERSION}`)
  );
}

/* ===== Boot ===== */
document.querySelectorAll('#bottomNav .nav-btn').forEach(btn => {
  btn.addEventListener('click', () => goTab(btn.dataset.tab, { clearDeck: btn.dataset.tab === 'decks', clearImport: true }));
});
$('netStatus').addEventListener('click', () => sync());
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.key === 'Escape' && S.session) return exitGame();
  if (S.keys) S.keys(e);
});
window.addEventListener('online', () => { updateStatus(); if (pendingCount()) sync({ silent: true }); });
window.addEventListener('offline', () => updateStatus());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && navigator.onLine && pendingCount()) sync({ silent: true });
});
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

updateStatus();
goTab('decks');
if (S.config.url && S.config.token && navigator.onLine) sync({ silent: true });
