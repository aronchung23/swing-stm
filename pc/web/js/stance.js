/* stance.js - 只管「球拍畫在哪裡」，判定不用這個檔案。
 * 判定用的拍心（racket.js 的 humanCenter）假設手臂伸直、再加上揮拍時手抬高的量，揮拍時才對；沒在揮的時候照著畫，
 * 拍頭朝上手就在 2.1 m，比頭還高。真人等球時手在胸前，所以待機時把握把畫在胸前，方向仍然跟著板子。
 * 開始揮、球停在拍面上、球快到了，就平滑移到判定用的位置：打到的那一刻，畫面和判定是同一個拍心。 */
import { RACKET } from './racket.js';

export const STANCE = {
  side: 0.27, front: 0.36, handY: 1.12, handTilt: 0.10,    // 握把：身體右側、前方、離地；拍頭朝上時手高一點，垂下時低一點（公尺）
  slow: 120, fast: 260,          // 角速度（dps）到 slow 開始離開胸前，到 fast 完全用判定的位置。判定從 400 才算在揮
  up: 0.02, down: 0.16,          // 移過去、收回來的時間常數（秒）
  hold: 0.12,                    // 揮完先停一下再收回胸前（秒）
  arrive: [0.45, 0.20],          // 球還有幾秒到：開始離開胸前、完全到位。早一點到位，擊球那一格才會和判定一致
  aiDir: [-0.16, 0.66, -0.73],   // 沒有板子的球員：拍頭在臉前面，朝上朝前（右手、面向 -z）
};
export const GRIP_TO_CENTER = (RACKET.stringCenter - 0.085) * RACKET.scale;      // 握拍的手到拍心（公尺）

/* 握在胸前時的拍心。dir：拍桿方向（場景座標、單位向量） */
export function chestCenter(i, player, dir) {
  const side = i === 0 ? 1 : -1;
  const hand = [player.x + side * STANCE.side, STANCE.handY + STANCE.handTilt * dir[1], player.z - side * STANCE.front];
  return hand.map((v, k) => v + dir[k] * GRIP_TO_CENTER);
}

const ramp = (v, a, b) => Math.max(0, Math.min(1, (v - a) / (b - a)));

/* 這一格想要的比重：0 = 握在胸前，1 = 判定用的位置 */
export function wantedWeight(game, i, pose) {
  const pl = game.players[i], age = pl.lastHit ? game.time - pl.lastHit.t : Infinity;
  if (game.stopped?.i === i || pl.swingT > 0 || pl.pending || (age >= 0 && age < 0.2)) return 1;
  const eta = pl.intercept && game.phase === 'rally' && game.lastHitter !== i ? pl.intercept.time - game.time : Infinity;
  const raise = eta > -0.1 ? ramp(eta, ...STANCE.arrive) : 0;
  return Math.max(ramp(pose.gyro ?? 0, STANCE.slow, STANCE.fast), raise);
}

/* state：{ w, hold }，每個球員一份。回傳平滑後的比重 */
export function stanceWeight(state, want, dt) {
  state.w ??= 0; state.hold ??= 0;
  if (want >= state.w) {
    state.w += (want - state.w) * (1 - Math.exp(-dt / STANCE.up));
    state.hold = STANCE.hold;
  } else if (state.hold > 0) state.hold -= dt;
  else state.w += (want - state.w) * (1 - Math.exp(-dt / STANCE.down));
  return state.w;
}
