/* serve.js - 只管「發球的樣子」，判定和球路不用這個檔案。
 * 位置都寫成 [右, 上, 前]（公尺），從發球的人自己看。球在 sim.js 的位置不變，讓身體去配合球：
 * 側身、左腳在前、左手把球拿在前面。真人的球拍方向仍然跟著板子，只把手放在腰旁（不然揮的時候手會舉到頭上）。
 * 電腦的發球是一段固定的動作：拍子拉到後面、放手讓球落下、由下往上打、收到左肩。 */
import { GRIP_TO_CENTER } from './stance.js';
import { PLAYER } from './sim.js';

export const SERVE = {
  ball: [-0.35, 1.05, 0.45],                           // sim.js 發球前把球放在哪裡
  turn: 0.55,                                          // 側身幾弧度（左肩朝前）
  stride: 0.34,                                        // 兩腳前後張開幾弧度
  body: { human: [0, -0.20], ai: [-0.43, -0.27] },     // 身體站在判定位置的 [右, 前] 哪裡。真人的球留在左邊，從背後才看得到
  in: 0.14, out: 0.12,                                 // 擺姿勢、收回來的時間常數（秒）
  after: 0.28,                                         // 打出去之後多久開始收回來（秒）
  near: 1.6,                                           // 走到離發球位置多近（公尺）開始擺姿勢
  release: 0.16,                                       // 電腦：打到前幾秒放手
  fingers: { human: [0.10, 0.13, -0.04], ai: [-0.03, 0.18, -0.03] },     // 手指拿在羽毛口，相對球頭的 [右, 上, 前]（球在畫面上放大 2.4 倍）
  show: [-0.10, 0.05, 0], tilt: 0.45,                  // 真人：畫面上的球再往外一點、球頭朝外，才不會被自己的手擋住
  lowToss: 1.3,                                        // 出手點比這個高的是練習時拋球再殺，不用這套動作
};
const G = 9.81;

const unit = (a) => { const h = Math.hypot(...a) || 1; return a.map((v) => v / h); };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* [右, 上, 前] 換成場景座標；at 是身體位置 {x, z} */
export function place(i, at, [r, u, f]) {
  const s = i === 0 ? 1 : -1;
  return [at.x + s * r, u, at.z - s * f];
}
export function direct(i, [r, u, f]) {
  const s = i === 0 ? 1 : -1;
  return unit([s * r, u, -s * f]);
}

/* 第 i 位球員現在是不是在做這套發球動作：輪到他發、或剛發出去 */
export function serving(game, i) {
  if ((game.nextBall?.y ?? 0) > SERVE.lowToss || game.nextBall?.aim) return false;
  if (game.phase === 'serve') return game.server === i;
  const hit = game.players[i].lastHit;
  return !!hit?.serve && game.time - hit.t < SERVE.after;
}

/* 身體站的位置，相對判定位置的 [右, 前]；球相對身體在哪裡 */
export const stand = (ai) => SERVE.body[ai ? 'ai' : 'human'];
export function ballAt(ai) {
  const [r, f] = stand(ai);
  return [SERVE.ball[0] - r, SERVE.ball[1], SERVE.ball[2] - f];
}

/* 電腦放手之前球拿高一點，放手後自由落下，到打的那一刻剛好在判定的高度。left：還有幾秒打到 */
export function dropHeight(left) {
  const t = SERVE.release - clamp(left, 0, SERVE.release);
  return 0.5 * G * (SERVE.release ** 2 - t ** 2);
}

/* 真人發球時握拍的手。dir：拍桿 [右, 上, 前]；swing：0 = 拿著等，1 = 正在揮。揮的時候往左右靠一點，拍頭才會從球的位置掃過去 */
export function humanGrip(dir, swing) {
  const wait = [0.30, 1.00 + 0.10 * dir[1], 0.20];
  const aim = [clamp(ballAt(false)[0] - GRIP_TO_CENTER * dir[0], -0.02, 0.40), 1.03 + 0.12 * dir[1], 0.31];
  return wait.map((v, k) => v + (aim[k] - v) * swing);
}

/* 電腦的動作：時間（打到是 0）、握拍的手、拍桿方向 */
const HIT_DIR = unit([-0.22, 0.02, 0.97]);
const KEYS = [
  [-0.62, [0.37, 1.10, -0.10], [0.28, 0.76, -0.58]],
  [-0.30, [0.41, 1.06, -0.20], [0.26, 0.40, -0.88]],
  [-0.15, [0.39, 0.95, -0.10], [0.12, -0.55, -0.82]],
  [-0.06, [0.31, 0.95, 0.06], [-0.06, -0.83, 0.55]],
  [0, ballAt(true).map((v, k) => v - HIT_DIR[k] * GRIP_TO_CENTER), HIT_DIR],
  [0.09, [0.13, 1.17, 0.33], [-0.30, 0.62, 0.72]],
  [0.24, [-0.02, 1.37, 0.26], [-0.64, 0.74, 0.12]],
  [0.50, [0.02, 1.36, 0.27], [-0.60, 0.79, 0.10]],
];
/* 經過每個關鍵姿勢的平滑曲線（切線取前後兩點的斜率） */
export function aiSwing(t) {
  const n = KEYS.length, T = clamp(t, KEYS[0][0], KEYS[n - 1][0]);
  let k = 0;
  while (k < n - 2 && T > KEYS[k + 1][0]) k++;
  const at = (j, part) => KEYS[clamp(j, 0, n - 1)][part], h = at(k + 1, 0) - at(k, 0), u = (T - at(k, 0)) / h;
  const slope = (j, part, c) => (j <= 0 || j >= n - 1 ? 0 : (at(j + 1, part)[c] - at(j - 1, part)[c]) / (at(j + 1, 0) - at(j - 1, 0)));
  const mix = (part) => [0, 1, 2].map((c) => (2 * u ** 3 - 3 * u ** 2 + 1) * at(k, part)[c] + (u ** 3 - 2 * u ** 2 + u) * h * slope(k, part, c) +
    (3 * u ** 2 - 2 * u ** 3) * at(k + 1, part)[c] + (u ** 3 - u ** 2) * h * slope(k + 1, part, c));
  return { grip: mix(1), dir: unit(mix(2)) };
}

/* 距離打到還有幾秒（負的）或打完幾秒（正的）。鍵盤玩家沒有倒數，拿好等 */
export function serveClock(game, i) {
  const pl = game.players[i], hit = pl.lastHit;
  if (game.phase !== 'serve') return hit?.serve ? game.time - hit.t : KEYS[0][0];
  if (!game.ai[i]) return KEYS[0][0];
  const walk = (Math.hypot(pl.tx - pl.x, pl.tz - pl.z) - 0.05) / PLAYER.speed;      // 電腦要站好才會發（sim.js 的 stepAI）
  return -Math.max(pl.aiDelay, walk, 0);
}

/* 往 want 平滑靠近 */
export const ease = (now, want, dt, sec) => now + (want - now) * (1 - Math.exp(-dt / sec));
