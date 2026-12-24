/* 固定一個來球瞬間，把合成的揮拍事件送進與板子相同的遊戲入口。 */
import { Game, HIT, predict } from './sim.js';
import { racketCenter, humanCenter, RACKET } from './racket.js';

export function runTrial({ elevation, power, offset, height = 2.2 }, rng = Math.random) {
  const game = new Game({ rng });
  game.phase = 'rally';
  game.lastHitter = 1;
  game.shuttle.p = [0, height, 3.6];
  game.shuttle.v = [0, 0, 8];
  const player = game.players[0];
  const up = (height - HIT.shoulderY - RACKET.armY) / HIT.armLen;
  const forward = Math.sqrt(Math.max(0,1-up*up));
  const pose = { dir: [0,up,-forward], normal: [0,forward,up] };
  const center = humanCenter(0,{x:0,z:0},pose.dir);
  player.x = -offset - center[0];
  player.z = 3.6 - center[2];
  const rad = elevation * Math.PI / 180;
  game.swing(0, {
    dir: [Math.cos(rad), 0, Math.sin(rad)], power, assist: 0, side: 0,
    headY: up, pose,
  });
  const hit = game.drainEvents().find(e => e.type === 'hit');
  if (!hit) return null;
  const prediction = predict(hit.pos, game.shuttle.v);
  // 以 60 Hz 推進無人回擊的比賽，獨立讀取得分事件的落點。
  for (let i = 0; i < 360 && game.phase === 'rally'; i++) game.step(1 / 60);
  const point = game.drainEvents().find(e => e.type === 'point');
  if (!point) throw new Error('六秒內沒有落地');
  return { hit, prediction, point };
}
