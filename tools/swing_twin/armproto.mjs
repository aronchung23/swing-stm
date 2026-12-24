/* armproto.mjs - 手臂推估判定的原型：不改遊戲，只用分身的球路和揮拍姿態算「新規則會不會打到」。
 * 新規則：拍心 = 肩 + 手臂(a) + L·拍子方向，|a| ≤ A。揮拍有效時段（角速度 ≥ 峰值一半）內，
 * 只要有一刻球在手臂搆得到的範圍（|球 − 肩 − L·方向| ≤ A），就打到，接觸點就是那一刻的球。 */
import { loadBlocks } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';

const num = (k, d) => +(process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d);
const L = num('L', 0.57), SY = num('SY', 1.40), SX = num('SX', 0.20), SZ = num('SZ', 0.05);
const W = num('W', 0.053);          // 有效時段半寬（秒）：高斯 σ=45ms 時角速度 ≥ 一半的範圍
const As = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8];

const blocks = loadBlocks();
const rows = [];
for (const b of blocks) {
  const frames = [], swings = [];
  replayBlock(b, {
    onFrame: (g) => frames.push({ t: g.time, p: [...g.shuttle.p], v: [...g.shuttle.v], phase: g.phase, last: g.lastHitter,
      pl: { x: g.players[0].x, z: g.players[0].z } }),
    onSwing: (s, params, g) => swings.push({ s, params, peak: g.time - params.age, pose: poseFn(s) }),
  });
  for (const w of swings) {
    if (!w.params.trace || w.params.twistOnly) continue;
    // 這顆球（發球機發出後）在玩家這邊飛的每一格；用 1/240 s 內插
    let best = { e: Infinity };
    for (let k = 1; k < frames.length; k++) {
      const f0 = frames[k - 1], f1 = frames[k];
      if (f1.phase !== 'rally' || f1.last !== 1 || f0.phase !== 'rally' || f0.last !== 1) continue;
      for (let j = 0; j < 4; j++) {
        const u = j / 4, t = f0.t + u * (f1.t - f0.t), dt = t - w.peak;
        if (Math.abs(dt) > W) continue;
        const p = f0.p.map((v, i) => v + u * (f1.p[i] - v));
        const pl = { x: f0.pl.x + u * (f1.pl.x - f0.pl.x), z: f0.pl.z + u * (f1.pl.z - f0.pl.z) };
        const dir = w.pose(dt).dir;
        const S = [pl.x + SX, SY, pl.z - SZ];
        const rel = p.map((v, i) => v - S[i] - L * dir[i]);
        const e = Math.hypot(...rel);
        if (e < best.e) best = { e, dt, y: p[1], rel };
      }
    }
    rows.push({ kind: b.kind, n: w.s.feed.n, real: w.s.outcome?.k ?? '?', best });
  }
}
console.log(`L=${L} 肩=[${SX}, ${SY}, -${SZ}] 有效時段 ±${W * 1000}ms`);
for (const kind of ['high', 'mid', 'low']) {
  const rs = rows.filter((r) => r.kind === kind);
  const realHit = rs.filter((r) => r.real === 'hit').length;
  const line = As.map((A) => `A${A}:${rs.filter((r) => r.best.e <= A).length}`).join(' ');
  const es = rs.map((r) => r.best.e).filter(Number.isFinite).sort((a, b) => a - b);
  console.log(`${kind}: 揮拍 ${rs.length}，真實打到 ${realHit} | 新規則打到 ${line} | 最近距離中位數 ${es[es.length >> 1]?.toFixed(2)}`);
  const rels = rs.filter((r) => Number.isFinite(r.best.e)).map((r) => r.best.rel);
  const mean = [0, 1, 2].map((i) => rels.reduce((s, r) => s + r[i], 0) / rels.length);
  console.log(`   最近那一刻 球 − (肩+L·方向) 平均 [右 ${mean[0].toFixed(2)}, 上 ${mean[1].toFixed(2)}, 後 ${mean[2].toFixed(2)}]`);
}
