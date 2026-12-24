/* duo.mjs - 雙人對戰的數位分身：兩個虛擬玩家、兩支球拍，在真的頁面（main.js，見 page.mjs）裡互打整場。
 * 用法：node tools/swing_twin/duo.mjs [--games=16] [--link=usb,wifi] [--fps=60,144] [--assist=0.3] [--jobs=8] [--seed=1] [--root=別的版本的資料夾] [--verbose]
 *       --link=usb+wifi：玩家 1 用 USB、玩家 2 用 Wi-Fi
 *       --zones：每一球都去打（不讓球），照落點分區看接到幾成
 *       --faults：打到一半隨機出事（單支或兩支斷線、按到重設鍵），數「球拍不能用的時候失的分」
 *       node tools/swing_twin/duo.mjs --mirror     兩人換邊、球鏡射，整場應該一模一樣（只差左右前後相反）
 * 每位玩家：自己的 RacketInput、自己的 UID、自己的朝向（yaw0）、自己的板子時鐘（一塊剛開機、一塊開了好幾個小時）。
 *   揮拍   使用者 12/22 晚上對電腦的真實揮拍（姿態、角速度、板子的偵測延遲都是真的），兩位玩家抽同一堆，所以結果應該一樣。
 *   選拍   看對手打過來的球會不會、什麼時候經過高手 / 平揮 / 低手的拍心高度，挑來得及的。
 *   時機   球落到拍心高度的時刻 + 真人量到的早晚（TIMING）；看到球到揮拍峰值不會比 0.44 秒快。
 *   雜動作 打完球收拍、對方發球時動拍子：也用真實紀錄（被遊戲判成「這顆打過了」的那些），檢查會不會干擾對方。
 * 封包跟板子送的一樣（Q 52 Hz、G、H、L、I、B），傳輸見 Usb、Wifi。 */
import { loadRows, extractSwings, calibrate } from './data.mjs';
import { swingProfile, faceNormal, seeded } from './twin.mjs';
import { openPage } from './page.mjs';
import { predict } from '../../pc/web/js/sim.js';
import { humanCenter } from '../../pc/web/js/racket.js';
import { RacketInput, qMul, qConj, qRotate } from '../../pc/web/js/input.js';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SINCE = 1797938000;                      // 12/22 晚上，用現在的揮拍規則打的比賽
const Q_MS = 1000 / 52;
/* 揮拍峰值 − 球落到拍心高度（秒）：[中位數, 標準差]，12/22 量的 */
const TIMING = { over: [0.04, 0.06], flat: [-0.05, 0.06], low: [-0.12, 0.07] };
const REACT = [0.5, 0.05], REACT_MIN = 0.44;   // 看到對方擊球到自己揮拍峰值最快幾秒

const normalize = (a) => { const n = Math.hypot(...a) || 1; return a.map((x) => x / n); };
const qz = (a) => [Math.cos(a / 2), 0, 0, Math.sin(a / 2)];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const smooth = (x) => { const t = clamp(x, 0, 1); return t * t * (3 - 2 * t); };
const gauss = (rng) => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
/* 把轉動 d 縮成 k 倍 */
function part(d, k) {
  const q = d[0] < 0 ? d.map((x) => -x) : d, half = Math.acos(Math.min(1, q[0])), s = Math.sin(half);
  if (s < 1e-6) return [1, 0, 0, 0];
  const f = Math.sin(half * k) / s;
  return [Math.cos(half * k), q[1] * f, q[2] * f, q[3] * f];
}
const angleDeg = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a.reduce((s, x, k) => s + x * b[k], 0)))) * 180 / Math.PI;

/* 揮拍庫：全部轉成「螢幕在正前方」的座標（yaw0 = 0），玩家再轉成自己的朝向 */
export function loadPool(path = join(here, '../../pc/logs/swings.jsonl')) {
  const rows = loadRows(path).filter((r) => r.t > SINCE && (r.k === 'swing' || r.k === 'ignored' && r.trail));
  const why = new Map(rows.filter((r) => r.k === 'ignored').map((r) => [r.t, r.reason]));
  const all = extractSwings(rows.map((r) => ({ ...r, k: 'swing' })));
  calibrate(all);
  const pool = { over: [], flat: [], low: [], serve: [], fidget: [], prepare: [] };
  for (const s of all) {
    if (!s.trail || !s.calib) continue;
    const turn = qz(-s.calib.yaw0), pr = swingProfile(s), r = new RacketInput(0);
    r.rBody = s.calib.rBody; r.nBody = faceNormal(s.calib.rBody);
    s.level = { q: (t) => normalize(qMul(turn, pr.q(t))), gyro: pr.qGyro, mg: pr.mg };
    s.wLevel = qRotate(turn, s.w);
    s.yc = humanCenter(0, { x: 0, z: 0 }, r.racketAxes(s.level.q(0)).dir)[1];   // 揮到最快那一刻拍心多高
    s.kind = s.headY > 0.5 ? 'over' : s.headY < -0.1 && s.dir[2] > 0.1 ? 'low' : 'flat';
    s.sweep = s.power <= 0.6 && Math.atan2(s.rawDir[1], s.rawDir[0]) < -0.7;     // 輕輕往左掃：球在左邊時遊戲當成「移過去準備反手」，不算揮拍
    const reason = why.get(s.t);
    if (reason) pool[reason === 'prepare' ? 'prepare' : 'fidget'].push(s);
    else if (s.phase === 'serve') pool.serve.push(s);
    else if (s.power > 0.3 || s.kind === 'low' && s.power > 0.1) pool[s.kind].push(s);
  }
  return pool;
}

