/* offsweep.mjs - 先停在拍面的距離門檻（HIT.holdOff）掃一遍：停住幾顆、沒停住（判定時瞬移）幾顆、停了卻沒打到幾顆。 */
import { loadBlocks } from './run.mjs';
import { visualCheck } from './visual.mjs';
import { HIT } from '../../pc/web/js/sim.js';
const blocks = loadBlocks();
for (const o of [1, 0.9, 0.8, 0.7]) {
  HIT.holdOff = [o, o];
  const row = [];
  for (const a of [0, 0.3, 0.6]) {
    const { hits, holds } = visualCheck(blocks.map((b) => ({ ...b, assist: a })));
    const held = hits.filter((h) => h.held).length;
    row.push(`輔助${a}: 停${held}/${hits.length} 沒停(瞬移)${hits.length - held} 停了沒打到${holds.released}`);
  }
  console.log(`holdOff ${o} | ${row.join(' | ')}`);
}
