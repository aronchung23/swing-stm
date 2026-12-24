/* ellipse.mjs - 新判定規則的參數掃描（原型，不改遊戲）：
 * 有效時段 = 峰值 ±W 秒；拍心 = 剛性拍心 + [0, μy, 0]；球在拍心的橢球內（左右 aL、上下 aV、前後 aD）就算打到。 */
import { loadBlocks } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';
import { racketCenter } from '../../pc/web/js/racket.js';

const blocks = loadBlocks();
const swings = [];
for (const b of blocks) {
  const frames = [];
  const list = [];
  replayBlock(b, {
    onFrame: (g) => frames.push({ t: g.time, p: [...g.shuttle.p], phase: g.phase, last: g.lastHitter, pl: { x: g.players[0].x, z: g.players[0].z } }),
    onSwing: (s, params, g) => list.push({ s, params, peak: g.time - params.age, pose: poseFn(s) }),
  });
  for (const w of list) if (!w.params.twistOnly) swings.push({ ...w, frames, kind: b.kind });
}

/* 一下揮拍在 ±W 內離橢球中心最近（橢球度量）的點 */
function bestOff(w, { W, muY, aL, aV, aD }) {
  let best = Infinity, d = null;
  for (let k = 1; k < w.frames.length; k++) {
    const f0 = w.frames[k - 1], f1 = w.frames[k];
    if (f1.t < w.peak - W - 0.02 || f0.t > w.peak + W + 0.02) continue;
    if (f1.phase !== 'rally' || f1.last !== 1 || f0.phase !== 'rally' || f0.last !== 1) continue;
    for (let j = 0; j < 4; j++) {
      const u = j / 4, t = f0.t + u * (f1.t - f0.t), dt = t - w.peak;
      if (Math.abs(dt) > W) continue;
      const p = f0.p.map((v, i) => v + u * (f1.p[i] - v));
      const pl = { x: f0.pl.x + u * (f1.pl.x - f0.pl.x), z: f0.pl.z + u * (f1.pl.z - f0.pl.z) };
      const c = racketCenter(0, pl, w.pose(dt).dir);
      const dl = [p[0] - c[0], p[1] - c[1] - muY, p[2] - c[2]];
      const o = Math.hypot(dl[0] / aL, dl[1] / aV, dl[2] / aD);
      if (o < best) { best = o; d = dl; }
    }
  }
  return { off: best, d };
}

const configs = [];
for (const W of [0.06, 0.08, 0.10])
  for (const muY of [0, 0.2, 0.3, 0.4])
    for (const [aL, aV, aD] of [[0.5, 0.35, 0.3], [0.6, 0.4, 0.35], [0.7, 0.5, 0.4], [0.8, 0.6, 0.45], [1.0, 0.7, 0.5]])
      configs.push({ W, muY, aL, aV, aD });
const out = [];
for (const c of configs) {
  const r = { ...c };
  for (const kind of ['high', 'mid', 'low']) {
    const ws = swings.filter((w) => w.kind === kind && w.s.power >= 0.15);
    const offs = ws.map((w) => bestOff(w, c).off);
    r[kind] = offs.filter((o) => o <= 1).length / ws.length;
    r[kind + 'Med'] = offs.sort((a, b) => a - b)[offs.length >> 1];
  }
  out.push(r);
}
console.log('W    μy   aL  aV  aD   | 高球 平球 低球 打到率  | 中位 off');
for (const r of out) console.log(`${r.W.toFixed(2)} ${r.muY.toFixed(1)}  ${r.aL} ${r.aV} ${r.aD} | ${(100 * r.high).toFixed(0).padStart(3)}% ${(100 * r.mid).toFixed(0).padStart(3)}% ${(100 * r.low).toFixed(0).padStart(3)}% | ${r.highMed.toFixed(2)} ${r.midMed.toFixed(2)} ${r.lowMed.toFixed(2)}`);