/* 板子的姿態：拍軸 R 轉到 r、拍面轉到 f（r、f 互相垂直，玩家座標：往前、往左、往上） */
function turnTo(r, f, R) {
  const N = faceNormal(R), c = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const A = [R, N, c(R, N)], B = [r, f, c(r, f)], M = [0, 1, 2].map((i) => [0, 1, 2].map((j) => A.reduce((sum, a, k) => sum + B[k][i] * a[j], 0)));
  // 四個分量裡挑最大的當除數，才不會除到接近 0
  const d = [1 + M[0][0] + M[1][1] + M[2][2], 1 + M[0][0] - M[1][1] - M[2][2], 1 - M[0][0] + M[1][1] - M[2][2], 1 - M[0][0] - M[1][1] + M[2][2]];
  const k = d.indexOf(Math.max(...d)), [a, b, e, p, q, u] = [M[2][1] - M[1][2], M[0][2] - M[2][0], M[1][0] - M[0][1], M[0][1] + M[1][0], M[0][2] + M[2][0], M[1][2] + M[2][1]];
  return normalize([[d[0], a, b, e], [a, d[1], p, q], [b, p, d[2], u], [e, q, u, d[3]]][k]);
}

/* 合成的揮拍庫：不需要 pc/logs 的紀錄，給測試用。拍子繞一個軸轉，角速度是一個峰 */
export function samplePool(seed = 7) {
  const rng = seeded(seed), R = [0, -1, 0], pool = { over: [], flat: [], low: [], serve: [], fidget: [], prepare: [] }, D = Math.PI / 180;
  const make = (kind, el, side, peak) => {         // el：拍頭的仰角；side：平揮，拍子伸在右邊
    const r = side ? [0, -Math.cos(el * D), Math.sin(el * D)] : [Math.cos(el * D), 0, Math.sin(el * D)];
    const f = side ? [1, 0, 0] : el > 0 ? [Math.sin(el * D), 0, -Math.cos(el * D)] : [-Math.sin(el * D), 0, Math.cos(el * D)];
    const w = (side ? [0, 0, 1] : [0, el > 0 ? 1 : -1, 0]).map((x) => x * peak), s = { peak, w, q: turnTo(r, f, R), acc: 3, age: Math.round(30 + 60 * rng()), stroke: 0, gd: null, kind, sweep: false, calib: { rBody: R } };
    const pr = swingProfile(s);
    Object.assign(s, { level: { q: pr.q, gyro: pr.qGyro, mg: pr.mg }, wLevel: w, yc: humanCenter(0, { x: 0, z: 0 }, [-r[1], r[2], -r[0]])[1] });
    return s;
  };
  for (let k = 0; k < 12; k++) {
    const u = () => 2 * rng() - 1;
    pool.over.push(make('over', 80 + 10 * u(), false, Math.round(1300 + 300 * u())));
    pool.flat.push(make('flat', 5 + 15 * u(), true, Math.round(1200 + 300 * u())));
    pool.low.push(make('low', -65 + 10 * u(), false, Math.round(1000 + 200 * u())));
    pool.serve.push(make('low', -50 + 6 * u(), false, Math.round(1100 + 200 * u())));
    pool.fidget.push(make('flat', 5 + 15 * u(), true, Math.round(600 + 100 * u())));
  }
  return pool;
}

/* ---------------- 傳輸 ---------------- */
/* USB：1～4 毫秒，不會掉 */
export class Usb {
  constructor(rng) { this.rng = rng; this.last = 0; this.port = 'COM'; this.stats = {}; }
  send(t, stamp, line) {
    this.last = Math.max(this.last + 0.01, t + 1 + this.rng() * 3);
    return [{ at: this.last, line: /^[HL]/.test(line) ? `${line},pcus=${Math.round(60 + this.rng() * 200)}` : line }];
  }
}
/* Wi-Fi：照韌體的 app_wifi.c 分包（每包附上一包當備份），照 pc/wifi_input.py 收（recover、ArrivalDelay）。
 * 平常 5～20 毫秒；平均每 8 秒塞住一次（40～120 毫秒，之後一起到）；每包 1.2% 會掉，偶爾一次短干擾連掉兩三包。 */
