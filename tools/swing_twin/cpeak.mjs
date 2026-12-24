/* cpeak.mjs - 每種球，揮拍峰值時拍心（現在的剛性模型：肩 + 1.0·拍子方向）相對角色的位置：平均與分散。
 * 分散 = 就算角色站位完美（依平均值站），球拍位置本身的變異；手臂推估的容許範圍至少要涵蓋這個。 */
import { loadBlocks } from './run.mjs';
import { poseFn } from './twin.mjs';
import { racketCenter } from '../../pc/web/js/racket.js';
const blocks = loadBlocks();
const by = {};
for (const b of blocks) for (const s of b.swings) {
  if (!s.feed || !(s.power >= 0.3)) continue;
  const pf = poseFn(s);
  for (const dt of [0, 0.03, 0.06]) {
    const c = racketCenter(0, { x: 0, z: 0 }, pf(dt).dir);
    ((by[b.kind] ??= {})[dt] ??= []).push(c);
  }
}
for (const [kind, m] of Object.entries(by)) for (const [dt, cs] of Object.entries(m)) {
  const mean = [0, 1, 2].map((i) => cs.reduce((s, c) => s + c[i], 0) / cs.length);
  const sd = [0, 1, 2].map((i) => Math.sqrt(cs.reduce((s, c) => s + (c[i] - mean[i]) ** 2, 0) / cs.length));
  const dist = cs.map((c) => Math.hypot(...c.map((v, i) => v - mean[i]))).sort((a, b) => a - b);
  console.log(`${kind} 峰值+${dt}s n=${cs.length} 拍心平均 [右 ${mean[0].toFixed(2)}, 高 ${mean[1].toFixed(2)}, 前 ${(-mean[2]).toFixed(2)}] sd [${sd.map((v) => v.toFixed(2)).join(', ')}] 離平均 中位數 ${dist[dist.length >> 1].toFixed(2)} 80% ${dist[Math.floor(dist.length * 0.8)].toFixed(2)}`);
}
