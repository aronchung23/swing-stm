/* timing.mjs - 玩家對什麼計時？比較揮拍峰值相對：(a) 預定擊球時刻、(b) 球飛過角色身體那個平面、(c) 球最接近剛性拍心 的時間差 */
import { loadBlocks } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';
import { racketCenter } from '../../pc/web/js/racket.js';
const blocks = loadBlocks();
const rows = [];
for (const b of blocks) {
  const frames = [], swings = [];
  replayBlock(b, {
    onFrame: (g) => frames.push({ t: g.time, p: [...g.shuttle.p], phase: g.phase, last: g.lastHitter, pl: { x: g.players[0].x, z: g.players[0].z }, icpt: g.players[0].intercept?.time }),
    onSwing: (s, params, g) => swings.push({ s, params, peak: g.time - params.age, icpt: g.players[0].intercept?.time, pose: poseFn(s) }),
  });
  for (const w of swings) {
    if (w.params.twistOnly) continue;
    // 這顆球飛過角色身體平面（z = 角色 z）的時刻
    let cross = null, closest = { e: Infinity };
    for (let k = 1; k < frames.length; k++) {
      const f0 = frames[k - 1], f1 = frames[k];
      if (f1.phase !== 'rally' || f1.last !== 1 || f0.phase !== 'rally' || f0.last !== 1) continue;
      if (Math.abs(f1.t - w.peak) > 1.0) continue;
      if (cross === null && f0.p[2] < f0.pl.z && f1.p[2] >= f1.pl.z) {
        const a = (f0.pl.z - f0.p[2]) / ((f1.p[2] - f0.p[2]) - (f1.pl.z - f0.pl.z));
        cross = f0.t + a * (f1.t - f0.t);
      }
      const dt = f1.t - w.peak;
      if (Math.abs(dt) < 0.3) {
        const c = racketCenter(0, f1.pl, w.pose(dt).dir), e = Math.hypot(...f1.p.map((v, i) => v - c[i]));
        if (e < closest.e) closest = { e, t: f1.t };
      }
    }
    rows.push({ kind: b.kind, real: w.s.outcome?.k, toIcpt: w.icpt ? w.peak - w.icpt : null, toCross: cross ? w.peak - cross : null, toClosest: w.peak - closest.t, power: w.s.power });
  }
}
const stat = (a) => { const s = a.filter((x) => x !== null && Number.isFinite(x)).sort((x, y) => x - y); const m = s.reduce((p, x) => p + x, 0) / s.length; const sd = Math.sqrt(s.reduce((p, x) => p + (x - m) ** 2, 0) / s.length); return `中位數 ${(s[s.length >> 1] * 1000).toFixed(0)} ms, 平均 ${(m * 1000).toFixed(0)}, sd ${(sd * 1000).toFixed(0)} (n=${s.length})`; };
for (const kind of ['high', 'mid', 'low']) {
  const rs = rows.filter((r) => r.kind === kind && r.power >= 0.3);
  console.log(`${kind}: 峰值 − 預定擊球時刻 ${stat(rs.map((r) => r.toIcpt))}`);
  console.log(`      峰值 − 球過身體平面 ${stat(rs.map((r) => r.toCross))}`);
  console.log(`      峰值 − 球最接近拍心 ${stat(rs.map((r) => r.toClosest))}`);
}