export class Wifi {
  constructor(rng) {
    Object.assign(this, { rng, port: 'Wi-Fi', sent: 0, last: 0, queue: [], backup: [], seq: 0, prev: null, offsets: [], stall: [0, 0], nextStall: 8000 * rng(), jam: 0,
      stats: { packets: 0, dropped: 0, repaired: 0, lostH: 0, H: 0, late: 0 } });
  }
  send(t, stamp, line) {
    this.queue.push(line);
    if (line[0] === 'G') return [];              // 緊接著的 H 併成一包
    const lines = this.queue; this.queue = [];
    const out = Math.max(t, this.sent + 3), backup = this.backup, seq = ++this.seq, tick = stamp + (out - t);   // 模組一次只能送一包，約 3 毫秒
    this.sent = out; this.backup = lines;
    return this.air(out, tick, seq, lines, backup);
  }
  air(t, tick, seq, lines, backup) {
    const { rng, stats } = this;
    stats.packets++; stats.H += lines.some((l) => l[0] === 'H');
    if (rng() < 0.002) this.jam = t + 12;        // 短干擾：接下來 12 毫秒送的都沒了
    if (rng() < 0.012 || t < this.jam) { stats.dropped++; return []; }
    if (t > this.nextStall) { this.stall = [t, t + 40 + rng() * 80]; this.nextStall = t - Math.log(1 - rng()) * 8000; }
    const from = t < this.stall[1] ? this.stall[1] : t;
    const at = Math.max(this.last + 0.2, from + 5 + Math.min(15, -Math.log(1 - rng()) * 4));
    this.last = at;
    // --- 電腦這一端 ---
    const step = this.prev === null ? 1 : seq - this.prev;
    this.prev = seq;
    if (step > 1 && backup.length) { lines = [...backup, ...lines]; stats.repaired++; }
    this.offsets = this.offsets.filter((o) => at - o.at <= 1500);
    this.offsets.push({ at, off: at - tick });
    const excess = this.offsets.length < 3 ? 0 : Math.max(0, Math.round(at - tick - Math.min(...this.offsets.map((o) => o.off)) - 3));
    const out = [];
    for (let line of lines) {
      const hit = line[0] === 'H';
      if (hit || line[0] === 'L') {
        const lag = Math.round(tick) - +line.split(',')[1];
        if (lag + excess <= 400) line += `,lagms=${lag + excess}`;
        else if (hit) { stats.late++; continue; }
        line += `,pcus=${Math.round(60 + rng() * 200)}`;
      } else if (line[0] === 'Q' && excess > 140) continue;
      out.push({ at: at + 0.3, line });
    }
    return out;
  }
}

/* ---------------- 虛擬玩家 ---------------- */
export class Human {
  constructor(page, idx, pool, { seed = 1, uid = 'TWIN0000', yaw0 = 0, clock0 = 0, link = 'usb', noise = true, leave = 0.7 } = {}) {
    Object.assign(this, { leave, page, idx, pool, uid, yaw0, clock0, noise, rng: seeded(seed), hand: seeded(seed + 5000), segs: [], outs: [], plan: null, swings: [], up: true, resting: false });
    this.net = new (link === 'wifi' ? Wifi : Usb)(seeded(seed + 9000));
    this.turn = qz(yaw0);
    this.k = Math.ceil((page.now + clock0) / Q_MS);
    this.beat = page.now + this.hand() * 1000;
    this.ready = this.readyPose('over');
    this.segs.push({ t0: -Infinity, dur: 0, q: () => this.ready, gyro: () => 0 });
  }
  get game() { return this.page.game; }
  get me() { return this.page.rackets[this.idx]; }
  pick(list, ok = null) { const L = ok ? list.filter(ok) : list; return L[Math.floor(this.rng() * L.length)]; }
  readyPose(kind) { return this.pick(this.pool[kind]).level.q(-0.6); }

  /* 從 t0（毫秒）開始改做另一個動作；跟原本姿態的差距在 dur 毫秒內收掉，拍子不會瞬移 */
  move(t0, dur, q, gyro = null, mg = null) {
    const from = this.pose(t0), d = qMul(from, qConj(q(t0)));
    while (this.segs.length > 1 && this.segs.at(-1).t0 >= t0) this.segs.pop();
    this.segs.push({ t0, dur, q, gyro, mg, d });
    if (this.segs.length > 6) this.segs.shift();
  }
  seg(t) { let k = this.segs.length - 1; while (k > 0 && this.segs[k].t0 > t) k--; return this.segs[k]; }
  pose(t) {
    const s = this.seg(t), q = s.q(t), left = s.d && t < s.t0 + s.dur ? 1 - smooth((t - s.t0) / s.dur) : 0;
    return left > 0 ? normalize(qMul(part(s.d, left), q)) : q;
  }
  /* Q 封包裡的角速度：濾過波，晚 17 毫秒 */
  gyro(t) {
    const s = this.seg(t - 17);
    if (s.gyro && t - 17 > s.t0 + s.dur) return s.gyro(t);
    return angleDeg(this.pose(t - 22), this.pose(t - 12)) / 0.01;
  }

  hold(q, t0, dur = 450) { this.move(t0, dur, () => q); }

