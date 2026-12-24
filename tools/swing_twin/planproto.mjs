/* planproto.mjs - 原型：跑位改成「依玩家揮拍峰值的拍心位置（每種高度分開學）」站位，
 * 不再看等球時的姿態。比較兩種跑位下，有效揮拍時段內球離剛性拍心的最近距離（分左右、上下、前後）。 */
import { loadBlocks } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';
import { racketCenter } from '../../pc/web/js/racket.js';
import { compare } from './run.mjs';

const cls = (y) => (y >= 1.85 ? 'high' : y >= 1.15 ? 'mid' : 'low');
const DEFAULTS = { high: [0.34, 2.15, -0.78], mid: [0.84, 1.35, -1.05], low: [0.54, 0.65, -0.87] };

export function learnedPlanner(g, { rate = 0.3, init = DEFAULTS, learn = true } = {}) {
  const m = Object.fromEntries(Object.entries(init).map(([k, v]) => [k, [...v]]));
  g.learned = m;
  const PL_SPEED = 4.3;
  g.stanceOffset = function (i, pose) {
    const pl = this.players[i];
    const k = cls(pl.intercept?.pos?.[1] ?? 1.5);
    return m[k];
  };
  g.learnStance = function (i, sw) {
    const pl = this.players[i];
    if (!learn || this.ai[i] || this.phase !== 'rally' || this.lastHitter === i || !pl.intercept ||
        !sw.pose || !sw.dir || !(sw.power >= 0.3)) return;
    const c = racketCenter(i, { x: 0, z: 0 }, sw.pose.dir, sw);
    const k = cls(pl.intercept.pos[1]);
    for (let j = 0; j < 3; j++) m[k][j] += rate * (c[j] - m[k][j]);
  };
  const orig = g.planIntercept.bind(g);
  g.planIntercept = function (i, pr, elapsed = 0) {
    if (this.ai[i]) return orig(i, pr, elapsed);
    const pl = this.players[i], s = i === 0 ? 1 : -1;
    const react = Math.max(0, 0.1 - elapsed);
    let best = null, off = null;
    const drill = this.feeder >= 0 && i !== this.feeder ? { high: { maxY: 2.45 }, mid: { maxY: 1.7, minT: 0.62 }, low: { maxY: 0.95 } }[this.feed] : null;
    const maxY = drill?.maxY ?? 2.45, minT = drill?.minT ?? 0;
    for (const pt of pr.path) {
      if (pt.t <= elapsed || pt.t < minT || pt.z * s < 0.3) continue;
      if (pt.y > maxY || pt.y < 0.5) continue;
      if (pt.vy > 0 && pt.y < 1.8) continue;
      const o = m[cls(pt.y)];
      const dist = Math.hypot(pt.x - o[0] - pl.x, pt.z - o[2] - pl.z);
      if (dist <= PL_SPEED * (pt.t - elapsed - react) + 0.35) { best = pt; off = o; break; }
    }
    if (!best) return orig(i, pr, elapsed);
    pl.next = this.interceptStance(i, best.x, best.z, off);
    pl.intercept = { time: this.time + best.t - elapsed, pos: [best.x, best.y, best.z] };
    pl.reactT = react;
    pl.contactY = best.y;
    pl.aiWhiff = false;
  };
}

/* 在有效揮拍時段（分身的角速度 ≥ gTh）內找球離剛性拍心最近的時刻，回傳玩家座標的 [左右, 上下, 前後] 差 */
export function residuals(blocks, { setup = null, gTh = 250 } = {}) {
  const rows = [];
  const res = [];
  for (const b of blocks) {
    const frames = [], swings = [];
    const sim = replayBlock(b, {
      setup,
      onFrame: (g) => frames.push({ t: g.time, p: [...g.shuttle.p], phase: g.phase, last: g.lastHitter, pl: { x: g.players[0].x, z: g.players[0].z } }),
      onSwing: (s, params, g) => swings.push({ s, params, peak: g.time - params.age, pose: poseFn(s) }),
    });
    res.push({ b, sim });
    for (const w of swings) {
      if (w.params.twistOnly) continue;
      const sig = 0.045, half = sig * Math.sqrt(2 * Math.log(Math.max(1.01, w.s.peak / gTh)));
      let best = { e: Infinity };
      for (let k = 1; k < frames.length; k++) {
        const f0 = frames[k - 1], f1 = frames[k];
        if (f1.phase !== 'rally' || f1.last !== 1 || f0.phase !== 'rally' || f0.last !== 1) continue;
        for (let j = 0; j < 4; j++) {
          const u = j / 4, t = f0.t + u * (f1.t - f0.t), dt = t - w.peak;
          if (Math.abs(dt) > half) continue;
          const p = f0.p.map((v, i) => v + u * (f1.p[i] - v));
          const pl = { x: f0.pl.x + u * (f1.pl.x - f0.pl.x), z: f0.pl.z + u * (f1.pl.z - f0.pl.z) };
          const c = racketCenter(0, pl, w.pose(dt).dir);
          const d = [p[0] - c[0], p[1] - c[1], c[2] - p[2]];      // [右, 上, 前]
          const e = Math.hypot(...d);
          if (e < best.e) best = { e, d, dt };
        }
      }
      rows.push({ kind: b.kind, real: w.s.outcome?.k, best });
    }
  }
  return { rows, res };
}

function report(name, { rows, res }) {
  console.log(`\n== ${name}`);
  for (const kind of ['high', 'mid', 'low']) {
    const rs = rows.filter((r) => r.kind === kind && Number.isFinite(r.best.e));
    const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
    const abs = (i) => rs.map((r) => Math.abs(r.best.d[i]));
    const mean = (i) => rs.reduce((s, r) => s + r.best.d[i], 0) / rs.length;
    const inside = (A) => rs.filter((r) => (r.best.d[0] / A[0]) ** 2 + (r.best.d[1] / A[1]) ** 2 + (r.best.d[2] / A[2]) ** 2 <= 1).length;
    console.log(`${kind}: ${rs.length} 下（另有 ${rows.filter((r) => r.kind === kind).length - rs.length} 下時段內沒球）| 距離 中位數 ${q(rs.map((r) => r.best.e), 0.5).toFixed(2)} 80% ${q(rs.map((r) => r.best.e), 0.8).toFixed(2)}`);
    console.log(`   平均偏差 [右 ${mean(0).toFixed(2)}, 上 ${mean(1).toFixed(2)}, 前 ${mean(2).toFixed(2)}]  |偏差| 中位數 [${[0, 1, 2].map((i) => q(abs(i), 0.5).toFixed(2)).join(', ')}] 80% [${[0, 1, 2].map((i) => q(abs(i), 0.8).toFixed(2)).join(', ')}]`);
    console.log(`   橢球內：(0.6,0.4,0.3) ${inside([0.6, 0.4, 0.3])}  (0.8,0.5,0.35) ${inside([0.8, 0.5, 0.35])}  (1.0,0.6,0.45) ${inside([1.0, 0.6, 0.45])}`);
  }
  const m = compare(res);
  console.log(`現行判定下：打到 ${m.simHit}/${m.feeds}（真實 ${m.realHit}），進場 ${m.simIn}；離拍心中位數 ${[...m.simCm].sort((a, b) => a - b)[m.simCm.length >> 1]} cm`);
}

if (import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const blocks = loadBlocks();
  report('現在的跑位（等球姿態 + 左右偏差學習）', residuals(blocks));
  report('依峰值拍心學習站位（從預設值開始線上學）', residuals(blocks, { setup: (g) => learnedPlanner(g) }));
}
