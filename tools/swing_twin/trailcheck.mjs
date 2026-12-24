/* trailcheck.mjs - 檢查「用真實姿態軌跡」的路徑：把合成揮拍照 52 Hz 取樣成假的 trail（峰值前 300 ms 到收到 H），
 * 重播結果應該跟直接用合成揮拍幾乎一樣。之後有真的 trail 紀錄時，分身就照這條路徑用量到的姿態。 */
import { loadBlocks } from './run.mjs';
import { replayBlock, swingProfile } from './twin.mjs';
const blocks = loadBlocks();
const tally = (bs) => {
  let same = 0, hits = 0, n = 0;
  const res = bs.map((b) => replayBlock(b));
  for (const [k, sim] of res.entries()) for (const f of sim) { n++; if (f.hit) hits++; if (f.result === blocks[k].real.get(f.n)) same++; }
  return { res, same, hits, n };
};
const base = tally(blocks);
const faked = blocks.map((b) => ({ ...b, swings: b.swings.map((s) => {
  const pr = swingProfile(s), trail = [];
  for (let ms = -300 + Math.random() * 19.2; ms <= (s.age ?? 30); ms += 1000 / 52)
    trail.push([Math.round(ms), ...pr.q(ms / 1000).map((v) => Math.round(v * 1e4)), Math.round(pr.qGyro(ms / 1000))]);
  return { ...s, trail };
}) }));
const fake = tally(faked);
let diff = 0;
for (const [k, sim] of fake.res.entries()) for (const [j, f] of sim.entries()) if (f.result !== base.res[k][j]?.result) diff++;
console.log(`合成：相同 ${base.same}/${base.n}、打到 ${base.hits}；假 trail：相同 ${fake.same}/${fake.n}、打到 ${fake.hits}；兩者結果不同 ${diff} 顆`);
