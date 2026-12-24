/* twin.mjs - 數位分身：把真人揮拍在真的遊戲程式裡重播。
 *
 * 紀錄裡每一下揮拍都有板子在角速度峰值送出的原始資料（角速度、姿態、峰值、偵測延遲），
 * 也記了它是發球機第幾顆球、發球後多久揮到峰值。分身照這些資料：
 *   1. 用同樣的球種重建發球機那一組（Game，同樣的輔助等級）；
 *   2. 球發出後，在同樣的時刻把這一下揮拍做成板子封包（Q 姿態 52 Hz、G 辨識、H 揮拍），
 *      交給 RacketInput 處理，再照瀏覽器的順序呼叫 game.swing；
 *   3. 記下遊戲的判定（打到 / 揮空、離拍心多遠、球落在哪），跟當時真的結果比。
 * 峰值前後的姿態是推估的：角速度大小近似高斯（寬 sigma），繞同一個軸轉。 */
import { Game, FEEDS, predict } from '../../pc/web/js/sim.js';
import { RacketInput, CALIB } from '../../pc/web/js/input.js';

const DEG = Math.PI / 180;
const normalize = (a) => { const n = Math.hypot(...a) || 1; return a.map((x) => x / n); };
const qConj = (q) => [q[0], -q[1], -q[2], -q[3]];
const qMul = (a, b) => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
];
function erf(x) {                               // Abramowitz & Stegun 7.1.26，誤差 < 1.5e-7
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x));
}
export function seeded(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* 一下揮拍前後的姿態：t 秒（相對峰值）時，從峰值姿態繞角速度軸轉過 ωp·σ·√(π/2)·erf(t/(σ√2)) */
export function swingProfile(sw, sigma = 0.045) {
  const w = sw.w.map((x) => x * DEG), wn = Math.hypot(...w) || 1, axis = w.map((x) => x / wn);
  const angle = (t) => wn * sigma * Math.sqrt(Math.PI / 2) * erf(t / (sigma * Math.SQRT2));
  const q = (t) => {
    const h = angle(t) / 2, s = Math.sin(h);
    return normalize(qMul([Math.cos(h), axis[0] * s, axis[1] * s, axis[2] * s], sw.q));
  };
  const bump = (t) => Math.exp(-t * t / (2 * sigma * sigma));
  const gyro = (t) => sw.peak * bump(t);
  // qGyro：Q 封包裡的角速度（板子濾波，比姿態晚 17 ms）
  const synth = { q, gyro, qGyro: (t) => gyro(t - 0.017), mg: (t) => 1000 + ((sw.acc ?? 1) * 1000 - 1000) * bump(t) };
  return sw.trail?.length >= 3 ? trailProfile(sw.trail, synth) : synth;
}

/* 有真實姿態軌跡（紀錄的 trail）就用量到的：軌跡內內插，之前撐著第一筆；
 * 軌跡只到收到 H 為止，之後的收拍接著合成揮拍的轉動（相對最後一筆）。 */
function trailProfile(trail, synth) {
  const T = trail.map(([ms, w, x, y, z, g]) => ({ t: ms / 1000, q: normalize([w, x, y, z].map((v) => v / 1e4)), g }));
  const last = T.at(-1);
  const bracket = (t) => {
    const k = T.findIndex((s) => s.t >= t);
    return k <= 0 ? null : [T[k - 1], T[k], (t - T[k - 1].t) / (T[k].t - T[k - 1].t)];
  };
  const q = (t) => {
    if (t <= T[0].t) return T[0].q;
    if (t > last.t) return normalize(qMul(qMul(synth.q(t), qConj(synth.q(last.t))), last.q));
    const [a, b, f] = bracket(t), sign = a.q.reduce((s, v, k) => s + v * b.q[k], 0) < 0 ? -1 : 1;
    return normalize(a.q.map((v, k) => (1 - f) * v + f * sign * b.q[k]));
  };
  const qGyro = (t) => {
    if (t <= T[0].t) return T[0].g;
    if (t > last.t) return synth.qGyro(t);
    const [a, b, f] = bracket(t);
    return a.g + f * (b.g - a.g);
  };
  return { q, qGyro, gyro: (t) => qGyro(t + 0.017), mg: synth.mg, real: true };
}

/* 拍面法線：約定藍色按鈕那面（板子 +Z）是拍面，取跟拍桿垂直的部分 */
export function faceNormal(rBody) {
  const z = [0, 0, 1], d = rBody[2];
  return normalize([z[0] - d * rBody[0], z[1] - d * rBody[1], z[2] - d * rBody[2]]);
}

export function makeRacket(sw) {
  const r = new RacketInput(0);
  r.uid = 'twin'; r.connected = true; r.port = 'Wi-Fi';
  r.info = { fw: 22, calibrated: 1, hz: 52, dropped: 0, resting: false, trained: 15 };
  r.rBody = sw.calib.rBody; r.nBody = faceNormal(sw.calib.rBody); r.yaw0 = sw.calib.yaw0;
  r.peakFull = sw.full ?? 1000;
  r.calib = CALIB.DONE;
  return r;
}

const qText = (q) => q.map((v) => Math.round(v * 1e4)).join(',');

/* 把一下揮拍的封包送給 RacketInput。H：板子送出的時間戳。
 * lost：假裝 G、H 和它們的備份都在 Wi-Fi 掉了，只收到 L（搭下一筆姿態的備份來，見 lostArrival） */
export function sendSwing(r, s, H, now, radioMs, lost) {
  if (lost) { r.handleLine(`L,${H},0,0,0,0,0,0,0,0,0,lagms=${Math.round(now - H)}`, now); return; }
  r.handleLine(`G,${H},${s.stroke ?? 0},0,0,${(s.gd ?? [-1, -1, -1, -1]).join(',')},0,${s.age ?? 30}`, now);
  r.handleLine(`H,${H},${s.peak},${s.w.join(',')},${s.rawQ.join(',')},${Math.round((s.acc ?? 1) * 1000)},lagms=${radioMs},pcus=120`, now);
}
export const lostArrival = (H, radioMs) => Math.ceil(H * 0.052) / 0.052 + radioMs - 0.01;

/* 分析用：這一下揮拍在峰值前後 dt 秒的拍子姿態（場景座標 {dir, normal}），跟分身送出的 Q 封包一致 */
export function poseFn(sw, sigma = 0.045) {
  const r = makeRacket(sw), pr = swingProfile(sw, sigma);
  return (dt) => r.racketAxes(pr.q(Math.max(-0.6, Math.min(0.3, dt))));
}

/* 紀錄裡每顆發球的球速（km/h）反推它落在多深：發球機站在 x 0、z −2.6，從 [0.35, y, −2.15] 往 x 0 的落點送。
 * 回傳的深度放進 FEEDS.depth，遊戲的 solveSpeed 就會解出同一個球速，球的軌跡跟當時一樣（左右偏移用 0）。 */
export function feedDepth(feed, kmh) {
  const p0 = [0.35, feed.y, -2.15], v = kmh / 3.6, el = feed.el * DEG;
  let D = (feed.depth[0] + feed.depth[1]) / 2;
  for (let k = 0; k < 6; k++) {
    const dx = -0.35, dz = D - p0[2], h = Math.hypot(dx, dz);
    const vel = [dx / h * Math.cos(el) * v, Math.sin(el) * v, dz / h * Math.cos(el) * v];
    D = p0[2] + freeRange(p0, vel) * dz / h;
  }
  return D;
}

/* 跟 sim.js 的 freeRange 一樣：不管球網，飛到落地的水平距離（同一套阻力與步長） */
function freeRange(p0, v0) {
  const p = [...p0], v = [...v0], dt = 1 / 240;
  for (let t = 0; t < 6 && p[1] > 0; t += dt) {
    const y0 = p[1], x0 = p[0], z0 = p[2], k = 0.215 * Math.hypot(...v);
    v[0] -= k * v[0] * dt; v[1] -= (9.81 + k * v[1]) * dt; v[2] -= k * v[2] * dt;
    p[0] += v[0] * dt; p[1] += v[1] * dt; p[2] += v[2] * dt;
    if (p[1] <= 0 && y0 > 0) { const a = y0 / (y0 - p[1]); p[0] = x0 + a * (p[0] - x0); p[2] = z0 + a * (p[2] - z0); p[1] = 0; }
  }
  return Math.hypot(p[0] - p0[0], p[2] - p0[2]);
}

/* 重播一組發球機：block = { kind, feed（發球機參數，可覆寫）, assist, swings（依時間排序，每一下有 feed.n、feed.sincePeak） }
 * 回傳每一顆球的分身結果。opts.dirFromLog：左右方向用紀錄裡處理過的方向（「正前方」的估計要累積很多拍，分身重算不出來）。 */
export function replayBlock(block, opts = {}) {
  const { sigma = 0.045, seed = 7, dirFromLog = true, radioMs = 4, lost = false, onSwing = null, setup = null } = opts;
  const saved = { ...FEEDS[block.kind] };
  if (block.feed) Object.assign(FEEDS[block.kind], block.feed);
  try {
    const realFeed = (n) => {                   // 照紀錄的球速設定第 n 顆
      const kmh = block.feedKmh?.get(n);
      if (opts.realFeeds === false || !kmh) return;
      const D = feedDepth(FEEDS[block.kind], kmh);
      FEEDS[block.kind].depth = [D, D];
      FEEDS[block.kind].x = 0;
    };
    realFeed(1);
    const g = new Game({ rng: seeded(seed) });
    g.ai = [false, true]; g.aiSkill = 0.6; g.feed = block.kind; g.reset(); g.drainEvents();
    g.humanAssist = block.assist ?? 0.6;
    setup?.(g);
    const swings = block.swings.filter((s) => s.feed);
    const r = makeRacket(swings[0] ?? block.swings[0]);
    const profiles = new Map(swings.map((s) => [s, swingProfile(s, sigma)]));
    const scheduled = [];                       // {s, T}：峰值的板子時間（ms）
    let current = null;
    const feeds = new Map();                    // n -> { t, events: [] }
    let lastFeed = null;
    r.onSwing = (p) => {
      if (!current) return;
      const s = current;
      const params = { ...p, assist: block.assist ?? s.assist ?? 0.6 };
      if (dirFromLog && s.dir) params.dir = s.dir;
      onSwing?.(s, params, g);
      feeds.get(s.feed.n)?.swings.push({ s, params });
      g.swing(0, params);
    };
    const poseAt = (ms) => {
      // 正在揮（峰值前 0.6 秒到後 0.3 秒）就用那一下的姿態；否則拿著下一下的準備姿態
      for (const x of scheduled) {
        const dt = (ms - x.T) / 1000;
        if (dt >= -0.6 && dt <= 0.3) return { s: x.s, dt };
      }
      const next = scheduled.find((x) => x.T > ms) ?? scheduled.at(-1);
      const s = next?.s ?? swings[0];
      return { s, dt: next && next.T < ms ? 0.3 : -0.6 };
    };
    let nextQ = 0, frames = 0;
    const pending = [];                         // 待送出的 G/H：{ms 到達時刻, T 峰值, s}
    const dt = 1 / 60;
    const sendQ = (stamp) => {
      const { s, dt: tt } = poseAt(stamp);
      if (!s) return;
      const pr = profiles.get(s);
      r.handleLine(`Q,${Math.round(stamp)},${qText(pr.q(tt))},${Math.round(pr.qGyro(tt))},${Math.round(pr.mg(tt))}`, stamp + radioMs);
    };
    const sendHit = (x) => {
      const s = x.s, H = Math.round(x.T + (s.age ?? 30));
      if (s.full) r.peakFull = s.full;
      current = s;                              // lost 的時候要等下一筆姿態才會揮，所以不清掉
      sendSwing(r, s, H, x.ms, radioMs, lost);
    };
    while (frames++ < 60 * 400 && g.phase !== 'gameover') {
      // 瀏覽器的順序：兩個畫格之間收到的封包，處理時 game.time 還是上一格的時間；下一格才算姿態、往前走
      const msNext = (g.time + dt) * 1000;
      for (;;) {
        const qAt = nextQ + radioMs;
        const h = pending.reduce((b, x) => (!b || x.ms < b.ms ? x : b), null);
        const hAt = h ? h.ms : Infinity;
        if (Math.min(qAt, hAt) > msNext) break;
        if (qAt <= hAt) { sendQ(nextQ); nextQ += 1000 / 52; }
        else { pending.splice(pending.indexOf(h), 1); sendHit(h); }
      }
      g.prepareServe(0, true, r.gyro < 90);
      g.racketPoses = [{ ...r.liveAxes(msNext), gyro: r.liveGyro(msNext), plainDir: r.racketAxes().dir }, null];
      g.step(dt);
      opts.onFrame?.(g);
      for (const e of g.drainEvents()) {
        if (e.type === 'hit' && e.feed) {
          lastFeed = { n: e.feed.n, t: e.t, events: [], swings: [] };
          feeds.set(e.feed.n, lastFeed);
          realFeed(e.feed.n + 1);
          for (const s of swings.filter((x) => x.feed.n === e.feed.n)) {
            const T = (e.t + s.feed.sincePeak) * 1000;
            scheduled.push({ s, T });
            const H = T + (s.age ?? 30);
            pending.push({ s, T, ms: lost ? lostArrival(Math.round(H), radioMs) : H + radioMs });
          }
          scheduled.sort((a, b) => a.T - b.T);
        } else if (lastFeed && (e.type === 'hit' || e.type === 'whiff' || e.type === 'point' || e.type === 'hold')) {
          lastFeed.events.push(e);
        }
      }
    }
    return [...feeds.values()].map((f) => summarize(f));
  } finally {
    Object.assign(FEEDS[block.kind], saved);
    for (const k of Object.keys(FEEDS[block.kind])) if (!(k in saved)) delete FEEDS[block.kind][k];
  }
}

/* 一顆球的結果：進場 in、沒過網 net、出界 out、沒打到 missed；加上擊球資訊 */
function summarize(f) {
  const hit = f.events.find((e) => e.type === 'hit' && e.player === 0);
  const point = f.events.find((e) => e.type === 'point');
  const whiffs = f.events.filter((e) => e.type === 'whiff' && e.player === 0);
  let result = null;
  if (point) result = point.hitter === 0 ? (point.reason === '得分' ? 'in' : point.reason === '出界' ? 'out' : 'net') : 'missed';
  return { n: f.n, result, hit: hit ? { t: hit.t, shot: hit.shot, cm: hit.contact?.cm ?? null, zone: hit.contact?.zone ?? null,
    d: hit.contact?.d ?? null, shown: hit.shown, held: !!hit.held, back: hit.backdated, y: hit.pos[1], el: hit.launch?.final?.el ?? null } : null,
    whiffs: whiffs.map((w) => ({ why: w.why, quiet: w.quiet })), swings: f.swings.length, holds: f.events.filter((e) => e.type === 'hold').length };
}

/* 從紀錄取出發球機的每一組（含真實結果） */
export function drillBlocks(rows, swings, { since = 0 } = {}) {
  const blocks = [];
  let cur = null;
  for (const r of rows) {
    if (r.t < since) continue;
    if (r.k === 'drillStart') { cur = { kind: r.drill, assist: r.assist, t0: r.t, swings: [], real: new Map(), feedTimes: new Map(), feedKmh: new Map() }; blocks.push(cur); }
    if (!cur) continue;
    if (r.k === 'feed') { cur.feedTimes.set(r.n, r.t); cur.feedKmh.set(r.n, r.kmh); }
    if (r.k === 'point' && r.drill === cur.kind) {
      const n = [...cur.feedTimes.keys()].at(-1);
      if (n != null && !cur.real.has(n)) cur.real.set(n, r.scorer === 0 ? (r.reason === '得分' ? 'in' : 'feederOut')
        : r.reason === '得分' ? 'missed' : r.reason === '出界' ? 'out' : 'net');
    }
    if (r.k === 'drillEnd') { cur.t1 = r.t; cur = null; }
  }
  for (const b of blocks) {
    b.swings = swings.filter((s) => s.t >= b.t0 && s.t <= (b.t1 ?? Infinity) && s.drill === b.kind && s.feed && s.calib);
    // 這一下屬於第幾顆：紀錄的 feed 欄位是「最近一次發球」
    for (const s of b.swings) {
      const n = [...b.feedTimes.entries()].filter(([, t]) => t <= s.t).at(-1)?.[0];
      s.feed = { ...s.feed, n };
    }
  }
  return blocks;
}
