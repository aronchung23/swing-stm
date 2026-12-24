// 場景座標（公尺）。原點取拍弦中央，dir 從握把朝拍頭，normal 垂直拍面。
export const RACKET = {
  scale: 1.25, stringCenter: 0.54, stringRadius: 0.096, longRatio: 1.3,
  shoulderY: 1.35, reach: 1, shoulderSide: 0.34, shoulderForward: 0.18,
  // 真人的拍心比「肩 + 1 m·拍子方向」高多少。IMU 量不到手的位置，剛性模型把手臂和球拍當成一直線；
  // 12/23 數位分身重播 70 下發球機揮拍：最接近球的那一刻，球平均比剛性拍心高 0.35～0.47 m（高、平、低球都一樣），
  // 表示真人的手比模型高。電腦的球拍是動畫，不用這個值。
  armY: 0.3,
  // 手臂可以彎：往胸口那一側多搆幾公尺（拍桿完全豎直或垂下時的值，見 reachUp）。12/22 混合球第四組：沒打到的 10 顆
  // 全是胸前球，9 顆拍心比球低 0.46～0.76 m。分身掃 0～0.8：胸前球打到 7/17 → 0.4 是 15、0.5 是 16；用錯揮法的對照幾乎不變。
  armBend: 0.5,
  // 等球時就把拍子舉高：手已經在頭旁邊，這時平著揮，拍心比「肩高」模型高。往上多搆幾公尺（拍桿打平時的值，見 reachUp）。
  // 12/22 平揮（拍桿離水平 20° 以內）：等球時舉高的 36 拍，球平均比拍心高 0.30 m（比賽 0.33、練習 0.26）；本來就放平的 10 拍差 −0.05 m。
  // 分身（weak.mjs）：0 → 0.5，胸口球用平揮打到 63% → 95%，0.35～0.7 差不多。
  armRaise: 0.5,
  // 反過來，等球時拍子本來就放低（拍桿打平或朝下）：手也在低處，這時平著揮，往下多搆幾公尺。
  // 12/22 有 21 下是拍子接近打平、球比拍心低 0.3 m 以上：打到 12 下，沒打到的 9 下裡 6 下等球時就放低，只差 0.45～0.71 m。
  armDrop: 0.4,
  // 由下往上撈（吊球、挑球）：手會跟著往上抬，IMU 量不到。等球時拍子放低、揮到一半拍桿還朝下或打平時，往上多搆幾公尺。
  // 12/23 02:01 那場：低手揮空的 12 拍，揮到最快那一刻球的左右、前後多半已經對上，只比拍心高 0.7～1.0 m，都被判「拍子太低」。
  // 分身：0 → 0.6，低手 125 拍打到 89 → 97、那 12 拍打到 3 → 7；高手不變、早 200 ms 揮仍然一拍都打不到。
  armScoop: 0.6,
  // 拍子往正前方左邊超過幾度算「只是移過去準備反手」，不算揮拍（見 movesAside）。999 = 沒有這條規則。
  asideDeg: 50,
  // 揮拍時再跨一步去碰球（REACH 的 step 乘上這個值）。0 = 只靠手臂。
  step: 1,
};

/* 真人揮拍「手臂搆得到」的範圍（公尺，橢球的半軸）與時間容差（秒），依輔助等級內插。
 * IMU 只量得到拍子方向，手在哪裡是推估的：揮拍有效的那一刻，球在拍心的這個範圍內，
 * 就當成手臂 / 腳步把拍面送到了球那裡（畫面也照這樣畫）。
 *   lat   左右、depth 前後：手臂搆得到多遠
 *   up    上下：高手 / 低手揮法決定拍子高度，適度嚴格（球還在頭頂就從下面撈，一定揮空）
 *   early 揮早了：峰值之後多久內球進到範圍仍算；late 揮晚了：往回找多久
 *   step  揮拍時再跨一步：多搆到 [左右, 前後] 幾公尺、多等球幾秒。輔助關掉就沒有這一步，完全照板子量到的位置
 * lat ～ late 是用 12/22 的 70 下發球機揮拍在數位分身裡掃出來的（tools/swing_twin/ellipse.mjs）。
 * step：人是遊戲在跑的，站不準不能算玩家的錯；打多高、什麼時候揮才是玩家的事。12/22 量 829 下揮拍，拍子揮之前在身體後面
 * 0.1～0.5 m，揮完已經在身體前面 0.5～0.8 m，每一種揮法差得都不一樣。角色照「揮之前」的拍子站，前後就差到 0.9 m，
 * 只有高手剛好對得上：同一顆高遠球，高手打到 92%、平手 72%、低手 61%。跨一步之後是 95%、78%、94%（tools/swing_twin/anyhit.mjs）。
 * 要跨的距離中位數：高手 0.17 m、平手 0.25 m、低手 0.42 m。 */
export const REACH = [
  { a: 0.0, lat: 0.45, up: 0.30, depth: 0.25, early: 0.05, late: 0.05, step: [0, 0, 0] },
  { a: 0.3, lat: 0.60, up: 0.40, depth: 0.35, early: 0.06, late: 0.07, step: [0.40, 0.75, 0.10] },
  { a: 0.6, lat: 0.80, up: 0.60, depth: 0.45, early: 0.08, late: 0.09, step: [0.30, 0.75, 0.08] },
  { a: 1.0, lat: 1.20, up: 1.10, depth: 0.70, early: 0.16, late: 0.15, step: [0.10, 0.60, 0] },
];

