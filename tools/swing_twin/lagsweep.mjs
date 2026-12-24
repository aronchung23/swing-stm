/* lagsweep.mjs - 出球方向要不要換算到接觸時刻（HIT.lagShare 0～1），headVel 與舊的拍桿仰角差兩種算法各跑一次，看各種球進幾顆。
 * 12/23 結果：lagShare 0（直接用峰值方向）最接近真實。 */
import { loadBlocks } from './run.mjs';
import { replayBlock } from './twin.mjs';
import { HIT } from '../../pc/web/js/sim.js';
const blocks = loadBlocks();
for (const hv of [true, false]) for (const k of [0, 0.25, 0.5, 0.75, 1]) {
  HIT.lagShare = k;
  const tally = {};
  for (const b of blocks) {
    const sim = replayBlock(b, { onSwing: (s, p) => { if (!hv) delete p.headVel; } });
    const t = (tally[b.kind] ??= { in: 0, net: 0, out: 0, hit: 0, realIn: 0 });
    for (const f of sim) { if (f.hit) t.hit++; if (f.result in t) t[f.result]++; if (b.real.get(f.n) === 'in') t.realIn++; }
  }
  console.log(`${hv ? 'headVel' : 'shaft  '} k=${k.toFixed(2)}  ` + Object.entries(tally).map(([k2, t]) => `${k2}: 打到${t.hit} 進${t.in}/網${t.net}/出${t.out} (真實進${t.realIn})`).join('  '));
}