  /* 球拍出事：sec 秒沒有資料。reboot：板子重新開機，時鐘從頭、水平零點換掉，回來要重新指向螢幕按一下 */
  fail(sec, reboot = false) {
    this.up = false; this.outs = []; this.after = null;
    this.back = { at: this.page.now + sec * 1000, reboot };
    this.bad = this.page.now;                             // 從這時候開始不能打，直到 good
    this.good = Infinity;
  }
  recover() {
    const { page, back } = this;
    this.back = null; this.up = true;
    if (back.reboot) {
      this.clock0 = 300 - page.now;
      this.turn = qz(this.yaw0 += 1 + 4 * this.rng());
      this.net = new this.net.constructor(this.net.rng);
    }
    this.k = Math.ceil((page.now + this.clock0) / Q_MS);
    this.beat = page.now + 50;
  }
  usable() { return this.up && this.me.calib === 3; }
  /* 畫面說要重新對準：1～2.5 秒後把拍子指向螢幕，停住再按 */
  aim(now) {
    this.aimAt ??= now + 1000 + 1500 * this.rng();
    if (now < this.aimAt || this.outs.length) return;
    if (!this.aiming) { this.aiming = now + 800; this.after = null; this.hold(pointing(this.pool.over[0].calib.rBody), now, 300); }
    else if (now >= this.aiming) { this.aiming = this.aimAt = null; this.button(); this.after = { at: now + 250, q: this.ready }; }
  }
  /* 安排一下揮拍：峰值在 T（毫秒）；t0 開始動 */
  swing(s, T, t0, purpose) {
    const rel = (t) => (t - T) / 1000;
    this.move(t0, clamp(T - 90 - t0, 60, 260), (t) => s.level.q(Math.min(0.3, Math.max(-0.6, rel(t)))),
      (t) => (rel(t) < -0.3 ? 4 : rel(t) > 0.3 ? 0 : s.level.gyro(rel(t))), (t) => s.level.mg(rel(t)));
    this.outs.push({ at: T + (s.age ?? 30), s, T, purpose });
    this.plan = { s, T, purpose };
    this.swings.push({ T, purpose, kind: s.kind, peak: s.peak });
    // 揮完收拍，回到下一個準備姿勢
    this.after = { at: T + 300, q: this.readyPose(this.rng() < 0.75 ? 'over' : 'flat') };
  }

  stamp(t) { return Math.round(t + this.clock0); }
  push(t, line) { for (const m of this.net.send(t, t + this.clock0, line)) this.page.deliver(`${this.idx}|${line === null ? '' : m.line}`, m.at); }

  /* 送出到 until（頁面時間）為止板子會送的封包 */
  pump(until) {
    if (!this.up) return;
    for (;;) {
      const tq = this.k * Q_MS - this.clock0, h = this.outs[0]?.at ?? Infinity, t = Math.min(tq, h, this.beat, this.after?.at ?? Infinity);
      if (t > until) return;
      if (t === this.after?.at) { const a = this.after; this.after = null; if (this.seg(t).t0 <= t) this.hold(a.q, t); continue; }
      if (t === h) {
        const { s, T } = this.outs.shift(), stamp = this.stamp(h), age = s.age ?? 30, w = qRotate(this.turn, s.wLevel);
        const q = normalize(qMul(this.turn, s.level.q(0)));
        this.push(t, `G,${stamp},${s.stroke ?? 0},0,0,${(s.gd ?? [-1, -1, -1, -1]).join(',')},0,${age}`);
        this.push(t, `H,${stamp},${s.peak},${w.map(Math.round).join(',')},${q.map((x) => Math.round(x * 1e4)).join(',')},${Math.round((s.acc ?? 1) * 1000)}`);
        this.push(t, `L,${stamp},0,0,0,0,0,0,0,0,0`);
        void T;
      } else if (t === tq) {
        this.k++;
        if (this.resting) continue;
        const q = qMul(this.turn, this.pose(t)), mg = this.seg(t).mg?.(t) ?? 1000;
        const g = this.gyro(t) + (this.noise ? 6 + 6 * this.hand() : 0);
        this.push(t, `Q,${this.stamp(t)},${q.map((x) => Math.round(x * 1e4)).join(',')},${Math.round(g)},${Math.round(mg)}`);
      } else {
        this.beat += 1000;
        this.push(t, `I,${this.uid},24,1,52,0,0,0,0,${this.resting ? 241 : 240}`);
      }
    }
  }
  button(kind = 1, t = this.page.now) { this.push(t, `B,${this.stamp(t)},${kind}`); }

  /* 對手把球打過來了：決定用哪一種揮法、什麼時候揮 */
  see(e) {
    const g = this.game, s = this.idx ? -1 : 1, start = (g.time - (e.held ? 0 : e.backdated)) * 1000 + this.sync;
    const pr = predict(e.pos, [...g.shuttle.v]);
    this.plan = null;
    e.land = [pr.land[0], pr.land[2] * s];
    if (pr.netHit || pr.land[2] * s <= 0) return 'net';
    const over = Math.max(Math.abs(pr.land[0]) - 2.59, Math.abs(pr.land[2]) - 6.7);
    if (over > 0.35 && this.rng() < this.leave) return 'leave';
    const react = Math.max(REACT_MIN, REACT[0] + REACT[1] * gauss(this.rng));
    const fall = (y) => {
      const P = pr.path;
      for (let k = 1; k < P.length; k++) if (P[k].vy < 0 && P[k].y <= y && P[k - 1].y > y && P[k].z * s > 0.4)
        return P[k - 1].t + (P[k - 1].y - y) / (P[k - 1].y - P[k].y) * (P[k].t - P[k - 1].t);
      return null;
    };
    const order = this.rng() < 0.8 ? ['over', 'flat', 'low'] : ['flat', 'over', 'low'], me = g.players[this.idx];
    const left = pr.path.some((p) => p.z * s > 0.4 && p.y < 2.5 && (p.x - me.x) * s < -0.2), fits = (q) => !(left && q.sweep);      // 球在左邊，不會往左掃
    for (const kind of order) {
      const swing = this.pick(this.pool[kind], fits), t = fall(swing.yc);
      if (t === null) continue;
      const at = pr.path.find((p) => p.t >= t), run = Math.hypot(at.x - me.x, at.z - me.z);
      const err = clamp(gauss(this.rng), -2.5, 2.5) * TIMING[kind][1] + TIMING[kind][0], T = t + err;
      if (T < react || run > 5.5 * t + 1.2) continue;
      this.swing(swing, start + T * 1000, start + Math.max(180, T * 1000 - 420), 'return');
      return kind;
    }
    if (e.shot === 'smash' || Math.hypot(...g.shuttle.v) > 25) {      // 來不及揮：拍子放低、拍面朝前擋
      this.hold(this.blockPose(), start + 260, 220);
      this.swings.push({ T: start + 370, purpose: 'block', kind: 'block' });
      return 'block';
    }
    const swing = this.pick(this.pool.low, fits);                     // 來不及挑時機：能多快就多快
    this.swing(swing, start + react * 1000, start + 180, 'return');
    return 'late';
  }
  /* 拍子橫著放低、拍面朝網（玩家座標：往前、往左、往上） */
  blockPose() {
    const r = normalize([0.25, this.rng() < 0.5 ? 0.9 : -0.9, -0.1]), f = normalize([1, 0, 0].map((v, k) => v - r[0] * r[k]));
    return turnTo(r, f, this.pool.over[0].calib.rBody);
  }