/* step = false：人不動，只算手臂搆得到的範圍（擋殺球、打得準不準、畫面先往球靠） */
export function reachSize(assist, step = true) {
  const a = Math.max(0, Math.min(1, assist ?? 0.6)), t = REACH;
  let k = 1;
  while (k < t.length - 1 && a > t[k].a) k++;
  const lo = t[k - 1], hi = t[k], f = (a - lo.a) / (hi.a - lo.a);
  const mix = (key) => lo[key] + (hi[key] - lo[key]) * f;
  const [x, z, t1] = lo.step.map((v, n) => (step ? RACKET.step : 0) * (v + (hi.step[n] - v) * f));
  return { lat: mix('lat') + x, up: mix('up'), depth: mix('depth') + z, early: mix('early') + t1, late: mix('late') };
}

/* 上下半徑。剛性模型當手臂永遠跟球拍成一直線，真人會彎手臂：拍頭朝上時手可以放低（豎拍往前推），
 * 拍頭朝下時手可以抬高（胸前的球），所以往胸口那一側多搆 armBend × |拍桿鉛直分量|；反方向手已經伸直，不放寬。
 * 由下往上撈的時候手會抬起來：等球時拍子放低，球在上面時往上多搆 armScoop，拍桿越朝上越少（仰角正弦 0.4 以上沒有）。
 * 拍子打平時手的高度看揮拍前的準備姿勢：raised（0～1）是等球時拍子舉多高，舉高的往上多搆 armRaise，本來就放低的往下多搆 armDrop。
 * dirY 是拍桿方向的鉛直分量，dy 是球比拍心高多少。無輔助時不放寬。 */
export function reachUp(assist, dirY = 0, dy = 0, raised = 0) {
  const a = Math.max(0, Math.min(1, assist ?? 0.6)), flat = Math.max(0, 1 - Math.abs(dirY));
  const bend = dy * dirY < 0 ? RACKET.armBend * Math.abs(dirY) : 0;
  const hand = flat * (dy > 0 ? RACKET.armRaise * raised : RACKET.armDrop * (1 - raised));
  const scoop = dy > 0 ? RACKET.armScoop * (1 - raised) * Math.max(0, Math.min(1, 1 - dirY / 0.4)) : 0;
  return reachSize(a).up + Math.max(bend, hand, scoop) * Math.min(1, a / 0.3);
}

/* 球減拍心（場景座標）換成橢球座標：長度 ≤ 1 就碰得到。step 見 reachSize */
export function reachCoordinates(delta, assist, dirY = 0, raised = 0, step = true) {
  const s = reachSize(assist, step);
  return [delta[0] / s.lat, delta[1] / reachUp(assist, dirY, delta[1], raised), delta[2] / s.depth];
}

// The IMU cannot locate the wrist. Only assist a trained, downward overhead
// when the shaft passes through horizontal during follow-through. Never use
// the ball position to move the racket toward a target.
export function armLift(sw, tilt) {
  if (sw?.shown || sw?.stroke !== 1 || !(sw.dir?.[2] < -.35) || !(sw.headY >= -.30)) return 0;
  const weight = Math.max(0, Math.min(1, (sw.assist ?? 0) / .6));
  const level = Math.max(0, Math.min(1, (tilt+.40)/.35, (.80-tilt)/.5));
  return .32 * weight * level;
}

export function racketCenter(i, player, dir, sw = null) {
  const side = i === 0 ? 1 : -1;
  return [player.x + side * RACKET.shoulderSide + dir[0] * RACKET.reach,
    RACKET.shoulderY + dir[1] * RACKET.reach + armLift(sw, dir[1]),
    player.z - side * RACKET.shoulderForward + dir[2] * RACKET.reach];
}

/* 真人（有板子姿態）的拍心：剛性模型再加上手的高度修正 armY。判定、跑位、畫面都用這個。 */
export function humanCenter(i, player, dir, sw = null) {
  const c = racketCenter(i, player, dir, sw);
  c[1] += RACKET.armY;
  return c;
}

/* 拍子只是往玩家自己的左邊移（準備反手），還沒往前揮。v 是拍頭速度 [往前, 往自己右邊, 往上]（正前方的偏差已經扣掉），
 * lead 是速度沿拍面法線的比例：藍色按鈕面在前是正的，背面在前是負的（反手推球）。
 * 12/22 左邊球練習：移到左邊時方向 −57°～−145°、藍色面或拍框在前；真正的反手推球 0°～+80°、背面在前（−0.90～−1.00）。
 * 當天 821 下揮拍裡，符合這個條件又打到球的只有這種擺拍和 1 下拍框掃過，正常揮拍沒有一下超過 −40°。
 * 拍面一直朝著螢幕往左掃，後半段會變成背面在前，所以放寬到 −0.55；整個背面在前的不算，那可能是校正指歪了的反手。 */
export function movesAside([f, r, u], lead = 1) {
  const h = Math.hypot(f, r);
  return h > 0.5 * Math.hypot(h, u) && Math.atan2(r, f) < -RACKET.asideDeg * Math.PI / 180 && lead > -0.55;
}

export function faceCoordinates(delta, pose, assist) {
  // IMU 可量到方向，但手臂抬放高度由固定肩高估算。只沿場地鉛直軸補償這項誤差。
  const [dx, dy, dz] = delta;
  const vertical = dy / (1 + 1.5 * assist);
  const [x,y,z] = pose.dir, [a,b,c] = pose.normal;
  const along = dx*x + vertical*y + dz*z, depth = dx*a + vertical*b + dz*c;
  const across = dx*(y*c-z*b) + vertical*(z*a-x*c) + dz*(x*b-y*a);
  const radius = RACKET.scale * RACKET.stringRadius;
  const pad = 0.035 + assist * 0.65; // 球頭半徑與虛擬手臂的容差，單位 m
  return [across / (radius + pad), along / (radius * RACKET.longRatio + pad), depth / pad];
}
