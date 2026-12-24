/* 同一批真實揮拍，換不同輔助等級重播：打到幾顆、進場幾顆、停在拍面、畫面瞬移 */
import { loadBlocks } from './run.mjs';
import { visualCheck } from './visual.mjs';
import { replayBlock } from './twin.mjs';
const q = (a, p) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const blocks = loadBlocks();
for (const a of [0, 0.3, 0.6, 1]) {
  const bs = blocks.map((b) => ({ ...b, assist: a }));
  const tally = {};
  for (const b of bs) for (const f of replayBlock(b)) {
    const t = (tally[b.kind] ??= { feeds: 0, hit: 0, in: 0 });
    if (b.real.get(f.n) === 'missed' && !f.swings) continue;    // 沒揮的球不算
    t.feeds++; if (f.hit) t.hit++; if (f.result === 'in') t.in++;
  }
  const { hits, holds } = visualCheck(bs);
  console.log(`輔助 ${a}: ` + Object.entries(tally).map(([k, t]) => `${k} 打到 ${t.hit}/${t.feeds} 進 ${t.in}`).join('、') +
    `；停在拍面 ${hits.filter((h) => h.held).length}/${hits.length}（放開 ${holds.released}）；瞬移 80% ${(100 * q(hits.map((h) => h.jump), .8)).toFixed(0)} cm`);
}