  /* 每一格：該發球就發 */
  think() {
    const g = this.game, now = this.page.now;
    this.sync = now - g.time * 1000;
    if (this.good === Infinity && this.usable()) this.good = now;
    if (this.up && this.me.calib !== 3 && this.bad) { this.aim(now); return; }
    if (g.phase !== 'serve' || g.server !== this.idx) { this.greenAt = null; return; }
    const busy = this.outs.length || this.after || this.plan?.purpose === 'serve' && now < this.plan.T + 1500;
    if (busy || !g.players[this.idx].serveReady) { this.greenAt = null; return; }
    this.greenAt ??= now + 350 + 500 * this.rng();          // 看到綠色提示，過一下才揮
    if (now < this.greenAt) return;
    this.greenAt = null;
    this.serves = (this.serves ?? 0) + 1;
    this.swing(this.pick(this.pool.serve), now + 420, now, 'serve');
  }
  /* 打完球之後的雜動作 */
  fidget(rate = 0.18) {
    if (!this.noise || this.rng() >= rate || !this.pool.fidget.length) return;
    const T = this.page.now + 450 + 700 * this.rng();
    this.swing(this.pick(this.pool.fidget), T, T - 320, 'fidget');
  }
}

/* ---------------- 一場比賽 ---------------- */
export async function openMatch({ seed = 1, link = 'usb', assist = 0.3, root, points = 11, pool = loadPool(), swap = false, noise = true, clocks = [38, 3 * 3600e3 + 517], yaws = [0.7, -2.1], start = true, scene, leave } = {}) {
  const uids = ['0A0A0A0A', '1B1B1B1B'], rBody = pool.over[0].calib.rBody;
  const saved = { r: rBody, n: faceNormal(rBody), peak: 1900, powerModel: 'transverse' };
  const page = await openPage({ root, scene, params: `mode=2p&assist=${assist}&points=${points}&hints=all`, store: { [`racket-${uids[0]}`]: saved, [`racket-${uids[1]}`]: saved } });
  const seat = swap ? [1, 0] : [0, 1];            // 第 k 位玩家坐哪一邊
  const links = link.split('+');
  const men = [0, 1].map((k) => new Human(page, seat[k], pool, { seed: seed * 100 + k, uid: uids[k], yaw0: yaws[k], clock0: clocks[k], link: links[k] ?? links[0], noise, leave }));
  const bySeat = [men[seat[0]], men[seat[1]]];
  const boards = () => bySeat.map((m, idx) => ({ idx, port: m.net.port === 'COM' ? `COM${5 + idx}` : 'Wi-Fi', uid: m.uid, open: true, usbControl: false,
    wifiLost: m.net.stats.dropped ?? 0, wifiRecovered: m.net.stats.repaired ?? 0, wifiPackets: 0, boardDrops: 0 })).filter((b) => bySeat[b.idx].up);
  const match = { page, men, bySeat, seat, events: [], boards, frameMs: 1000 / 60 };
  const emit = page.game.emit;
  page.game.emit = function (type, data = {}) {
    match.events.push({ type, now: page.now, gt: this.time, hitCount: this.hitCount, ...data });
    emit.call(this, type, data);
    match.onEvent?.(match.events.at(-1));
  };
  if (swap) { page.game.server = 1; page.game.startServe(); }     // 遊戲一定從玩家 1 開始發球：換邊的那場改由另一邊先發，才是鏡射
  page.status(boards());
  match.step = (ms = match.frameMs) => {
    for (const m of men) if (m.back && page.now >= m.back.at) { m.recover(); page.status(boards()); }
    for (const m of men) if (m.up) m.think();
    for (const m of men) m.pump(page.now + ms);
    page.frame(ms);
  };
  if (!start) return match;
  // 開場：把拍子指向螢幕按一下，之後才進入比賽
  const point = pointing(rBody);
  for (const m of men) m.hold(point, page.now, 50);
  for (let k = 0; k < 30; k++) { for (const m of men) m.pump(page.now + 16); page.frame(16); }
  for (const m of men) m.button();
  for (let k = 0; k < 30; k++) { for (const m of men) m.pump(page.now + 16); page.frame(16); }
  for (const m of men) m.hold(m.ready, page.now);
  match.onEvent = (e) => {
    if (e.type === 'hit') {
      const foe = bySeat[1 - e.player];
      foe.sync = page.now - page.game.time * 1000;
      e.answer = foe.up ? foe.see(e) : 'away';
      if (e.shot !== 'block') bySeat[e.player].fidget();
    } else if (e.type === 'serve') { for (const m of men) m.plan = null; if (men[0].noise) bySeat[1 - e.server].fidget(0.25); }
  };
  match.onEvent({ type: 'serve', server: page.game.server });
  return match;
}
/* 校正步驟 2 的姿勢：拍頭指向正前方、藍色按鈕那面朝上 */
export function pointing(rBody) {
  const pitch = Math.asin(rBody[2]);             // 拍軸在板子平面外的角度，轉回水平
  const yaw = Math.atan2(rBody[1], rBody[0]);
  return normalize(qMul([Math.cos(pitch / 2), 0, Math.sin(pitch / 2), 0], qz(-yaw)));
}

