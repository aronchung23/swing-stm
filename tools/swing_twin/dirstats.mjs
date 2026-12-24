/* dirstats.mjs - 每一下揮拍在「球最近那一刻」的拍子方向（仰角、方位）與球高，看能不能用球高預測接觸姿態 */
import { loadBlocks } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';
const blocks = loadBlocks();
const out = [];
for (const b of blocks) {
  const swings = [];
  replayBlock(b, { onSwing: (s, params, g) => swings.push({ s, params, peak: g.time - params.age, icpt: g.players[0].intercept && { ...g.players[0].intercept } }) });
  for (const w of swings) {
    if (!w.params.trace || w.params.twistOnly) continue;
    const pf = poseFn(w.s); const at = (dt) => pf(dt).dir;
    const d0 = at(0), dm = at(-0.05), dp = at(0.05);
    const el = (d) => Math.asin(d[1]) * 180 / Math.PI, az = (d) => Math.atan2(d[0], -d[2]) * 180 / Math.PI;
    out.push({ kind: b.kind, y: w.icpt?.pos?.[1], el0: el(d0), az0: az(d0), elm: el(dm), elp: el(dp), real: w.s.outcome?.k });
  }
}
for (const kind of ['high', 'mid', 'low']) {
  const rs = out.filter((r) => r.kind === kind);
  const med = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s[s.length >> 1]; };
  const sd = (a) => { const m = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
  console.log(`${kind}: n=${rs.length} 預定擊球高 ${med(rs.map((r) => r.y))?.toFixed(2)} | 峰值仰角 中位數 ${med(rs.map((r) => r.el0)).toFixed(0)}° (sd ${sd(rs.map((r) => r.el0)).toFixed(0)}) 方位 ${med(rs.map((r) => r.az0)).toFixed(0)}° (sd ${sd(rs.map((r) => r.az0)).toFixed(0)}) | 峰值前50ms 仰角 ${med(rs.map((r) => r.elm)).toFixed(0)}° 後50ms ${med(rs.map((r) => r.elp)).toFixed(0)}°`);
  console.log('   ', rs.map((r) => `${r.el0.toFixed(0)}/${r.az0.toFixed(0)}`).join(' '));
}
