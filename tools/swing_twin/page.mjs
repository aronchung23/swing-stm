/* page.mjs - 在 node 裡跑真的遊戲頁面 main.js，不用瀏覽器：主迴圈的順序、斷線暫停、提示文字都是真的程式。
 * 假的只有瀏覽器：畫面元素、時鐘、計時器、WebSocket、3D 場景。時間由測試一格一格往前推，同樣的輸入一定得到同樣的結果。
 * 同一時間只能跑一個頁面（瀏覽器的東西是全域的）；openPage 會換成新的一頁。 */
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const PROJECT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SCENE = `export class View { constructor() { this.effects = []; } resize() {} render() {}
  update(game, shown, dt, follow, assist) { this.last = { shown, follow, assist }; }
  hitEffect(pos, shot, power) { this.effects.push({ pos, shot, power }); } landEffect(pos) { this.effects.push({ pos, land: true }); } }`;
let hooked = false, pages = 0, page = null;

/* index.html 裡一開始就藏起來的元素 */
const HIDDEN = new Set(['cue0', 'cue1', 'lost', 'check', 'timing']);
class El {
  constructor(id) { Object.assign(this, { id, style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', hidden: HIDDEN.has(id), on: {}, classes: new Set() }); }
  get classList() {
    const c = this.classes;
    return { add: (n) => c.add(n), remove: (n) => c.delete(n), contains: (n) => c.has(n), toggle: (n, f = !c.has(n)) => (f ? c.add(n) : c.delete(n), f) };
  }
  addEventListener(type, fn) { (this.on[type] ??= []).push(fn); }
  /* 畫面上看得到的字（橫幅、提示收起來之後字還在，要一起看有沒有顯示） */
  get text() { return (this.innerHTML || this.textContent || '').replace(/<[^>]*>/g, ''); }
  get shown() { return !this.hidden && (!/^(popup|banner|calib)/.test(this.id) || this.classes.has('show')); }
}

class Page {
  constructor() {
    Object.assign(this, { now: 1000, els: new Map(), timers: [], timerId: 0, inbox: [], raf: null, keys: [], sent: [], store: new Map(), ws: null, frames: 0 });
    this.body = new El('body');
  }
  el(id) { if (!this.els.has(id)) this.els.set(id, new El(id)); return this.els.get(id); }

  /* 收到一則 WebSocket 訊息（at：什麼時候到，毫秒；預設現在） */
  deliver(text, at = this.now) {
    let k = this.inbox.length;
    while (k && this.inbox[k - 1].at > at) k--;
    this.inbox.splice(k, 0, { at, text });
  }
  status(boards, lost = [], at) { this.deliver(JSON.stringify({ type: 'status', boards, lost, build: 'test' }), at); }

  /* 往前推 ms 毫秒、畫一格。兩格之間到的封包和計時器，照時間先後處理 */
  frame(ms = 1000 / 60) {
    const end = this.now + ms;
    for (;;) {
      const t = this.timers.reduce((b, x) => (!b || x.at < b.at ? x : b), null), m = this.inbox[0];
      const at = Math.min(t?.at ?? Infinity, m?.at ?? Infinity);
      if (at > end) break;
      this.now = Math.max(this.now, at);
      if (t?.at === at) { this.timers.splice(this.timers.indexOf(t), 1); t.fn(); }
      else { this.inbox.shift(); if (this.ws?.readyState === 1) this.ws.onmessage({ data: m.text }); }
    }
    this.now = end;
    const cb = this.raf;
    this.raf = null; this.frames++;
    cb?.(end);
  }
  run(seconds, ms = 1000 / 60, each = null) { for (let k = Math.round(seconds * 1000 / ms); k > 0; k--) { each?.(); this.frame(ms); } }

  key(code, type = 'keydown') { for (const fn of this.on?.[type] ?? []) fn({ code, repeat: false, preventDefault() {} }); }
  press(code) { this.key(code); this.key(code, 'keyup'); }

  /* 頁面送出的紀錄。真的執行時由 bridge.py 加上時間 t（秒）、寫進 swings.jsonl */
  get rows() { return this.sent.filter((s) => s.text.startsWith('log|')).map((s) => ({ t: s.at / 1000, ...JSON.parse(s.text.slice(4)) })); }
}

function installBrowser() {
  const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set('window', { addEventListener: (type, fn) => ((page.on ??= {})[type] ??= []).push(fn) });
  set('document', { hidden: false, getElementById: (id) => page.el(id), querySelectorAll: () => [], get body() { return page.body; } });
  set('localStorage', { getItem: (k) => page.store.get(k) ?? null, setItem: (k, v) => page.store.set(k, String(v)) });
  set('performance', { now: () => page.now });
  set('requestAnimationFrame', (fn) => { page.raf = fn; });
  set('setTimeout', (fn, ms = 0) => { page.timers.push({ id: ++page.timerId, at: page.now + ms, fn }); return page.timerId; });
  set('clearTimeout', (id) => { page.timers = page.timers.filter((t) => t.id !== id); });
  set('WebSocket', class {
    static OPEN = 1;
    constructor() { this.readyState = 0; page.ws = this; page.timers.push({ id: ++page.timerId, at: page.now, fn: () => { this.readyState = 1; this.onopen?.(); } }); }
    send(text) { page.sent.push({ at: page.now, text }); }
    close() { if (this.readyState !== 3) { this.readyState = 3; this.onclose?.(); } }
  });
}

/* 開一頁。root：專案資料夾（可以指到別的版本比較）；params：網址參數；store：localStorage 一開始的內容 */
export async function openPage({ root = PROJECT, params = 'mode=2p&assist=0.3', store = {}, scene = SCENE } = {}) {
  if (!hooked) {
    hooked = true;
    registerHooks({ resolve: (spec, ctx, next) => (spec === './scene.js' && page?.scene ? { url: page.scene, shortCircuit: true } : next(spec, ctx)) });
  }
  page = new Page();
  page.scene = scene && `data:text/javascript,${encodeURIComponent(scene)}`;
  for (const [k, v] of Object.entries(store)) page.store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  installBrowser();
  Object.defineProperty(globalThis, 'location', { value: { search: `?${params}`, host: 'test', reload() { page.reloaded = true; } }, configurable: true, writable: true });
  const mine = page;
  await import(`${pathToFileURL(join(root, 'pc/web/js/main.js')).href}?page=${++pages}`);
  return Object.assign(mine, window.__game);
}