/* 打一場，回傳統計用的紀錄。找得到的怪事都放進 odd */
export async function playMatch(opts = {}) {
  const m = await openMatch(opts), { page, events } = m, g = page.game, ms = 1000 / (opts.fps ?? 60), odd = [];
  const strange = (what, more = {}) => odd.push({ what, t: +(page.now / 1000).toFixed(2), seed: opts.seed, ...more });
  if (page.rackets.some((r) => r.calib !== 3)) strange('校正沒完成', { calib: page.rackets.map((r) => r.calib) });
  const faults = opts.faults ? { rng: seeded(opts.seed + 777), next: page.now + 5000, n: 0, unfair: [0, 0] } : null;
  let phase = g.phase, since = page.now, seen = 0, lastHit = null, serves = 0, frames = 0, doubt = null, paused = 0;
  while (g.phase !== 'gameover' && page.now < (opts.maxSec ?? 1500) * 1000) {
    m.step(ms); frames++;
    if (opts.each) opts.each(m);
    if (faults && g.phase === 'rally' && page.now > faults.next && m.men.every((h) => h.usable())) {
      const roll = faults.rng(), reboot = roll > 0.7, sec = reboot ? 0.6 + 0.35 * faults.rng() : 1.2 + 3 * faults.rng() ** 2, first = faults.rng() < 0.5 ? 0 : 1;
      const who = roll > 0.4 && roll < 0.7 ? [0, 1] : [first];          // 四成單支斷線、三成兩支一起斷、三成按到重設鍵
      for (const k of who) m.men[k].fail(sec + (who.length > 1 ? 0.7 * k * faults.rng() : 0), reboot);
      if (m.men[0].net.port === 'COM' && !reboot) page.status(m.boards());     // USB 拔掉，伺服器馬上知道；Wi-Fi 只是沒有資料
      faults.n++; faults.next = page.now + 12000 + 10000 * faults.rng();
    }
    if (g.phase !== phase) { phase = g.phase; since = page.now; }
    paused = page.el('lost').shown ? paused + ms : 0;
    if (paused) since += ms;                       // 暫停的時間不算
    if (paused > 8000 && m.men.every((h) => h.up)) { strange('板子都在，暫停卻沒有結束'); break; }
    const stuck = { serve: 12, rally: 40, point: 2.5 }[g.phase];
    if (stuck && page.now - since > stuck * 1000) { strange(`${g.phase} 卡住`, { server: g.server }); break; }
    if (g.stopped && g.time - g.stopped.t > 0.6) strange('球停在拍面太久', { sec: g.time - g.stopped.t });     // 等真正的揮拍 0.32 秒（HIT.touchSec），再加上那一拍還在等球的時間 秒
    if (g.landedAt !== null && g.time - g.landedAt > 0.35) strange('球落地後沒有結束');
    if (!g.shuttle.p.every(Number.isFinite)) { strange('NaN'); break; }
    if (g.players.every((p) => p.serveReady)) strange('兩人同時可以發球');
    for (; seen < events.length; seen++) {
      const e = events[seen];
      if (doubt && (e.type === 'serve' || e.type === 'gameover')) { if (g.score[0] + g.score[1] >= doubt.sum) faults.unfair[doubt.loser]++; doubt = null; }
      if (faults && e.type === 'point' && e.reason === '得分') {          // 球飛過來的時候球拍不能用，還是算他失分（後來沒有取消）
        const loser = m.bySeat[1 - e.scorer], from = lastHit?.now ?? 0;
        if (loser.bad && loser.bad < e.now - 100 && loser.good > from + 200) doubt = { loser: 1 - e.scorer, sum: g.score[0] + g.score[1] };
      }
      if (e.type === 'serve') { serves = 0; lastHit = null; }
      if (e.type === 'hit') {
        if (e.shot === 'serve') { if (++serves > 1) strange('同一分發了兩次球'); if (e.player !== g.server) strange('不是發球方發的球'); }
        if (lastHit?.player === e.player) strange('同一人連打兩下', { player: e.player });
        lastHit = e;
        // 打到球的人，自己的拍子最近 0.45 秒要真的在動（收拍、移到準備姿勢夠快也會打到球，跟真人一樣）
        const fast = (h) => { let top = 0; for (let t = page.now - 450; t <= page.now; t += 5) top = Math.max(top, h.gyro(t)); return top; };
        const own = fast(m.bySeat[e.player]), foe = fast(m.bySeat[1 - e.player]);
        if (e.shot !== 'block' && own < 350) strange(foe >= 350 ? '揮拍算到別人頭上' : '沒有人揮拍卻打到球', { player: e.player, shot: e.shot, own: Math.round(own), foe: Math.round(foe) });
      }
    }
  }
  return { score: [...g.score], winner: g.winner, events, odd, seconds: page.now / 1000, frames, faults: faults && { n: faults.n, unfair: faults.unfair }, seat: m.seat, net: m.men.map((h) => h.net.stats), rows: opts.rows ? page.rows : undefined };
}

