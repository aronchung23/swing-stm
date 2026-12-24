/* poselag.mjs - 畫面上的拍子方向跟真正的拍子差幾度：只用最新一筆 Q（racketAxes）vs 往前推到現在（liveAxes）。
 * 真正的方向用分身的合成揮拍在畫格時刻的姿態（板子時間 = 遊戲時間）。只看揮拍前後 0.3 s 內的畫格。 */
import { loadBlocks } from './run.mjs';
import { replayBlock, poseFn } from './twin.mjs';
import { RacketInput } from '../../pc/web/js/input.js';
const D = 180 / Math.PI;
const ang = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * D;
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const plain = [], live = [];
for (const b of loadBlocks()) {
  const peaks = [];
  let racket = null;
  replayBlock(b, {
    setup: (g) => {},
    onSwing: (s, p, g) => peaks.push({ peak: g.time - p.age, s }),
    onFrame: (g) => {
      const pose = g.racketPoses[0];
      const near = peaks.find((x) => Math.abs(g.time - x.peak) < 0.3);
      if (!near || !pose.dir) return;
      const truth = poseFn(near.s)(g.time - near.peak).dir;
      live.push(ang(pose.dir, truth));
      if (pose.plainDir) plain.push(ang(pose.plainDir, truth));
    },
  });
}
console.log(`畫格 ${live.length}：推到現在 中位 ${q(live, .5).toFixed(1)}° / 90% ${q(live, .9).toFixed(1)}° / 最大 ${Math.max(...live).toFixed(1)}°`);
if (plain.length) console.log(`只用最新一筆 中位 ${q(plain, .5).toFixed(1)}° / 90% ${q(plain, .9).toFixed(1)}° / 最大 ${Math.max(...plain).toFixed(1)}°`);
