/* reach.mjs - 分析：每一下揮拍前後，球離「肩膀 + 拍長·拍子方向」多遠、什麼時候最近。
 * 用來決定手臂推估模型的手臂可動範圍 A 與時間容差。 */
import { loadBlocks, realContact } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';

const L = +(process.argv.find((a) => a.startsWith('--L='))?.slice(4) ?? 0.57);
const SY = +(process.argv.find((a) => a.startsWith('--SY='))?.slice(5) ?? 1.35);
const blocks = loadBlocks();
const rows = [];
for (const b of blocks) {
  const frames = [], swings = [];
  replayBlock(b, {
    onFrame: (g) => frames.push({ t: g.time, p: [...g.shuttle.p], phase: g.phase, last: g.lastHitter, pl: { x: g.players[0].x, z: g.players[0].z } }),
    onSwing: (s, params, g) => swings.push({ s, params, peak: g.time - params.age, pose: poseFn(s) }),
  });
  for (const w of swings) {
    if (!w.params.trace) continue;
    let best0 = { d: Infinity }, bestA = { d: Infinity };
    for (let k = 1; k < frames.length; k++) {
      const f = frames[k];
      const dt = f.t - w.peak;
      if (dt < -0.35 || dt > 0.35) continue;
      if (f.phase !== 'rally' || f.last !== 1) continue;      // 只看球還在飛向玩家的時候
      const dir = w.pose(dt).dir;
      const S = [f.pl.x + 0.34, SY, f.pl.z - 0.18];
      const c0 = S.map((v, i) => v + dir[i] * 1.0);
      const cA = S.map((v, i) => v + dir[i] * L);
      const d0 = Math.hypot(...f.p.map((v, i) => v - c0[i]));
      const dA = Math.hypot(...f.p.map((v, i) => v - cA[i]));
      if (d0 < best0.d) best0 = { d: d0, dt, y: f.p[1] };
      if (dA < bestA.d) bestA = { d: dA, dt, y: f.p[1], rel: f.p.map((v, i) => v - cA[i]) };
    }
    const real = w.s.outcome;
    rows.push({ kind: b.kind, n: w.s.feed.n, real: real?.k ?? '?', cm: real?.contact?.cm ?? null, best0, bestA,
      headY: w.s.headY, power: w.s.power });
  }
}
const fmt = (x) => (Number.isFinite(x) ? x.toFixed(2) : '  - ');
for (const kind of ['high', 'mid', 'low']) {
  console.log(`\n== ${kind}`);
  for (const r of rows.filter((r) => r.kind === kind)) {
    console.log(`#${r.n} ${r.real.padEnd(5)} ${String(r.cm ?? '').padStart(3)}cm  頭${fmt(r.headY)} 力${fmt(r.power)} | 現模型最近 ${fmt(r.best0.d)}m @${fmt(r.best0.dt)}s | 肩+${L}拍最近 ${fmt(r.bestA.d)}m @${fmt(r.bestA.dt)}s 球y${fmt(r.bestA.y)} rel${JSON.stringify(r.bestA.rel?.map((v) => +v.toFixed(2)))}`);
  }
}
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
for (const kind of ['high', 'mid', 'low']) {
  const rs = rows.filter((r) => r.kind === kind && Number.isFinite(r.bestA.d));
  const hits = rs.filter((r) => r.real === 'hit');
  console.log(`${kind}: 揮拍${rs.length}（真實打到 ${hits.length}） 肩+拍 最近距離 中位數 ${fmt(q(rs.map((r) => r.bestA.d), 0.5))} 80% ${fmt(q(rs.map((r) => r.bestA.d), 0.8))}；時間差 中位數 ${fmt(q(rs.map((r) => r.bestA.dt), 0.5))}`);
}
