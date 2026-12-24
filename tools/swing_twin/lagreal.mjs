/* 真實擊球紀錄的 lag（用真的 Q 姿態算的「接觸 − 峰值」拍桿仰角差）跟分身合成姿態算的比 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRows, extractSwings, calibrate } from './data.mjs';
import { poseFn } from './twin.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const rows = loadRows(join(here, '../../pc/logs/swings.jsonl'));
const swings = extractSwings(rows);
calibrate(swings);
const D = 180 / Math.PI;
const out = [];
for (const r of rows) {
  if (r.k !== 'hit' || r.p !== 0 || r.lag == null || r.back == null) continue;
  const sw = swings.filter((s) => s.t <= r.t + 0.05 && s.t >= r.t - 0.6).at(-1);
  if (!sw || !sw.calib) continue;
  const dt = (sw.age ?? 36) / 1000 - r.back;      // 接觸 − 峰值（秒），age 是毫秒
  const pf = poseFn(sw);
  const el = (p) => Math.asin(Math.max(-1, Math.min(1, p.dir[1]))) * D;
  const synth = el(pf(dt)) - el(pf(0));
  out.push({ drill: sw.drill ?? '-', dt: Math.round(dt * 1000), real: +r.lag.toFixed(0), synth: Math.round(synth) });
}
const pick = out.filter((o) => Math.abs(o.dt) > 5);
console.log(pick.slice(-40).map((o) => `${o.drill}:${o.dt}ms 真${o.real}/合${o.synth}`).join('  '));
const err = pick.map((o) => Math.abs(o.real - Math.max(-75, Math.min(75, o.synth)))).sort((a, b) => a - b);
console.log(`n ${pick.length}  |真−合| 中位 ${err[err.length >> 1]}°  80% ${err[Math.floor(err.length * .8)]}°`);
const sgn = pick.filter((o) => Math.abs(o.real) > 5 && Math.abs(o.synth) > 5);
console.log(`同號 ${sgn.filter((o) => Math.sign(o.real) === Math.sign(o.synth)).length} / ${sgn.length}`);