/* ---------------- 統計 ---------------- */
export function summarize(games) {
  const P = [0, 1].map(() => ({ wins: 0, points: 0, serves: 0, balls: 0, hit: 0, in: 0, whiff: 0, by: {}, from: {} })), ends = {}, odd = {}, rallies = [], faults = { n: 0, unfair: [0, 0] };
  for (const { events, winner, odd: strange, faults: f } of games) {
    if (f) { faults.n += f.n; f.unfair.forEach((n, i) => { faults.unfair[i] += n; }); }
    if (winner !== null) P[winner].wins++;
    for (const o of strange) odd[o.what] = (odd[o.what] ?? 0) + 1;
    let hit = null, tried = 0, prev = null;
    for (const e of events) {
      if (e.type === 'whiff' && !e.quiet) { P[e.player].whiff++; tried++; }
      if (e.type === 'hit') {
        prev = hit; hit = e;
        if (e.shot === 'serve') P[e.player].serves++;
        else P[e.player].hit++;
        // 前一拍（對方打的）被接到了：算對方打進來的一顆球
        if (prev) { count(P[e.player], prev, e); P[1 - e.player].in += prev.shot !== 'serve'; }
        tried = 0;
      }
      if (e.type === 'point' && hit) {
        P[e.scorer].points++; rallies.push(e.hitCount);
        const why = e.reason === '得分' ? (hit.answer === 'block' ? '落地：想擋沒擋到' : tried ? '落地：揮空' : hit.answer === 'leave' ? '落地：以為出界沒打' : '落地：沒揮') : e.reason;
        ends[why] = (ends[why] ?? 0) + 1;
        if (e.reason === '得分') { count(P[1 - e.hitter], hit, null); P[e.hitter].in += hit.shot !== 'serve'; }
        hit = null; tried = 0;
      }
    }
  }
  function count(p, ball, back) {
    p.balls++;
    const f = (p.from[ball.shot] ??= [0, 0]); f[1]++; f[0] += !!back;
    const b = (p.by[ball.answer] ??= [0, 0]); b[1]++; b[0] += !!back;
  }
  return { games: games.length, P, ends, odd, faults, points: rallies.length, rally: rallies.reduce((a, b) => a + b, 0) / (rallies.length || 1) };
}
const pct = (a, b) => (b ? `${Math.round(100 * a / b)}%` : '—');
/* 來球照落點分區，看每一區接到幾成（要用 leave: 0，每一球都去打）：中間、離線 0.6 m 以內、出界多遠 */
export function byZone(games) {
  const Z = { 中間: [0, 0], 靠邊線: [0, 0], 靠底線: [0, 0], 網前: [0, 0], '出底線 1 m 內': [0, 0], '出底線 1～3 m': [0, 0], '出邊線 1 m 內': [0, 0] };
  const zone = ([x, z]) => {
    const wide = Math.abs(x) - 2.59, long = z - 6.7;
    if (wide > 0) return wide <= 1 && long <= 0 ? '出邊線 1 m 內' : null;
    if (long > 0) return long <= 1 ? '出底線 1 m 內' : long <= 3 ? '出底線 1～3 m' : null;
    return long > -0.8 ? '靠底線' : wide > -0.6 ? '靠邊線' : z < 3.2 ? '網前' : '中間';
  };
  for (const { events } of games) {
    let ball = null;
    const add = (back) => { const k = ball?.land && ball.answer !== 'net' && zone(ball.land); if (k) { Z[k][1]++; Z[k][0] += back; } };
    for (const e of events) {
      if (e.type === 'hit') { add(1); ball = e; }
      if (e.type === 'point') { add(0); ball = null; }
    }
  }
  return Z;
}
export function report(name, r) {
  const show = (o) => Object.entries(o).sort((a, b) => b[1][1] - a[1][1]).map(([k, [a, b]]) => `${k} ${pct(a, b)}（${a}/${b}）`).join('、');
  console.log(`\n【${name}】${r.games} 場、${r.points} 分，平均每分 ${r.rally.toFixed(2)} 拍，勝場 ${r.P.map((p) => p.wins).join(' : ')}，得分 ${r.P.map((p) => p.points).join(' : ')}`);
  r.P.forEach((p, i) => console.log(`  玩家 ${i + 1}：接到 ${pct(p.balls && Object.values(p.from).reduce((s, f) => s + f[0], 0), p.balls)}（${p.balls} 顆），揮拍命中 ${pct(p.hit, p.hit + p.whiff)}，回球進場 ${pct(p.in, p.hit)}（${p.hit} 拍）\n    用的揮法：${show(p.by)}\n    來球：${show(p.from)}`));
  console.log('  得分原因：' + Object.entries(r.ends).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${pct(n, r.points)}`).join('、'));
  if (r.faults.n) console.log(`  出事 ${r.faults.n} 次，球拍不能用的時候還是被算失分：玩家 1 ${r.faults.unfair[0]} 分、玩家 2 ${r.faults.unfair[1]} 分`);
  console.log('  怪事：' + (Object.keys(r.odd).length ? JSON.stringify(r.odd) : '沒有'));
}

/* ---------------- 換邊鏡射 ---------------- */
/* 同樣兩個人、同樣的揮拍和時機，坐的位置對調：球和人都要轉 180°，其他完全一樣。回傳第一個不一樣的地方 */
export async function mirrorMatch(opts) {
  const flip = (v) => [-v[0], v[1], -v[2]];
  const run = async (swap) => {
    const trace = [], r = await playMatch({ ...opts, swap, each: ({ page, seat }) => {
      const g = page.game, of = (k) => g.players[seat[k]], v = (p) => (swap ? flip(p) : [...p]);
      trace.push([...v(g.shuttle.p), ...v(g.shuttle.v), ...[0, 1].flatMap((k) => [...v([of(k).x, 0, of(k).z]), g.score[seat[k]], g.stanceBias[seat[k]] * (swap ? -1 : 1)]),
        ...[0, 1].map((k) => JSON.stringify(g.strokeCue(seat[k])) + page.el(`cue${seat[k]}`).text + page.el(`popup${seat[k]}`).text)]);
    } });
    return { ...r, trace };
  };
  const a = await run(false), b = await run(true);
  let worst = 0, at = null;
  for (let f = 0; f < Math.max(a.trace.length, b.trace.length) && at === null; f++) {
    const [x, y] = [a.trace[f], b.trace[f]];
    if (!x || !y) { at = { f, why: '長度不同' }; break; }
    x.forEach((v, k) => {
      const d = typeof v === 'string' ? (v === y[k] ? 0 : 1) : Math.abs(v - y[k]);
      if (d > 1e-6 && at === null) at = { f, k, a: v, b: y[k] };
      if (typeof v !== 'string') worst = Math.max(worst, d);
    });
  }
  return { frames: a.trace.length, points: a.events.filter((e) => e.type === 'point').length, hits: a.events.filter((e) => e.type === 'hit').length, worst, at, odd: [...a.odd, ...b.odd] };
}

if (!isMainThread && workerData?.duo) {
  const pool = loadPool(), out = [];
  for (const o of workerData.duo) out.push(o.mirror ? await mirrorMatch({ ...o, pool }) : { ...(await playMatch({ ...o, pool })), tag: o.tag });
  parentPort.postMessage(out);
}
/* 分給幾個執行緒打 */
export async function playAll(list, jobs = 8) {
  const parts = await Promise.all(Array.from({ length: Math.min(jobs, list.length) }, (_, k) => new Promise((ok, fail) => {
    new Worker(new URL(import.meta.url), { workerData: { duo: list.filter((_, i) => i % jobs === k) } }).once('message', ok).once('error', fail);
  })));
  return list.map((_, i) => parts[i % jobs][Math.floor(i / jobs)]);
}

if (isMainThread && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2), opt = (k, d) => args.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d;
  const games = +opt('games', 16), jobs = +opt('jobs', 8), seed = +opt('seed', 1), root = opt('root') && resolve(opt('root')), assist = +opt('assist', 0.3);
  const list = [];
  for (const link of opt('link', 'usb,wifi').split(',')) for (const fps of opt('fps', '60,144').split(',').map(Number))
    for (let k = 0; k < games; k++) list.push({ link, fps, assist, root, seed: seed + k, mirror: args.includes('--mirror'), faults: args.includes('--faults'), leave: args.includes('--zones') ? 0 : undefined, tag: `${link} ${fps} fps` });
  const out = await playAll(list, jobs);
  if (args.includes('--mirror')) {
    out.forEach((r, i) => console.log(`${list[i].tag} 種子 ${list[i].seed}：${r.points} 分 ${r.hits} 拍 ${r.frames} 格，` + (r.at ? `第 ${r.at.f} 格開始不一樣 ${JSON.stringify(r.at)}` : `換邊完全一樣（最大差 ${r.worst.toExponential(1)}）`)));
  } else for (const tag of new Set(list.map((o) => o.tag))) {
    const set = out.filter((r) => r.tag === tag);
    report(tag, summarize(set));
    if (args.includes('--zones')) console.log('  來球落點：' + Object.entries(byZone(set)).map(([k, [a, b]]) => `${k} ${pct(a, b)}（${a}/${b}）`).join('、'));
    if (args.includes('--verbose')) for (const r of set) for (const o of r.odd) console.log('   ', JSON.stringify(o));
  }
}
