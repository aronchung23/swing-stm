/*
 * sim.js - 羽球比賽的物理與規則（不依賴畫面，可用 node 直接測試）
 *
 * 座標（公尺）：x 橫向、y 高度、z 縱向。球網在 z = 0。
 * 玩家 0 在 z > 0（靠近鏡頭），玩家 1 在 z < 0。
 */

import { RACKET, racketCenter, humanCenter, reachCoordinates, reachSize, reachUp, movesAside } from './racket.js';

export const COURT = {
  halfLen: 6.7,          // 底線
  halfWid: 2.59,         // 單打邊線
  halfWidDoubles: 3.05,
  serviceLine: 1.98,     // 前發球線
  netH: 1.55,
};

const G = 9.81;
const DRAG = 0.215;       // a = -DRAG * |v| * v，終端速度約 6.8 m/s（羽球很快就減速）
const SUBSTEP = 1 / 240;

export const PLAYER = {
  speed: 4.3,            // 自動跑位速度 m/s（電腦；真人選擊球點、算提示時刻也用這個，所以提示不會變早）
  // 真人（拿板子）的角色：跑位是遊戲代勞的，跑不到不該算玩家的錯。分身（weak.mjs，12/22 對電腦 150 拍）：
  // 只加速沒有用（打到 109 → 110），配合 trackLead 一直跟著球才有用（網前短球 42% → 61%）。
  humanSpeed: 5.5,       // 移動速度 m/s：早點到位，球來之前人已經站好
  receiveZ: 4.0,         // 接發球的站位（離網，公尺）
  receiveMinT: 0.6,      // 真人接發球最早的擊球時刻（發球後幾秒）：從看到發球到揮拍峰值中位數 0.60 秒，提示不能比這更早
  trackLead: 0.05,       // 預定的擊球時刻過了還沒揮：角色繼續跟著球，對準這麼久之後的球位（秒）；
                         // 0 = 停在原地（舊行為，分身 150 拍打到 129，跟著球 135）
  trackMinY: 0.6,        // ...球低於這個高度就不再追
  cueLead: 0.12,         // 過了預定時刻之後，提示看這麼久之後的球高（秒，見 strokeCue）
  // 網前短球（落點離網不到 shortZ）：提示等球掉到 shortY 才喊「現在」，用低手。以前跟高球一樣，球還在 2 m 高就喊「準備舉高」；
  // 12/22 比賽的短球照提示用高手打 26 下只打到 4 下，練習「網前低球」等球掉低才用低手，28 下打到 26 下。角色的跑位不變。
  shortZ: 3.4, shortY: 1.4,
  // 左邊的低球用反手：拍子在右邊時，角色要站到球的左邊 1 m 以外，左邊的球得多跑一倍以上，常常來不及。
  // 反手就站在球的右邊等；拍子到了該揮的時候還在右邊，才繞過去用正手。
  backX: -0.45,          // 反手的拍心在身體左邊多遠（公尺，負的是左邊）
  backSide: 0.2,         // 球在角色左邊超過這麼多才算左邊
  backMaxY: 1.9,         // 正手在這個高度以上接得到就不用反手（頭頂的球繞過去打，短球除外）
  backWait: 0.3,         // 離提示的擊球時刻這麼近，拍子還在右邊：改用正手
  foreX: 1.1,            // 拍子在右邊時，拍心在身體右邊多遠（公尺；跟 backX 一起用在 meetSmash）
  smashLead: 0.1,        // 殺過來之後拍子還在移：照它這麼多秒後會到的位置跑
  smashSlack: 0.1,       // 殺過來之後先留在中間，剩下的時間跑得到（差這麼多公尺以內手臂搆得到）就再等等，見 meetSmash
  smashY: 1.8,           // 接殺的擊球點最高多高：不往前衝到球還在頭頂的地方，多留一點時間放低拍子
  attackY: 1.86,         // 電腦預定的擊球點高於這麼多才殺球 / 放短（跟舊規則一樣常殺，見 planShot）
  reach: 1.55,           // 球拍能碰到的水平距離
  maxContactY: 3.0,
  baseZ: 3.6,            // 待機位置（離網距離）
  settleSec: 2.5,        // 剛校正完、練習的第一顆、斷線接回來：至少等這麼久才發球（秒）。
                         // 12/22 校正完 1～1.6 秒就發的第一顆，6 顆只打到 2 顆（之後 202 顆打到 156 顆）
  swingBuffer: 0.16,     // 太早揮的話，這段時間內球進入範圍仍算打到
  // 擊球點跟著真人「等球時的拍子高度」選（只用在對打；發球機各球種有自己的擊球高度 maxY）。
  // 12/22 對電腦：遊戲一律挑球剛落到 2.45 m 以下、跑得到的第一點接，接球高度中位數 2.28 m；
  // 平揮、低手揮拍的拍心只到 1.0～1.6 m，打到 31% / 23%，高手 78%。揮拍前 0.4 秒拍子有沒有舉高，
  // 就猜得中八成以上的揮法，所以等球時看拍子：舉高照舊在頭頂接；放在胸前或更低，就等球落到拍子的高度再接。
  //   readyDps  角速度低於這個值才算在等球（揮拍中不更新）
  //   readyTau  拍心高度的平滑時間常數（秒）
  //   readyHigh 等球時拍心高於這個值就當成高手，照舊在頭頂接
  //   readyLift 揮拍時拍心比等球時高多少（平揮實測 +0.15、低手 −0.06）
  //   replanSec 等球時多久重選一次擊球點；replanStop 離預定擊球時刻這麼近就不再改
  //   readyRise 等球時拍心比「拍子打平」高這麼多，就算完全舉高（raised = 1，見 racket.js 的 armRaise）
  readyDps: 200, readyTau: 0.12, readyRise: 0.35, readyHigh: 1.8, readyLift: 0.1, replanSec: 0.05, replanStop: 0.12,
};

/* 電腦什麼時候會失誤。以前每一拍先擲骰子（技術 0.6 是 10.4%），擲中就站在球旁邊不揮、看著球落地，像當機。
 * 12/22 兩場比賽，打進界內而電腦沒接到的 11 球，4 球是真的跑不到，7 球是骰子。
 * 現在看這一球有多難接：趕到擊球點時，離球落地還剩幾秒。剩得越少越容易失誤，而且一定會揮：打掛網，或打出界。
 * 失誤的機率 = 原本的機率 ×（easy + rush × 有多趕），拿那兩場的真實出球算過，整體的難度跟以前一樣。
 *   easyRoom  剩這麼多秒以上就算從容（有多趕 = 0），一趕到球就落地是 1
 *   net       失誤裡打掛網的比例，其他是打出界
 *   leave     落點超出界線這麼多公尺就不接。以前什麼都接：落在底線外 1.6 m 的球，電腦跑到底線後面用時速 432 km 打回來
 *             （試過弱的電腦放寬到 1.5 m：這些球飛太快，它也趕不到，打回去的只從 69.4% 變 70.3%，所以不分強弱）
 *   aside     不接的球：站在落點旁邊這麼遠的場內，看著它落地 */
export const AI_MISS = { easyRoom: 0.6, easy: 0.6, rush: 1.1, net: 0.75, leave: 0.4, aside: 0.8 };
/* 電腦（和鍵盤）出球的初速上限，m/s。以前從底線撈球也一定送到對面底線，時速要 350～430 km；現在從後場趕著撈的球會落得比較淺 */
const TOP_SPEED = 70;
const SMASH_SLOWEST = 26;   // 電腦殺球的上限低於這個速度（m/s）就不殺了，見 smashLimit

const SMASH_MIN_Y = 1.7;   // 擊球點高於這個高度才能殺球 / 吊球（球網 1.55）
const DROP_ROLL = 0.6;     // 電腦在高處擊球：亂數小於 smashChance 殺球，再小於這個值放短

const sideOf = (i) => (i === 0 ? 1 : -1);

// 預測和比賽共用一步。先截到地面，再檢查這段線有沒有穿過球網。
function stepShuttle(p, v, dt, collideWithNet = true) {
  const [x0, y0, z0] = p;
  const sp = Math.hypot(v[0], v[1], v[2]);
  const k = DRAG * sp;
  v[0] -= k * v[0] * dt;
  v[1] -= (G + k * v[1]) * dt;
  v[2] -= k * v[2] * dt;
  p[0] += v[0] * dt;
  p[1] += v[1] * dt;
  p[2] += v[2] * dt;
  if (p[1] <= 0 && y0 > 0) {
    const a = y0 / (y0 - p[1]);
    p[0] = x0 + a * (p[0] - x0);
    p[2] = z0 + a * (p[2] - z0);
    p[1] = 0;
  }
  if (z0 * p[2] > 0 || z0 === p[2]) return null;
  const a = z0 / (z0 - p[2]);
  const x = x0 + a * (p[0] - x0), y = y0 + a * (p[1] - y0);
  const hit = collideWithNet && y < COURT.netH && Math.abs(x) < COURT.halfWidDoubles + 0.1;
  if (hit) {
    p[0] = x; p[1] = y; p[2] = (Math.sign(z0) || -Math.sign(v[2])) * 0.04;
    v[0] *= 0.1; v[1] = Math.min(v[1], 0) * 0.2; v[2] *= -0.06;
  }
  return { x, y, hit };
}

/* 模擬一顆球飛到落地，回傳軌跡摘要 */
export function predict(p0, v0, maxT = 6) {
  const p = [...p0], v = [...v0];
  const path = [];
  let netY = null, netHit = false, t = 0;
  while (t < maxT && p[1] > 0) {
    const dt = Math.min(SUBSTEP, maxT - t);
    const crossing = stepShuttle(p, v, dt);
    t += dt;
    if (crossing) {
      netY ??= crossing.y;
      netHit ||= crossing.hit;
    }
    if (crossing || p[1] === 0 || path.length === 0 || t - path[path.length - 1].t >= 1 / 60)
      path.push({ t, x: p[0], y: p[1], z: p[2], vy: v[1] });
  }
  return { land: [p[0], 0, p[2]], t, netY, netHit, path };
}

// 瞄準時要先找自由飛行射程，再調整過網高度；撞網反彈的落點不能拿來做二分搜尋。
function freeRange(p0, v) {
  const p = [...p0];
  for (let t = 0; t < 6 && p[1] > 0; t += SUBSTEP) stepShuttle(p, v, SUBSTEP, false);
  return Math.hypot(p[0] - p0[0], p[2] - p0[2]);
}

/*
 * 擊球求解：給定擊球點、仰角、目標落點，用二分法找初速大小。
 * （固定仰角時，射程隨初速單調增加）
 */
function solveSpeed(p0, target, elevDeg) {
  const dx = target[0] - p0[0], dz = target[2] - p0[2];
  const dist = Math.hypot(dx, dz);
  const ux = dx / dist, uz = dz / dist;
  const el = (elevDeg * Math.PI) / 180;
  const ce = Math.cos(el), se = Math.sin(el);
  const mk = (s) => [ux * ce * s, se * s, uz * ce * s];
  let lo = 2, hi = 120;
  for (let i = 0; i < 26; i++) {
    const s = 0.5 * (lo + hi);
    const d = freeRange(p0, mk(s));
    if (d < dist) lo = s; else hi = s;
  }
  return mk(0.5 * (lo + hi));
}

/* 殺球：速度由力道決定，用二分法找俯角讓球落在目標深度 */
function solveAngle(p0, target, speed) {
  const dx = target[0] - p0[0], dz = target[2] - p0[2];
  const dist = Math.hypot(dx, dz);
  const ux = dx / dist, uz = dz / dist;
  const mk = (el) => [ux * Math.cos(el) * speed, Math.sin(el) * speed, uz * Math.cos(el) * speed];
  let lo = -1.2, hi = 0.6;                 // 弧度：越往上飛越遠
  for (let i = 0; i < 26; i++) {
    const el = 0.5 * (lo + hi);
    const d = freeRange(p0, mk(el));
    if (d < dist) lo = el; else hi = el;
  }
  return mk(0.5 * (lo + hi));
}

/* 出界多遠、往哪邊：pos 是落點，hitter 是打的人（左右以打的人來看）。在界內回傳 null */
export function outBy(pos, hitter) {
  const wide = Math.abs(pos[0]) - COURT.halfWid, long = Math.abs(pos[2]) - COURT.halfLen;
  if (Math.max(wide, long) <= 0) return null;
  return { m: Math.max(wide, long), where: long >= wide ? '太長' : pos[0] * sideOf(hitter) > 0 ? '太右' : '太左' };
}

/* 一分結束的那句話。name(i) 是畫面上的名字；直接說是誰的球、差多少（以前寫「對手出界」，看不出來是在說誰） */
export function pointText(e, name) {
  const out = e.reason === '出界' && outBy(e.pos, e.hitter);
  const why = out ? `${name(e.hitter)}打出界 ${Math.max(0.1, out.m).toFixed(1)} m，${out.where}`
    : e.reason !== '得分' ? `${name(e.hitter)}${e.reason}`
      : e.ai?.why === 'late' ? `${name(1 - e.hitter)}慢了 ${Math.max(0.1, e.ai.late).toFixed(1)} 秒` : '';
  return `${name(e.scorer)}得分${why && `：${why}`}`;
}

export const SHOT_NAMES = {
  serve: '發球', clear: '高遠球', smash: '殺球', drop: '吊球', drive: '平抽球', lift: '挑球', net: '放小球', block: '擋網',
};

/* 發球機練習：電腦一直送同一種球、自己不回球，一次只練一種擊球，紀錄才分得出是人還是判定的問題。
 * y 是出手高度，depth 是落點離網的距離範圍（公尺），el 是出手仰角（度），x 是左右亂數範圍，
 * maxY 是玩家角色跑位時挑的擊球高度上限（網前球不設上限的話，角色會在 1.2 m 就接到，練不到低手），
 * minT 是球發出後最早的擊球時刻（秒）：12/22 實測真人看到發球到揮拍峰值最快 0.44 s、中位數 0.60 s，
 * 平球原本 0.36～0.40 s 就到，人一定慢 0.2 s，輔助再往回找到拍子附近的時刻，就變成「沒碰到也算打到」。 */
export const FEEDS = {
  high: { name: '高球', stroke: '頭上擊球（高遠 / 殺球）', y: 1.05, depth: [5.0, 5.8], el: 52, x: 0.5 },
  mid:  { name: '平球', stroke: '胸前平抽', y: 1.7, depth: [4.0, 4.8], el: 12, x: 0.5, maxY: 1.7, minT: 0.62 },
  low:  { name: '網前低球', stroke: '低手挑球', y: 1.2, depth: [1.6, 2.3], el: 22, x: 0.5, maxY: 0.95 },
  // 針對弱點的球：不限制擊球高度，角色跑位、提示都跟真正比賽一樣（上面三種會等球落到該打的高度才算預定擊球點）。
  // 12/22 用真人比賽的揮拍重播：舊規則平揮打胸口球只碰到 45%、右邊遠球 42%，網前短球 26%。cx 是落點中心往玩家右邊幾公尺。
  body:  { name: '胸口球', stroke: '舉高打，或等球掉到胸口平揮', y: 1.05, depth: [3.7, 4.4], el: 40, x: 0.3 },
  right: { name: '右邊遠球', stroke: '角色會跑過去，看球的高度揮', y: 1.2, depth: [3.6, 4.8], el: 35, x: 0.35, cx: 1.8 },
  short: { name: '網前短球', stroke: '等球過網往下掉，再往前上方挑', y: 1.05, depth: [2.6, 3.1], el: 34, x: 0.8 },
  left:  { name: '左邊球', stroke: '反手：拍子移到身體左邊，等球掉到胸口再往前推', y: 1.05, depth: [2.6, 3.2], el: 34, x: 0.35, cx: -1.3 },
  // 接殺球：從高處殺下來，球速、落點都照比賽裡電腦的殺球（kmh、z、y）。出手前 warn 秒開始預告，跟比賽一樣。
  smash: { name: '接殺球', stroke: '拍子橫著放低、拍面朝前，不用揮', y: 2.5, z: 3.4, depth: [4.7, 5.6], x: 1.9, smash: true, kmh: [138, 168], warn: 1, minT: 0 },
  weak:  { name: '弱點混合', stroke: '胸口、右邊、網前、左邊、殺球五種隨機', mix: ['body', 'right', 'short', 'left', 'smash'], total: 30 },
  // 混合球：每一顆隨機是高、平、低三種之一（三種輪流洗牌，數量平均），玩家要自己看球的高度選揮法。
  // 比賽中平揮、低手打不到，是因為選的揮法跟球的高度對不上（12/22）；這組分得出「選錯揮法」還是「選對了判定不對」。
  mix:  { name: '混合球', stroke: '看球的高度選揮法（高手 / 平抽 / 低手）', mix: ['high', 'mid', 'low'], total: 50 },
};
export const FEED_TOTAL = 10;     // 每一組送幾顆（球種沒有自己的 total 時）
export const feedTotal = (kind) => FEEDS[kind]?.total ?? FEED_TOTAL;

/* ---------------- 物理式擊球（真人用板子揮拍時） ----------------
 * 拍面決定方向、揮速決定距離（faceLaunch），不再套固定球路：
 * 拍面朝前平推是平球、拍面朝上往上挑是挑球 / 高遠球、往下壓才是殺球，
 * 也會掛網、出界。「輔助」assist (0..1) 決定可以原諒多大的誤差：
 * 誤差在容許範圍內就修正成剛好過網 / 落在界內，超過就照物理結果（失誤）。 */
export const HIT = {
  speedMin: 9, speedMax: 55,      // 力道 0 -> 9 m/s（放小球），力道 1 -> 55 m/s（約 200 km/h）
  elMin: -35, elMax: 75,          // 出手仰角範圍（度）
  // 左右方向的靈敏度：揮拍偏 30 度，球偏 21 度。以前方位會漂，只敢用一半；漂移扣乾淨之後（heading.js）才調高。
  // 12/23 重播真人擊球（tools/swing_twin/heading.mjs）：球在右邊往左揮的 28 拍，落到左半場 14 → 21 拍；
  // 球在左邊往右揮的 52 拍，落到右半場 39 → 46 拍；957 拍的進場數不變。
  azGain: 0.7,
  azMax: 45,                      // 左右偏角上限（度）
  // 出球方向看拍面還是看揮動方向（faceLaunch）。headY 是拍桿方向的鉛直分量：0 = 拍子打平，1 = 拍頭朝天。
  // 12/22 重播 214 拍真人擊球：只看揮動方向（舊規則）進場 156 拍，現在 192 拍，35 顆殺球都還是殺球。
  faceBelow: [0, 0.3],     // headY 在 0 以下（拍頭比手低）看拍面，0.3 以上（高手）看揮動方向，中間平滑過渡
  faceGrip: 0.1,           // 拍子沿著拍面擦過球時，摩擦最多帶走正向的幾成：出球離拍面正前方最多 6°（0～0.15 都差不多，再大低手球會出界）
  fixEl: 45,                      // assist = 1 時最多幫忙抬高幾度來過網
  fixBoost: 1.0,                  // ...最多幫忙加速多少（力道不夠過網）
  fixCut: 0.5,                    // ...最多幫忙減速多少（太大力出底線）
  // 高手球往下壓得比這個角度還陡、又過不了網：輔助先把多壓的度數收回來，再照 fixEl 抬到剛好過網。
  // 拍頭在揮最快的那一刻往下 25～35° 很常見，拍面卻沒有那麼朝下（12/22～12/23 真人 49 拍，拍面中位數 −11°），真的球也不會栽那麼陡。
  // 重播 1,455 拍：沒過網的 122 顆裡有 88 顆是這一種；加上這條之後剩 41 顆，原本進場的沒有一顆變差。
  // −12° 取在國際選手殺球的平均之間：男生往下 13.3°（擊球高 2.90 m）、女生 7.3°（2.46 m）（King & Towler, BWF）。
  steepEl: -12,
  // ...最多幫忙轉回幾度（出邊線），收在邊線內 0.2 m。輔助 0.3 是 27°：957 拍真人揮拍重算，40 → 90 時出邊線 70 → 5 拍，
  // 揮得正（偏 20° 以內）卻出界的 19 → 1 拍；揮得太歪的還是會出界。
  fixAz: 90,
  // 挑球：由下往上，拍頭比手低、球往上飛（見 lobShare）。力道是用高手量的（這位玩家 1900 dps 算全力），低手轉不了那麼快：
  // 12/22 低手往上的中位數，比賽 725～1184、練習 1019 dps，力道只剩 0.24；拍面又開得很大（中位數 66°），
  // 球就往天上飛：仰角 57～75°、時速 39～53 公里，落在網前被對手殺。
  // 分身：146 種真人的低手往上 × 5 種來球，進場 66～92% → 94～97%，落到後場（過 4.3 m）3～56% → 63～94%。
  lobUp: [0.35, 0.6],             // 出球方向的鉛直分量（20° ～ 37°）：從這裡開始算挑球 ～ 完全是挑球
  lobGain: 2.4,                   // 低手是整隻手臂從肩膀甩，轉得慢，拍頭一樣走得快：力道乘上這個倍率
  lobMax: 45,                     // 挑球力道 1 的球速（m/s）；殺球才到得了 speedMax
  lobPower: [0.2, 0.5],           // 力道在這之間，輔助想幫忙送到的深度（公尺，離網）從 lobDepth 的第一個變到第二個：
  lobDepth: [1, 4.6],             // 輕輕挑就是網前球，認真挑就到後場
  lobFlat: 42, lobDown: 80,       // 太陡的球，assist = 1 時最多壓低幾度，壓到 lobFlat 度為止
  lobBoost: 2, lobCut: 1.6,       // ...最多幫忙加速多少、減速多少（減速最多減 6 成）
  lobSlice: 2,                    // ...拍面沒打正（切球）、沒打在拍心損失的球速補回幾成
  // 接球條件（真人）：揮拍的那一刻，球要在球拍碰得到的範圍內，否則就是揮空。
  // 有板子姿態的揮拍用 racket.js 的 REACH（手臂搆得到的橢球與時間容差）；
  // 這張表只給沒有姿態的揮拍：reach、height 單位公尺；early、late 是峰值前後的時間容差（秒）。
  contact: [
    { a: 0.0, reach: 0.85, height: 0.45, early: 0.04, late: 0 },
    { a: 0.3, reach: 1.00, height: 0.60, early: 0.08, late: 0.035 },
    { a: 0.6, reach: 1.20, height: 0.85, early: 0.14, late: 0.10 },
    { a: 1.0, reach: 1.55, height: 2.70, early: 0.30, late: 0.15 },
  ],
  mishitSpeed: 0.6,               // 打在拍框邊緣（離甜蜜點最遠）時球速剩幾成
  shoulderY: RACKET.shoulderY, armLen: RACKET.reach,
  rehitWindow: 0.5,               // 這段時間內同一人揮出更強的一拍：前一拍當成引拍，重新擊球（球還在自己這邊才行）
  historySec: 0.55,
  landingGrace: 0.24,             // 僅等待落地前已發生的實體球拍事件
  defaultAssist: 0.6,
  // 出球方向用「峰值 + lagShare ×（接觸 − 峰值）」那一刻的拍頭速度。0 = 直接用峰值量到的方向：
  // 接觸時刻是遊戲從拍心模型推的（拍心誤差 20～50 cm ≈ ±30 ms），1000 dps 時 30 ms 就差 30°；
  // 12/23 分身：0 最接近真實結果（高球 16/16 進），1 會有一半中、低球掛網。舊版真實擊球 2/3 走畫面姿態，本來就是峰值方向。
  lagShare: 0,
  lagMax: 75,                     // 接觸時刻與角速度峰值的拍桿角度差，最多補償幾度
  hintMinPower: 0.15,             // 比這更輕的動作多半是引拍：揮空不跳「太早 / 太晚」提示，只記錄
  stanceMinPower: 0.4,            // 這麼用力以上的揮拍才拿來學跑位的左右偏差
  stanceRate: 0.35,               // 每拍往新偏差靠近多少
  // 左右偏差上限（公尺）。平揮的拍心在身體右邊 1.2 m，學滿的話角色會站到球左邊 1 m 以外（12/22：「人跟球太遠」）。
  // 分身：上限 1.2 → 0.2，150 拍打到 128 → 135，擊球時球在身體右邊的中位數從 0.41 m 縮到 0.08 m（90 百分位 1.05 → 0.63 m）。
  stanceMax: 0.2,
  stanceLead: 0.3,                // 跟揮拍峰值前多久的跑位比（秒）：那時還沒開始揮
  // 拍子「正在揮」的門檻（dps）：板子角速度低於這個值的時刻，球就算在手臂範圍內也不算打到
  // （揮完了、還沒開始揮，拍子是停的）。畫面把拍面送到球那裡也只在這個門檻以上（reachShift），兩邊一致。
  activeDps: 400,
  // 已經確定是揮拍的那一下，門檻跟著它的峰值走（峰值 × activeShare，在 activeSoft ～ activeDps 之間）：低手輕輕挑的球峰值只有 500～700，
  // 超過 400 只有一瞬間，早一點點就揮空（12/22 接發球 16:53:44、16:53:48，球就在拍子旁邊 6 公分以內）。
  activeShare: 0.25, activeSoft: 150,
  // 先停在拍面（hold）：H 封包要等角速度峰值過了才送，實測接觸後中位數 66 ms 才確定打到（12/22 紀錄 back）。
  // 這段時間球本來會穿過拍子、再被拉回來。每一格用最新姿態看「拍子在揮、球剛過手臂範圍內的最近點」，
  // 就先把畫面上的球停在那裡，等 H 確定；最多等這麼久（秒）。
  holdSec: 0.16,
  // 球停在拍面，擊球聲和白圈也出來了，就一定打得出去（touch）。先等真正的揮拍到接觸後這麼久（秒），等不到才用碰到的那一下。
  // 12/22～12/23 停在拍面 791 次，14 次最後沒打到：5 次當成擺拍、6 次判揮空、1 次太輕、2 次板子沒送揮拍事件。
  // 另外 15 次是放開之後 0.17～0.31 秒真正的那一拍才到，所以不能一放開就打出去。
  touchSec: 0.32,
  dataWait: 0.06,                 // 時間窗結束了、姿態還沒收到：最多再等多久（秒）
  // 擋網（接殺）：殺球打在拍子上會自己彈回去，不必揮拍，真實的接殺就是這樣。
  // 電腦殺球出手後 0.3～0.6 秒就到，看到才揮（反應到揮拍峰值 0.6 秒）一定來不及；拍子先放在那裡擋才來得及。
  blockSpeed: 6.5,                // 不是殺球、但朝玩家的球速有這麼快（m/s）也擋得回去；一般的平球、高球到面前只剩 3～6 m/s，擋著彈不過網
  blockFace: 0.5,                 // 拍面法線朝網的分量至少這麼多（拍面跟螢幕差 60° 以內），側著、平放的拍子擋不到
  blockTilt: [0.64, 0.87],        // 拍桿仰角的正弦：40° 以下算拍子放低，60° 以上算舉高（舉高的拍子擋不到低的球），中間漸變
  blockHand: 0.6,                 // 拍子放低時，手最低可以放到幾公尺去擋（IMU 量不到手的高度）
  blockStill: 150,                // 拍子轉得比這慢（dps）就馬上彈回去；比這快可能正在揮，先停在拍面等 H
  blockBounce: 0.5, blockGrip: 0.3, // 拍線的恢復係數（握鬆的拍子會吸收一部分）；沿拍面方向的速度剩幾成
  blockPush: 3, blockMore: 10,    // 手往前輕推的速度（m/s，量不到，假設值）；輔助 = 1 時最多再多推幾 m/s（輔助 0.3 → 3～6）
  blockHelp: 200, blockAz: 60,    // 輔助 = 1 時，手腕最多幫忙把拍面上下、左右轉幾度（輔助 0.3 → 60°、18°）
  // 球離拍心多近（手臂範圍度量，1 = 邊緣）才先停住：[輔助 0 時, 輔助 ≥ 0.6 時]。
  // 12/23 分身：低輔助範圍小，畫面姿態差幾公分就會「停了卻沒打到」，邊緣不停（10 → 4 次，多 4 次沒停住）。
  holdOff: [0.8, 1],
};

/* 擋網的出球：來球打在幾乎不動的拍面上彈回去，再加上手往前輕推。face 是拍面法線（場景座標，朝哪一面都可以）。
 * 左右方位靠陀螺儀積分會漂，跟揮拍一樣只算一半。輔助：手腕在容許範圍內轉拍面，挑改動最小、過網又進場的角度。 */
export function blockLaunch(p0, vIn, face, s, assist = 0) {
  const n = face[2] * s > 0 ? face.map((v) => -v) : face;                // 朝網的那一面
  const limit = HIT.azMax * DEG, el0 = Math.asin(clamp(n[1], -1, 1));
  const az0 = clamp(Math.atan2(n[0] * s, -n[2] * s) * HIT.azGain, -limit, limit);
  const bounce = (el, az, push = HIT.blockPush) => {
    const m = launchVel(el, az, 1, s), into = vIn[0] * m[0] + vIn[1] * m[1] + vIn[2] * m[2];
    const out = (1 + HIT.blockBounce) * push - HIT.blockBounce * into;
    const v = vIn.map((x, k) => HIT.blockGrip * (x - into * m[k]) + out * m[k]);
    return { v, pr: predict(p0, v), el: el / DEG, az: az / DEG, push };
  };
  const wide = (r) => Math.abs(r.pr.land[0]) > COURT.halfWid - 0.15;
  const over = (r) => r.pr.netY !== null && r.pr.netY >= COURT.netH + 0.08 && Math.abs(r.pr.land[2]) <= COURT.halfLen - 0.3;
  const raw = bounce(el0, az0);
  let best = over(raw) ? raw : null;
  // 改動由小到大：先轉拍面，轉到底還過不去才多推一點
  for (let push = HIT.blockPush; !best && push <= HIT.blockPush + HIT.blockMore * assist; push++)
    for (let d = 0; !best && d <= HIT.blockHelp * assist; d += 4)
      for (const el of [el0 + d * DEG, el0 - d * DEG]) {
        const r = Math.abs(el) < 75 * DEG ? bounce(el, az0, push) : null;
        if (r && over(r)) { best = r; break; }
      }
  for (let d = 3; best && wide(best) && d <= HIT.blockAz * assist; d += 3) {
    const r = bounce(best.el * DEG, az0 - Math.sign(best.pr.land[0]) * s * d * DEG, best.push);
    if (over(r)) best = r;
  }
  return { ...(best ?? raw), raw };
}

const DEG = Math.PI / 180;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const unit = (a) => { const n = Math.hypot(...a) || 1; return a.map((v) => v / n); };
/* 停在拍面的這顆球，不碰它的話會不會自己出界 */
const goingOut = ({ p, v }) => { const [x, , z] = predict(p, v).land; return Math.abs(x) > COURT.halfWid || Math.abs(z) > COURT.halfLen; };
/* 揮這一拍的時候，拍子在這個姿態的那一刻有沒有在動。不知道角速度（沒有連續姿態）就當成有。 */
const poseActive = (pose, sw) => !(pose?.gyro >= 0) ||
  pose.gyro >= clamp((sw.peak ?? sw.effectivePeak ?? Infinity) * HIT.activeShare, HIT.activeSoft, HIT.activeDps);

/* 依輔助等級內插出接球條件；有姿態的揮拍，時間容差改用手臂範圍那張表 */
function contactParams(assist, pose = false) {
  const a = clamp(assist ?? HIT.defaultAssist, 0, 1), t = HIT.contact;
  let k = 1;
  while (k < t.length - 1 && a > t[k].a) k++;
  const lo = t[k - 1], hi = t[k], f = (a - lo.a) / (hi.a - lo.a);
  const mix = (key) => lo[key] + (hi[key] - lo[key]) * f;
  const r = { reach: mix('reach'), height: mix('height'), early: mix('early'), late: mix('late') };
  if (pose) { const s = reachSize(a); r.early = s.early; r.late = s.late; }
  return r;
}

function poseAt(sw, time) {
  return sw.trace && Number.isFinite(sw.peakTime) ? sw.trace(time - sw.peakTime) : sw.pose;
}

/* 板子量到的拍頭方向是「角速度峰值」那一刻的，但遊戲沿拍面判定的接觸時刻常常早幾十毫秒。
 * 高手揮拍的峰值多半在拍子揮過頭頂之後，那時拍頭已經往下壓（12/21 實測峰值仰角中位數 −64°，
 * 中輔助抬不回來，中後場的球一半掛網）。拍頭速度方向跟著球拍一起轉：
 * 有 headVel（拍頭速度在球拍自己座標的分量）就用接觸那一刻的拍桿、拍面法線把它組回來，
 * 出球仰角加上「接觸時 − 峰值時」拍頭速度的仰角差。拍桿朝前或朝後都對
 * （12/23 分身：高球峰值時拍桿朝後上方，舊算法「拍桿仰角差」正負號相反，提早接觸反而壓成殺球掛網）。
 * 沒有 headVel 時退回拍桿仰角差（拍桿朝前時兩者相同）。沒有連續姿態（trace）時維持峰值方向。
 * 回傳調整後的揮拍和補償角（度）。 */
export function contactDirection(sw, time) {
  if (!sw.dir || !sw.trace || !Number.isFinite(sw.peakTime) || !Number.isFinite(time)) return { sw, lag: 0 };
  const hv = sw.headVel;
  const velEl = hv ? (pose) => {
    const [d, n] = [pose.dir, pose.normal];
    const b = [d[1] * n[2] - d[2] * n[1], d[2] * n[0] - d[0] * n[2], d[0] * n[1] - d[1] * n[0]];
    const v = [0, 1, 2].map((k) => hv[0] * d[k] + hv[1] * n[k] + hv[2] * b[k]);
    return Math.asin(clamp(v[1] / (Math.hypot(...v) || 1), -1, 1));
  } : (pose) => Math.asin(clamp(pose.dir[1], -1, 1));
  const at = sw.peakTime + HIT.lagShare * (time - sw.peakTime);
  const lag = clamp(velEl(poseAt(sw, at)) - velEl(poseAt(sw, sw.peakTime)),
    -HIT.lagMax * DEG, HIT.lagMax * DEG);
  if (!Number.isFinite(lag) || Math.abs(lag) < 0.5 * DEG) return { sw, lag: 0 };
  const [f, r, u] = sw.dir, h = Math.hypot(f, r);
  const el = clamp(Math.asin(clamp(u, -1, 1)) + lag, -89 * DEG, 89 * DEG), ce = Math.cos(el);
  const dir = h > 1e-6 ? [f / h * ce, r / h * ce, Math.sin(el)] : [ce, 0, Math.sin(el)];
  return { sw: { ...sw, dir, peakDir: sw.dir }, lag: lag / DEG };
}

/* dir = [往球網, 往自己右邊, 往上] 單位向量；s = sideOf(player) */
function launchVel(el, az, speed, s) {
  const ce = Math.cos(el);
  return [s * ce * Math.sin(az) * speed, Math.sin(el) * speed, -s * ce * Math.cos(az) * speed];
}

/* 輔助可以嘗試的修正組合，依「改動多大」由小到大排序（角度差 25 度 ≈ 速度差 1.4 倍）。lob = true 是挑球，也可以壓低 */
const candCache = new Map();
function fixCandidates(a, lob = false) {
  const key = lob ? a + 10 : a, down = lob ? Math.floor(HIT.lobDown * a / 2.5 + 1e-9) * 2.5 : 0;
  const cut = lob ? Math.min(0.6, HIT.lobCut * a) : HIT.fixCut * a, boost = (lob ? HIT.lobBoost : HIT.fixBoost) * a;
  let list = candCache.get(key);
  if (list) return list;
  const scales = [1];
  for (let c = 0.05; c <= cut + 1e-9; c += 0.05) scales.push(1 - c);
  for (let b = 0.1; b <= boost + 1e-9; b += 0.1) scales.push(1 + b);
  list = [];
  for (const scale of scales)
    for (let dEl = -down; dEl <= HIT.fixEl * a + HIT.steepEl - HIT.elMin + 1e-9; dEl += 2.5)     // 最後那一段只有壓太陡的高手球用得到
      if (dEl || scale !== 1) list.push({ dEl, scale, cost: Math.abs(dEl) / 25 + Math.abs(Math.log(scale)) / 0.35 });
  list.sort((x, y) => x.cost - y.cost);
  candCache.set(key, list);
  return list;
}

/* 球往哪個仰角飛、揮速有多少傳給球。
 * 低手、平抽：拍線只能沿拍面的法線推球，沿著拍面擦過去的部分只靠摩擦帶一點，所以拍面朝哪、球就往哪飛；
 *   拍子側著掃過去時力道打折。以前只看拍頭往哪裡走，12/22 第三組混合球有 7 顆低球拍面朝上 24～61°，
 *   拍子卻是平平往前掃，球就平平飛出去掛網。
 * 高手（拍頭高過手）：維持揮動方向。那裡的拍面跟揮動方向本來就一致（107 拍只有 3 拍出界），
 *   改看拍面只會讓轉腕稍慢的殺球變成往上飄。
 * headVel、face 是揮最快那一刻的 [拍桿, 法線, 橫向] 速度分量與法線；鍵盤和電腦沒有這兩個，維持揮動方向。
 * 左右方向不看拍面：方位靠陀螺儀積分，會漂。ball：來球速度。 */
export function faceLaunch(sw, ball = null) {
  const up = sw.dir[2], hv = sw.headVel, n = sw.face;
  if (!hv || !n) return { up, drive: 1 };
  // 球碰到哪一面：看拍頭相對來球往哪邊動（拍子幾乎是側著掃時，是來球自己撞上拍面）
  const head = Math.max(1, (sw.effectivePeak ?? 1000) * DEG * HIT.armLen);
  const meet = hv[1] - (ball ? ball[0] * n[0] + ball[1] * n[1] + ball[2] * n[2] : 0) / head;
  const side = meet < 0 ? -1 : 1, face = side * n[1], push = side * hv[1];
  const square = Math.max(0, push), slide = Math.sqrt(Math.max(0, 1 - push * push));
  const grip = Math.min(HIT.faceGrip * square, slide), drive = Math.hypot(square, grip);
  const out = drive < 1e-3 ? { up: face, drive: 0 }
    : { up: (square * face + grip * (up - push * face) / (slide || 1)) / drive, drive: Math.min(1, drive) };
  const high = clamp(((sw.headY ?? 0) - HIT.faceBelow[0]) / (HIT.faceBelow[1] - HIT.faceBelow[0]), 0, 1);
  return { up: clamp(out.up + (up - out.up) * high, -1, 1), drive: out.drive + (1 - out.drive) * high };
}

/* 這一拍有多像挑球：0 = 不是，1 = 拍頭比手低、球往上飛（up 是出球方向的鉛直分量）。鍵盤和電腦沒有拍面，不算 */
export function lobShare(sw, up) {
  if (!sw.headVel || !sw.face) return 0;
  const low = 1 - clamp(((sw.headY ?? 0) - HIT.faceBelow[0]) / (HIT.faceBelow[1] - HIT.faceBelow[0]), 0, 1);
  return low * clamp((up - HIT.lobUp[0]) / (HIT.lobUp[1] - HIT.lobUp[0]), 0, 1);
}

export function physicsHit(p0, s, sw, quality, ball) {
  const a = clamp(sw.assist ?? HIT.defaultAssist, 0, 1);
  const [f, r, u] = sw.dir, launch = faceLaunch(sw, ball), lob = lobShare(sw, launch.up);
  const power = clamp(sw.power * (1 + (HIT.lobGain - 1) * lob), 0, 1), top = HIT.speedMax + (HIT.lobMax - HIT.speedMax) * lob;
  const mend = (share) => share + (1 - share) * Math.min(1, HIT.lobSlice * a) * lob;
  const [soft, firm] = HIT.lobPower, [near, far] = HIT.lobDepth;
  const goal = lob * (near + (far - near) * clamp((power - soft) / (firm - soft), 0, 1));     // 挑球想送到多深；不是挑球就是 0
  // 偏心程度只影響球速，方便用相同輸入重現一拍。
  let el = clamp(Math.asin(clamp(launch.up, -1, 1)), HIT.elMin * DEG, HIT.elMax * DEG);
  let az = clamp(clamp(Math.atan2(r, f), -Math.PI / 2, Math.PI / 2) * HIT.azGain, -HIT.azMax * DEG, HIT.azMax * DEG);
  // 沒打在甜蜜點（時機或位置差一點）：球速打折
  let speed = (HIT.speedMin + (top - HIT.speedMin) * power * mend(launch.drive)) *
    mend(HIT.mishitSpeed + (1 - HIT.mishitSpeed) * quality);
  const raw = { el: el / DEG, az: az / DEG, speed };

  const fly = () => predict(p0, launchVel(el, az, speed, s));
  const clears = (pr) => pr.netY !== null && pr.netY >= COURT.netH + 0.06;
  let pr = fly();

  // 1. 過網、不出底線，挑球還要夠深（goal）：在容許範圍內找「改動最小」的（角度、速度倍率）組合。
  //    挑不到那麼深就用最深的那一組；沒有一組進得了場就維持原樣（掛網 / 沒過網 / 出界）。
  const depthOf = (pr) => clears(pr) ? Math.abs(pr.land[2]) : 0;
  // 高手球壓太陡，輔助可以多抬幾度（見 HIT.steepEl）。最陡就壓到剛好過網，所以殺球還是殺球
  const high = clamp(((sw.headY ?? 0) - HIT.faceBelow[0]) / (HIT.faceBelow[1] - HIT.faceBelow[0]), 0, 1);
  const lift = HIT.fixEl * a + high * Math.max(0, HIT.steepEl - raw.el) + 1e-9;
  const fixDepth = () => {
    const el0 = el, sp0 = speed, d0 = depthOf(pr), fine = d0 > 0 && d0 <= COURT.halfLen - 0.05;
    if (fine && d0 >= goal) return;
    let best = fine ? { el, speed, pr, d: d0 } : null;
    for (const c of fixCandidates(a, goal > 0)) {
      if (c.dEl > lift) continue;
      el = el0 + c.dEl * DEG;
      speed = sp0 * c.scale;
      if (el > HIT.elMax * DEG || c.dEl < 0 && el < HIT.lobFlat * DEG) continue;
      pr = fly();
      const d = depthOf(pr);
      if (!d || d > COURT.halfLen - 0.2) continue;
      if (d >= goal) return;
      if (!best || d > best.d) best = { el, speed, pr, d };
    }
    if (best) ({ el, speed, pr } = best);
    else { el = el0; speed = sp0; pr = fly(); }
  };
  if (a > 0) fixDepth();

  // 2. 出邊線：在容許範圍內把方向轉回場內（轉回來之後飛行距離會變，所以再檢查一次深度）
  if (a > 0 && clears(pr) && Math.abs(pr.land[0]) > COURT.halfWid - 0.05) {
    const az0 = az, toward = -Math.sign(pr.land[0]) * s;   // 讓落點 x 往中間移動的偏角方向
    let fixed = false;
    for (let d = 2; d <= HIT.fixAz * a; d += 2) {
      az = az0 + toward * d * DEG;
      pr = fly();
      if (Math.abs(pr.land[0]) <= COURT.halfWid - 0.2) { fixed = true; break; }
    }
    if (fixed) fixDepth(); else { az = az0; pr = fly(); }
  }

  // 依實際飛行結果取名字（只用來顯示）
  const h = p0[1], depth = Math.abs(pr.land[2]);
  let apex = h;
  for (const pt of pr.path) if (pt.y > apex) apex = pt.y;
  let shot;
  // 同時看原始揮法和實際出球，避免水平重拍、低手或輔助加速被標為殺球。
  const overhead = (sw.overhead ?? (sw.headY === undefined || sw.headY > 0.5)) ||
    (sw.stroke === 1 && sw.headY >= 0 && u < -.35);
  if (overhead && h >= 1.85 && raw.el <= -3 && el < 0 && sw.power >= 0.55 && speed >= 30) shot = 'smash';
  else if (clears(pr) && depth < 2.6) shot = h > SMASH_MIN_Y ? 'drop' : 'net';
  else if (apex > 4.2 || el > 30 * DEG) shot = h < 1.25 ? 'lift' : 'clear';
  else shot = 'drive';
  return { vel: launchVel(el, az, speed, s), pr, shot, raw, final: { el: el / DEG, az: az / DEG, speed }, drive: launch.drive };
}

export class Game {
  constructor(opts = {}) {
    this.pointsToWin = opts.pointsToWin ?? 11;
    this.rng = opts.rng ?? Math.random;
    this.ai = [false, false];
    this.duel = false;               // 兩個真人對打（main.js 在雙人模式設成 true）：發球一律發高遠球，見 tryHit
    this.aiSkill = opts.aiSkill ?? 0.75;
    this.events = [];                // 給畫面 / 音效用：{type, ...}
    this.stanceBias = [0, 0];        // 真人揮拍時拍心比跑位預期偏右多少（場景 x，公尺），見 learnStance
    // 真人還沒準備好（板子連著但校正沒做完，揮拍不會算）：對手 / 發球機先不發球，main.js 每格更新。
    // 12/22 混合球：重新整理頁面後校正停在步驟 2，發球機照發，前 8 顆揮了都沒反應。
    // 雙人時對手是真人，一樣要等（foeNotReady），不然他一直發、一直得分
    this.waiting = [false, false];
    this.feed = null;                // 發球機練習：null 或 FEEDS 的 key，見 feeder
    this.feedKind = null;            // 這一顆實際的球種（混合球時是 high / mid / low 之一，其他就是 feed）
    this.feedBag = [];               // 混合球還沒用掉的球種
    this.humanAssist = HIT.defaultAssist;   // 真人的輔助等級（先停在拍面要用手臂範圍；main.js 每格更新）
    // 擊球點跟著等球時的拍子高度選（見 PLAYER.readyHigh）。12/22 實驗：比賽分身沒有改善（平揮 14 → 14、低手 2 → 2），
    // 使用者等球時的拍子高度猜不到接下來的揮法（低手有一半是從舉高開始往下撈），預設關閉，只留給分身做實驗。
    this.readyIntercept = opts.readyIntercept ?? false;
    this.reset();
  }

  /* 發球機是電腦那一方；沒有電腦（雙人、或沒開練習）就是 -1 */
  get feeder() { return this.feed && FEEDS[this.feed] ? this.ai.indexOf(true) : -1; }

  reset() {
    this.score = [0, 0];
    this.server = 0;
    this.winner = null;
    this.time = 0;
    this.feedCount = 0;
    this.feedKind = null;
    this.feedBag = [];
    this.players = [0, 1].map((i) => ({
      x: 0, z: sideOf(i) * PLAYER.baseZ, tx: 0, tz: sideOf(i) * PLAYER.baseZ,
      pending: null, swingT: 0, contactY: 2.2, aiDelay: 0, serveFrom: 0, reactT: 0, next: null, miss: null, late: 0,
    }));
    this.shuttle = { p: [0, 1, 0], v: [0, 0, 0] };
    this.startServe();
  }

  emit(type, data = {}) {
    // 確定揮空（不是很輕的引拍）就放開停在拍面的球
    if (type === 'whiff' && this.hold?.i === data.player && !data.quiet) this.hold = null;
    // 真人揮空的這一球本來就會出界（或剛落在界外，還在等落地前的揮拍）：告訴畫面（main.js 顯示「出界球」）。
    // 12/23 雙人：7 球飛出底線 1.3～3.6 m，接球的人揮了，畫面沒有任何反應，以為是沒偵測到
    const out = type === 'whiff' && this.phase === 'rally' && !this.ai[data.player] &&
      this.lastHitter !== data.player && goingOut(this.shuttle);
    this.events.push(out ? { type, t: this.time, ...data, out } : { type, t: this.time, ...data });
  }
  drainEvents() { const e = this.events; this.events = []; return e; }

  /* again：重發一次同一球（annul），從 ballStart 接著 */
  startServe(again = null) {
    this.phase = 'serve';
    this.landedAt = null;
    this.hold = this.touched = null;
    this.lastHitter = null;
    this.hitCount = 0;
    this.phaseT = 0;
    this.hist = [];
    const feeder = this.feeder;
    if (feeder >= 0) this.server = feeder;          // 練習時永遠是發球機發
    const ball = this.nextBall = again ? again.ball : feeder >= 0 ? this.drawFeed() : null;
    if (again) this.feedKind = again.feedKind;
    this.ballStart = { score: [...this.score], server: this.server, feedCount: this.feedCount, ball, feedKind: this.feedKind };
    for (let i = 0; i < 2; i++) {
      const pl = this.players[i], s = sideOf(i);
      // 依發球方分數站位：偶數右邊、奇數左邊（從自己的角度）；練習時兩邊都站中線
      const right = this.score[this.server] % 2 === 0;
      const xs = feeder >= 0 ? 0 : (right ? 1 : -1) * s * 1.2;
      pl.tx = xs;                                   // 兩人都站自己的右（左）半場，正好在對角
      pl.tz = s * (i === this.server ? ball?.z ?? 2.6 : PLAYER.receiveZ);
      pl.pending = null;
      pl.next = null;
      pl.intercept = null;
      pl.lastHit = null;
      pl.armSwing = null;
      pl.serveReady = false;
      pl.stillSince = null;
      pl.aiDelay = 0.9 + this.rng() * 0.8 + (ball?.warn ?? 0) * 0.5;
      // 練習的第一顆：玩家剛按完滑鼠或板子上的按鈕，手還沒回到準備姿勢
      if (feeder >= 0 && !this.feedCount || again) pl.aiDelay = Math.max(pl.aiDelay, PLAYER.settleSec);
      pl.shotPlan = pl.miss = pl.letGo = null;
      pl.smashMiss = null;
      pl.back = false;
    }
    this.emit('serve', { server: this.server });
  }

  /* 第 i 位真人的球拍斷線了（已經 silent 秒沒有資料）：還在打的這一球、或斷線之後才判他失分的這一球不算，
   * 分數、發球權、發球機送到第幾顆都回到這一球之前，再發一次同樣的球。回傳有沒有取消。 */
  annul(i, silent = 0) {
    const b = this.ballStart;
    const after = this.phase === 'point' && this.phaseT < silent && this.server !== i;
    if (!b || !(this.phase === 'rally' || after)) return false;
    Object.assign(this, { score: [...b.score], server: b.server, feedCount: b.feedCount, winner: null, netTouched: false });
    this.startServe(b);
    return true;
  }

  /* 暫停之後繼續，第 i 位玩家剛回來：對方等一下再發球（電腦看 aiDelay，真人看 serveFrom） */
  settle(i) {
    const foe = this.players[1 - i];
    foe.aiDelay = Math.max(foe.aiDelay, PLAYER.settleSec);
    foe.serveFrom = this.time + PLAYER.settleSec;
  }

  /* 輪到第 i 位玩家發球，但接球的真人還沒準備好：正在校正，或剛校正完、剛接回來。校正完之前揮拍都不算，這時發球等於送分 */
  foeNotReady(i) {
    return this.phase === 'serve' && this.server === i && (this.waiting[1 - i] || this.time < this.players[i].serveFrom);
  }

  // Require a fresh, steady pose at the start of a human serve. Once armed,
  // moving into the serve must not disarm it again.
  prepareServe(i, live, still) {
    const pl = this.players[i];
    if (this.waiting[1 - i]) pl.serveFrom = this.time + PLAYER.settleSec;      // 對方校正完再等一下才能發，跟電腦一樣（stepAI）
    if (!live || this.phase !== 'serve' || this.server !== i || this.foeNotReady(i)) {
      pl.serveReady = false;
      pl.stillSince = null;
    } else if (!pl.serveReady) {
      if (!still) pl.stillSince = null;
      else pl.stillSince ??= this.time;
      if (pl.stillSince !== null && this.time - pl.stillSince >= .18)
        pl.serveReady = true;
    }
  }

  boardRejection(i, sw) {
    if (this.phase !== 'serve' && this.phase !== 'rally') return 'betweenPoints';
    if (sw.age > .40) return 'stale';
    if (this.phase === 'serve') {
      if (i !== this.server) return 'otherServe';
      if (this.foeNotReady(i)) return 'foeNotReady';
      if (!this.players[i].serveReady || this.phaseT < sw.age + .18) return 'notReady';
    } else if (this.lastHitter === i) return 'alreadyHit';
    const on = this.stopped, touching = on?.i === i && !on.block;      // 球已經停在拍面上：這一下就是碰到它的那一下，不是擺拍
    // 球在左邊，拍子只是移過去準備反手，還沒往前（input.js）。接殺本來就只要擺好，連續幾下都不算揮拍
    if (this.phase === 'rally' && this.players[i].leftBall && !touching && (sw.prepare || sw.aside && this.blockable(i))) return this.dropped(i, sw, 'prepare');
    if (!touching && !sw.stroke && sw.effectivePeak < 500 && sw.accG < 2) return this.dropped(i, sw, 'adjustment');
    return null;
  }

  /* 不算數的揮拍先記著（連著幾下就記最用力的）：球停在拍面的話，照它的方向和力道打出去（touch） */
  dropped(i, sw, why) {
    const pl = this.players[i], t = this.time - (sw.age || 0), last = pl.moved;
    if (!last || t - last.t > HIT.touchSec || (sw.effectivePeak ?? 0) >= (last.sw.effectivePeak ?? 0)) pl.moved = { sw, t };
    return why;
  }

  /* 玩家揮拍。swing = {power 0..1, up -1..1（往上/往下揮）, side -1..1（往自己的右/左）} */
  swing(i, swing) {
    if (swing.timing && this.boardRejection(i, swing)) return;
    if (this.phase !== 'serve' && this.phase !== 'rally') return;
    if (this.landedAt !== null && (i === this.lastHitter || !swing.pose ||
        !(swing.age > 0) || this.time - swing.age >= this.landedAt)) return;
    if (swing.twistOnly) return;                    // 調整握拍，不影響正在等待接觸的揮拍
    this.learnStance(i, swing);
    if (swing.trace) swing = { ...swing, peakTime: this.time - (swing.age || 0) };
    const pl = this.players[i], sh = this.shuttle, s = sideOf(i);
    pl.swingT = 0.28;                               // 揮拍動畫
    pl.armSwing = swing;
    this.emit('swing', { player: i });

    // 真人常常「引拍先被偵測到、緊接著才是真正的揮拍」：如果剛剛那一下已經碰到球，
    // 而這一下明顯更用力，就以這一下為準重新擊球（球還在自己這邊才行）。
    const lh = pl.lastHit;
    if (!swing.pose && swing.dir && lh && !lh.replaced && !this.netTouched && lh.power < 0.35 && this.phase === 'rally' && this.lastHitter === i &&
        this.time - (swing.age || 0) >= lh.t &&
        this.time - (swing.age || 0) - lh.t <= HIT.rehitWindow && swing.power > lh.power + 0.1 &&
        sh.p[2] * s > 0.05 && sh.p[1] > 0.15) {
      this.tryHit(i, swing, lh);
      return;
    }
    // 板子對比較弱的揮拍會晚 0.1 秒多才送出（等著看後面有沒有真正的揮拍），事件裡附了 age。
    // 所以先看「揮拍真正發生的那一刻」球在不在球拍上；在的話就從那個位置把球打出去，再快轉到現在。
    const timing = swing.dir && contactParams(swing.assist, !!swing.pose);
    let ttl = timing ? timing.early : swing.buffer ?? PLAYER.swingBuffer;
    const age = swing.age ?? 0;
    const late = swing.pose && !this.netTouched ? timing.late : 0;
    // 有板子姿態：在「峰值前 late 秒 ～ 峰值後 early 秒」裡找球離拍心最近（橢球度量）的那一刻擊球。
    // 球還在靠近、時間窗還沒結束，就先等（pending），等球開始遠離或時間到再決定，擊球點才會在拍心附近。
    if (swing.dir && swing.pose && this.phase === 'rally' && (age > 0 || this.hist.length)) {
      if (this.lastHitter === i) return;
      const start = this.time - age;
      const snap = this.snapshotAt(start);
      if (!snap) return; // 超過歷史範圍，或揮拍時來球尚未打出
      this.resolvePoseSwing(i, { ...swing, lo: Math.max(this.hist[0].t, start - late), end: start + ttl, timing,
        why: this.whiffReason(i, swing, snap), whiff: this.whiffEvent(i, swing, snap) }, true);
      return;
    }
    if (swing.dir && (age > 0 || (late && this.hist.length)) && this.phase === 'rally') {
      if (this.lastHitter === i) return;
      const start = this.time - age;
      const snap = this.snapshotAt(start);
      if (!snap) return; // 超過歷史範圍，或揮拍時來球尚未打出
      if (this.tryHit(i, swing, null, snap)) return;
      if (this.tryShownContact(i,swing,start,timing)) return;
      // 感測器回報的是速度峰值，拍面可能剛掃過球。僅回看這次來球，先查離峰值最近的畫格。
      if (late > 0) {
        const limit = Math.max(this.hist[0].t, start - late);
        let newer = snap;
        for (let k = this.hist.length - 1; k >= 0 && newer.t > limit; k--) {
          const h = this.hist[k];
          if (h.t >= newer.t) continue;
          const older = h.t < limit ? this.snapshotAt(limit) : h;
          if (this.tryPoseWindow(i, swing, older, newer.t, newer.players)) return;
          newer = older;
        }
      }
      const end = Math.min(this.landedAt ?? this.time, start + ttl);
      let previous = snap;
      for (const h of this.hist) {
        if (h.t <= start || h.t >= end) continue;
        if (swing.pose && this.tryPoseWindow(i,swing,previous,h.t,h.players)) return;
        if (this.tryHit(i,swing,null,h)) return;
        previous = h;
      }
      const last = this.snapshotAt(end);
      if (swing.pose && last && this.tryPoseWindow(i, swing, previous, end, last.players)) return;
      if (last && this.tryHit(i, swing, null, last)) return;
      ttl -= age;
      if (ttl <= 0 || this.landedAt !== null) {
        this.emit('whiff', this.whiffEvent(i, swing, snap));
        return;
      }
    }
    if (this.tryHit(i, swing)) return;
    if (this.phase !== 'rally' || this.lastHitter === i) return;
    // 沒打到：提早揮的話，在容許時間內球進到範圍仍算打到；時間到了還是沒打到就是揮空
    pl.pending = { ...swing, ttl, why: swing.dir ? this.whiffReason(i, swing) : null,
      whiff: swing.dir ? this.whiffEvent(i, swing) : null };
  }

  // An incoming shuttle may have visibly crossed the racket just before a
  // delayed H arrived. Check only frames in this rally and this swing's
  // short contact window. No swing, no assist or no live pose => no fallback.
  tryShownContact(i, sw, peak, timing) {
    if (!sw.timing || !sw.pose || !sw.assist || this.netTouched) return false;
    let best = null, bestOff = Infinity;
    for (const frame of this.hist) {
      const pose = frame.shown?.[i], dt = frame.t - peak;
      if (!pose || dt < -Math.min(.10,timing.late) || dt > Math.min(.08,timing.early) ||
          (this.landedAt !== null && frame.t >= this.landedAt)) continue;
      const candidate = {...sw, pose, trace:null, shown:true};
      const d = this.canHit(i,candidate,frame);
      if (d !== null && this.lastOff < bestOff) {
        best = {frame,candidate};
        bestOff = this.lastOff;
      }
    }
    return !!best && this.tryHit(i,best.candidate,null,best.frame);
  }

  /* 在同一拍內重建 t 時的球和跑位。兩個畫格之間也能判定。 */
  snapshotAt(t) {
    let prev = null;
    for (const h of this.hist) {
      if (Math.abs(h.t - t) < 1e-6) return h;
      if (h.t > t) {
        if (!prev) return null;
        const f = (t - prev.t) / (h.t - prev.t);
        const mix = (a,b) => a + (b-a)*f;
        const p = [...prev.p], v = [...prev.v];
        for (let dt = t - prev.t; dt > 1e-8; dt -= SUBSTEP)
          stepShuttle(p, v, Math.min(SUBSTEP, dt));
        return { t, p, v, players: prev.players.map((pl,i) => ({
          x: mix(pl.x,h.players[i].x), z: mix(pl.z,h.players[i].z),
        })) };
      }
      prev = h;
    }
    return prev;
  }

  rememberPositions(displayed = false) {
    this.hist.push({ t: this.time, p: [...this.shuttle.p], v: [...this.shuttle.v],
      shown: displayed ? this.racketPoses?.map(p=>p && ({dir:[...p.dir],normal:[...p.normal],gyro:p.gyro})) : null,
      players: this.players.map(({x,z}) => ({x,z})) });
  }

  /* 畫面用：真人的球拍要往哪裡補（場景座標，公尺），讓打到的那一刻球就在拍面上，跟電腦一樣。
   * IMU 量不到手的位置，判定時假設手臂 / 跨一步會把拍心送到範圍內的球那裡（reachCoordinates），
   * 畫面就照同一個假設畫：
   *   剛打到：維持接觸那一刻補的量（lastHit.reach），0.2 秒後慢慢放掉；
   *   揮拍中（角速度過門檻）而且來球在範圍內：手臂搆得到就跟著球；更遠就先往球跨，越近跨得越多，不會突然跳；
   *   其他時候不補，拍子就在板子量到的位置。 */
  reachShift(i, pose, assist = HIT.defaultAssist) {
    const pl = this.players[i], hit = pl.lastHit;
    const age = hit ? this.time - hit.t : Infinity;
    if (hit?.reach && age >= 0 && age < 0.4) {
      const k = age < 0.2 ? 1 : 1 - (age - 0.2) / 0.2;
      return hit.reach.map((v) => v * k);
    }
    if (!pose) return [0, 0, 0];
    if (this.stopped?.i === i) return this.stopped.p.map((v, k) => v - humanCenter(i, pl, pose.dir)[k]);   // 拍面跟著停住的球
    if (this.phase !== 'rally' || this.lastHitter === i || this.netTouched || this.landedAt !== null)
      return [0, 0, 0];
    const active = pose.gyro >= 0 ? clamp((pose.gyro - HIT.activeDps + 150) / 150, 0, 1) : 0;
    if (!active || pl.aside) return [0, 0, 0];
    const center = humanCenter(i, pl, pose.dir);
    const delta = this.shuttle.p.map((v, k) => v - center[k]);
    const [off, arm] = [true, false].map((step) => Math.hypot(...reachCoordinates(delta, assist, pose.dir[1], this.raised(i), step)));
    const edge = clamp((1.25 - off) / 0.25, 0, 1) * clamp((2.5 - arm) / 1.5, 0, 1);
    return delta.map((v) => v * active * edge);
  }

  /* 有姿態的揮拍：在時間窗 [lo, end] 裡、比賽已經走到而且姿態已經量到（trace.known）的時刻，找球離拍心最近的點。
   * 球還在靠近、時間窗還沒走完、或姿態資料還沒到，就先等（pending），之後每一格重掃。
   * 只掃量到的時刻：之後的姿態 trace 只是撐著最後一筆（12/23 分身：峰值後 21 ms 的點用撐著的姿態算 0.94，
   * 資料到了是 1.31，先記成候選、之後又打不到，變成揮空）。first：剛收到 H，沒有候選時先試畫面姿態。 */
  resolvePoseSwing(i, sw, first = false) {
    const pl = this.players[i];
    const known = sw.trace?.known && Number.isFinite(sw.peakTime) ? sw.peakTime + sw.trace.known() / 1000 : Infinity;
    const reached = Math.min(this.landedAt ?? this.time, sw.end);
    const hi = Math.min(reached, known);
    const scan = hi >= sw.lo ? this.scanContact(i, sw, sw.lo, hi) : { best: null, closing: true };
    const open = (this.landedAt === null && this.time < sw.end - 1e-9) ||
      (hi < reached - 1e-9 && this.time < reached + HIT.dataWait);
    pl.pending = null;
    if (scan.best && !(open && scan.closing)) return this.tryHit(i, scan.best.sw, null, scan.best.snap);
    if (first && !scan.best && this.tryShownContact(i, sw, sw.peakTime ?? this.time - (sw.age ?? 0), sw.timing)) return true;
    if (open) { pl.pending = sw; return false; }
    if (scan.best) return this.tryHit(i, scan.best.sw, null, scan.best.snap);
    if (this.hold?.i === i && this.hold.block) return this.releaseHold(true);   // 揮拍的時機不對，但球確實撞在拍子上
    this.dropped(i, sw, 'whiff');
    if (!sw.whiff.quiet && this.touch(i)) return true;       // 球就停在拍面上，不能說揮空。很輕的引拍再等一下真正的揮拍
    this.emit('whiff', sw.whiff);
    return false;
  }

  /* 先停在拍面：這一格（from → 現在）球有沒有經過「正在揮的拍子」手臂範圍內的最近點。
   * 用的是最新姿態（Q，52 Hz）和它的角速度，不等 H 封包；經過了就把畫面上的球停在最近點（this.hold），
   * 打到的判定還是等 H（swing）。球還在靠近就下一格再看。 */
  predictContact(i, from) {
    const pl = this.players[i], pose = this.racketPoses?.[i];
    if (this.ai[i] || this.stopped || !pose || !(pose.gyro >= HIT.activeDps) || pl.aside && !this.blockable(i) ||
        this.phase !== 'rally' || this.lastHitter === i || this.netTouched) return;
    const assist = clamp(this.humanAssist ?? HIT.defaultAssist, 0, 1);
    // 球相對拍心的運動：上一格用上一格畫的姿態（拍子一格就轉 20～30 cm，不能都用現在的拍心）
    const center = humanCenter(i, pl, pose.dir), prev = from.shown?.[i];
    const before = prev ? humanCenter(i, from.players[i], prev.dir) : center;
    const a = reachCoordinates(from.p.map((v, k) => v - before[k]), assist, (prev ?? pose).dir[1], this.raised(i));
    const b = reachCoordinates(this.shuttle.p.map((v, k) => v - center[k]), assist, pose.dir[1], this.raised(i));
    const D = b.map((v, k) => v - a[k]), dd = D[0] ** 2 + D[1] ** 2 + D[2] ** 2;
    const u = dd > 0 ? clamp(-(a[0] * D[0] + a[1] * D[1] + a[2] * D[2]) / dd, 0, 1) : 1;
    if (u >= 1) return;                                     // 還在靠近
    const off = Math.hypot(...a.map((v, k) => v + u * D[k]));
    const [lo, hi] = HIT.holdOff;
    if (off > lo + (hi - lo) * Math.min(1, assist / 0.6)) return;
    const t = from.t + u * (this.time - from.t), s = sideOf(i), turn = prev && pose.dir.map((v, k) => v - prev.dir[k]);
    this.touched = null;
    this.hold = { i, t, p: from.p.map((v, k) => v + u * (this.shuttle.p[k] - v)), off, v: [...this.shuttle.v], pose,
      players: this.players.map(({ x, z }) => ({ x, z })),
      dir: turn && Math.hypot(...turn) > 1e-4 ? unit([-turn[2] * s, turn[0] * s, turn[1]]) : [1, 0, 0] };   // 拍頭往哪裡動 [往前, 往右, 往上]
    // 殺球：揮拍不算數（或只是在移動拍子）也會擋回去，不能讓球穿過拍子
    if (this.blockable(i) && Math.abs(pose.normal[2]) >= HIT.blockFace) this.hold.block = { ...this.hold, v: [...this.shuttle.v], pose };
    this.emit('hold', { player: i, off: +off.toFixed(2), gyro: Math.round(pose.gyro), pos: [...this.hold.p] });
  }

  /* 這一格拍子是不是只往玩家的左邊移（準備反手，見 movesAside） */
  movingAside(i, from) {
    const pose = this.racketPoses?.[i], prev = from?.shown?.[i];
    if (this.ai[i] || !this.players[i].leftBall || !pose || !prev) return false;
    const s = sideOf(i), d = pose.dir.map((x, k) => x - prev.dir[k]);
    if (Math.hypot(...d) < 1e-4) return false;
    return movesAside([-d[2] * s, d[0] * s, d[1]]);
  }

  /* 朝第 i 位玩家飛來的這顆球，擋著就能彈回去嗎：對手的殺球，或同樣快的球 */
  blockable(i) {
    return !this.ai[i] && this.phase === 'rally' && this.lastHitter === 1 - i && !this.netTouched &&
      (this.players[1 - i].lastHit?.shot === 'smash' || this.shuttle.v[2] * sideOf(i) >= HIT.blockSpeed);
  }

  /* 擋網（接殺）：這一格球有沒有撞上拍子。拍子幾乎不動就馬上彈回去；拍子在動（可能正在揮）就先停在拍面等 H，
   * 揮拍算數就照揮拍打，沒有就還是擋回去（releaseHold）。沒撞上就記下原因（smashMiss），落地後提示玩家。 */
  tryBlock(i, from) {
    const pl = this.players[i], pose = this.racketPoses?.[i];
    if (this.hold || !pose?.normal || !this.blockable(i)) return false;
    const at = this.blockContact(i, from, pose);
    if (!at) return false;
    if (at.why) { if (!pl.smashMiss || at.off < pl.smashMiss.off) pl.smashMiss = at; return false; }
    if (!pl.pending && pose.gyro < HIT.blockStill) return this.block(i, at);
    this.hold = { i, t: at.t, p: at.p, off: at.off, block: at };
    this.emit('hold', { player: i, off: +at.off.toFixed(2), gyro: Math.round(pose.gyro), pos: [...at.p] });
    return true;
  }

  /* 球在這一格裡離拍心最近的點（只算手臂搆得到的範圍，擋網沒有跨那一步）；還在靠近就回傳 null。擋不到時 why 說明原因：
   * face 拍面沒朝前，high 拍子太高，low 太低，left / right 球在拍子的左 / 右邊（玩家自己的左右）。 */
  blockContact(i, from, pose) {
    const pl = this.players[i], s = sideOf(i), sh = this.shuttle, assist = clamp(this.humanAssist, 0, 1), size = reachSize(assist, false);
    const c1 = humanCenter(i, pl, pose.dir), c0 = humanCenter(i, from.players[i], pose.dir);
    // 手放低：拍心可以從模型的高度降到「手在 blockHand、拍子照量到的角度」那麼低
    const [t0, t1] = HIT.blockTilt, low = clamp((t1 - pose.dir[1]) / (t1 - t0), 0, 1);
    const drop = low * Math.max(0, c1[1] - HIT.blockHand - RACKET.stringCenter * RACKET.scale * pose.dir[1]);
    const local = (ball, c) => {
      const d = ball.map((v, k) => v - c[k]), dy = d[1] < 0 ? Math.min(0, d[1] + drop) : d[1];
      return [d[0] / size.lat, dy / reachUp(assist, pose.dir[1], d[1], this.raised(i)), d[2] / size.depth];
    };
    const a = local(from.p, c0), b = local(sh.p, c1), D = b.map((v, k) => v - a[k]), dd = D.reduce((x, v) => x + v * v, 0);
    const u = dd > 0 ? clamp(-(a[0] * D[0] + a[1] * D[1] + a[2] * D[2]) / dd, 0, 1) : 1;
    if (u >= 1) return null;
    const q = a.map((v, k) => v + u * D[k]), off = Math.hypot(...q), p = from.p.map((v, k) => v + u * (sh.p[k] - v));
    const at = { t: from.t + u * (this.time - from.t), p, v: [...sh.v], off, pose };
    if (Math.abs(pose.normal[2]) < HIT.blockFace) at.why = 'face';
    else if (p[1] < 0.15) at.why = 'high';
    else if (off > 1) at.why = Math.abs(q[0]) >= Math.abs(q[1]) ? (q[0] * s < 0 ? 'left' : 'right') : q[1] < 0 ? 'high' : 'low';
    return at;
  }

  block(i, at) {
    const pl = this.players[i], s = sideOf(i), sh = this.shuttle;
    const r = blockLaunch(at.p, at.v, at.pose.normal, s, clamp(this.humanAssist, 0, 1)), speed = Math.hypot(...r.v);
    sh.p = [...at.p]; sh.v = [...r.v];
    const c = humanCenter(i, pl, at.pose.dir), delta = at.p.map((x, k) => x - c[k]), held = this.time - at.t > 1 / 30;
    Object.assign(this, { landedAt: null, lastHitter: i, netTouched: false, hold: null, touched: null });
    this.hitCount++;
    pl.pending = null; pl.intercept = null; pl.next = null; pl.smashMiss = null;
    pl.lastHit = { t: held ? this.time : at.t, pos: [...at.p], playerPos: { x: pl.x, z: pl.z }, power: 0.1, d: Math.hypot(delta[0], delta[2]),
      off: at.off, shot: 'block', serve: false, replaced: true, held, reach: delta };
    this.emit('hit', { player: i, shot: 'block', speed, quality: 1 - at.off ** 2 * 0.8, pos: [...at.p], power: 0.1, rehit: false, shown: false,
      backdated: 0, held, feed: null, launch: { raw: { el: r.raw.el, az: r.raw.az, speed: Math.hypot(...r.raw.v) }, final: { el: r.el, az: r.az, speed }, lag: 0, drive: 1 },
      contact: { cm: Math.round(Math.hypot(...delta) * 100), zone: '擋網', d: [delta[0] * s, delta[1], delta[2] * s].map((x) => Math.round(x * 100)) } });
    this.hist = [];
    this.rememberPositions();
    pl.tx = 0; pl.tz = s * PLAYER.baseZ;
    this.planIntercept(1 - i, r.pr, 0);
    return true;
  }

  /* 等真正的揮拍等到 touchSec 了（還有一拍正在等球的話，讓它先判定） */
  touchLate() {
    const h = this.touched;
    if (h && !this.players[h.i].pending && this.time >= h.t + HIT.touchSec && !this.touch(h.i)) this.touched = null;
  }

  /* 停在拍面上的球：正在等 H（hold），或等不到、再等一下真正的揮拍（touched）。畫面都畫在停住的位置 */
  get stopped() { return this.hold ?? this.touched; }

  /* 球停在拍面，卻沒有算數的揮拍：用碰到的那一下打出去，回傳有沒有打。方向和力道用前後 touchSec 內那一下揮拍量到的
   * （被當成擺拍、太輕、時間窗差一點的都算），沒有就用拍子當時的動作，很輕。本來就會出界的球不碰，讓它落地得分。 */
  touch(i) {
    const h = this.stopped, pl = this.players[i];
    if (h?.i !== i || h.block || this.phase !== 'rally' || this.lastHitter === i || this.netTouched || goingOut(h)) return false;
    const near = pl.moved && Math.abs(pl.moved.t - h.t) <= HIT.touchSec ? pl.moved.sw : null;
    const sw = near ?? { dir: h.dir, side: h.dir[1], power: clamp((h.pose.gyro - 350) / 1150, 0, 1), effectivePeak: h.pose.gyro, headY: h.pose.dir[1] };
    return this.tryHit(i, { ...sw, assist: sw.assist ?? this.humanAssist, pose: h.pose, trace: null, shown: true }, null,
      { t: h.t, p: h.p, v: h.v, players: h.players }, h);
  }

  /* 停在拍面的球等不到算數的揮拍：殺球就當成擋網彈回去，其他的再等一下真正的揮拍（touched）。now = true 是已經確定揮空，不用再等。 */
  releaseHold(now = false) {
    const h = this.hold;
    if (!h || !now && this.phase === 'rally' && this.time <= h.t + HIT.holdSec) return false;
    this.hold = null;
    if (!h.block && !goingOut(h)) this.touched = h;
    return !!h.block && this.phase === 'rally' && this.lastHitter !== h.i && this.block(h.i, h.block);
  }

  /* 在 from → end 這一段（240 Hz 飛行步長）裡，找球離拍心最近（手臂範圍的橢球度量）而且碰得到的時刻。
   * 每一小步用線段求最近點：球快到一步就穿過拍心時，兩端都可能在範圍外。
   * 回傳 { best: {snap, off, sw} 或 null, closing: 到 end 時球還在靠近 }。 */
  scanInterval(i, sw, from, end, endPlayers) {
    const assist = clamp(sw.assist ?? HIT.defaultAssist, 0, 1), s = sideOf(i);
    const p = [...from.p], v = [...from.v];
    let t = from.t;
    const startPlayer = from.players[i], lastPlayer = endPlayers[i];
    const playerAt = time => {
      const f = end > from.t ? (time - from.t) / (end - from.t) : 1;
      return { x: startPlayer.x + f*(lastPlayer.x-startPlayer.x), z: startPlayer.z + f*(lastPlayer.z-startPlayer.z) };
    };
    const local = (ball, player, time) => {
      const pose = poseAt(sw,time);
      if (!poseActive(pose, sw)) return [1e3 * s, 1e3, 1e3 * s];   // 拍子沒在揮：這一段不可能打到（照玩家的方向放，兩邊才會算得一模一樣）
      const center = humanCenter(i, player, pose.dir, sw);
      return reachCoordinates(ball.map((n,k) => n-center[k]), assist, pose.dir[1], this.raised(i));
    };
    let a = local(p,startPlayer,t);
    let best = null, closing = false;
    while (t < end - 1e-8 && p[1] > 0) {
      const dt = Math.min(SUBSTEP,end-t), before = [...p];
      const crossing = stepShuttle(p,v,dt);
      const b = local(p,playerAt(t+dt),t+dt);
      const d = b.map((n,k) => n-a[k]);
      const dd = d.reduce((sum,n) => sum+n*n,0);
      const f = dd ? clamp(-d.reduce((sum,n,k) => sum+n*a[k],0)/dd,0,1) : 0;
      closing = Math.hypot(...b) < Math.hypot(...a);
      if (Math.hypot(...a.map((n,k) => n+f*d[k])) <= 1) {
        const at = t + f*dt;
        const players = [...from.players];
        players[i] = playerAt(at);
        const ball = before.map((n,k) => n+f*(p[k]-n));
        const snap = { t: at, p: ball, players };
        const candidate = sw.trace ? {...sw, pose:poseAt(sw,at)} : sw;
        if (this.canHit(i,candidate,snap) !== null && (!best || this.lastOff < best.off))
          best = { snap, off: this.lastOff, sw };
      }
      if (crossing?.hit) { closing = false; break; }
      a = b; t += dt;
    }
    return { best, closing };
  }

  /* 歷史紀錄裡 lo ～ hi 這段時間，逐段找最近的接觸點 */
  scanContact(i, sw, lo, hi) {
    let best = null, closing = false;
    // 時間窗到「現在」：最後一點用比賽當下的狀態（歷史紀錄的最後一格可能還沒有這一刻）
    const now = hi >= this.time - 1e-9;
    const live = () => ({ t: this.time, p: [...this.shuttle.p], v: [...this.shuttle.v],
      players: this.players.map(({ x, z }) => ({ x, z })) });
    // 只看某一刻：碰得到就是候選；球的速度朝拍心（橢球度量）就算還在靠近
    const point = (snap) => {
      const cand = sw.trace ? { ...sw, pose: poseAt(sw, snap.t) } : sw;
      if (this.canHit(i, cand, snap) !== null && (!best || this.lastOff < best.off)) best = { snap, off: this.lastOff, sw };
      const g = this.contactGeometry(i, cand, snap), size = reachSize(cand.assist ?? HIT.defaultAssist);
      const v = snap.v;
      return !!(g.delta && v) && g.delta[0] * v[0] / size.lat ** 2 + g.delta[1] * v[1] / reachUp(cand.assist, cand.pose?.dir[1], g.delta[1], this.raised(i)) ** 2 +
        g.delta[2] * v[2] / size.depth ** 2 < 0;
    };
    if (!(hi > lo)) {
      const snap = now ? live() : this.snapshotAt(hi);
      if (snap) closing = point(snap);
      return { best, closing };
    }
    let from = this.snapshotAt(lo);
    if (!from) return { best, closing };
    const consider = (to) => {
      const r = this.scanInterval(i, sw, from, to.t, to.players);
      if (r.best && (!best || r.best.off < best.off)) best = r.best;
      closing = r.closing;
    };
    for (const h of this.hist) {
      if (h.t <= from.t + 1e-9) continue;
      if (h.t >= hi - 1e-9) break;
      consider(h);
      from = h;
    }
    const last = this.snapshotAt(hi);
    if (last && last.t > from.t + 1e-9) consider(last);
    if (now) {
      const snap = live(), was = best;
      const approaching = point(snap);
      if (best !== was || !last) closing = approaching;
    }
    // 最好的點不在時間窗的尾端：球已經開始遠離
    if (best && best.snap.t < hi - SUBSTEP) closing = false;
    return { best, closing };
  }

  tryPoseWindow(i, sw, from, end, endPlayers) {
    const { best } = this.scanInterval(i, sw, from, end, endPlayers);
    return best !== null && this.tryHit(i, best.sw, null, best.snap);
  }

  /* 球往前飛 dt 秒（含掛網、落地判定） */
  advanceShuttle(dt) {
    const sh = this.shuttle;
    let t = dt;
    while (t > 1e-6 && this.phase === 'rally') {
      const h = Math.min(SUBSTEP, t);
      t -= h;
      const crossing = stepShuttle(sh.p, sh.v, h);
      if (crossing?.hit) {
        this.netTouched = true;
        this.emit('net', { pos: [crossing.x, crossing.y, 0] });
      }
      if (sh.p[1] <= 0) {
        const receiver = 1 - this.lastHitter;
        if (!this.netTouched && !this.ai[receiver] && this.racketPoses?.[receiver]) {
          // Freeze the incoming trajectory. A delayed packet may still refer
          // to contact above the floor, but no post-landing swing can score.
          this.landedAt = this.time - t;
          sh.v = [0,0,0];
        } else this.onLand();
        break;
      }
    }
  }

  /* 揮拍的那一刻球和球拍的相對位置。回傳 null 表示現在輪不到這個人打。
   * dH 水平距離、dY 球比拍頭高多少；reach / height 是容許範圍。
   * 有姿態的揮拍：off ≤ 1 就碰得到（跨一步算在內），arm 是同一個點、人不動時手臂要伸多長（1 = 剛好伸直）。 */
  contactGeometry(i, sw = null, snap = null) {
    const pl = snap ? snap.players[i] : this.players[i], sh = snap ?? this.shuttle;
    const human = !!(sw && sw.dir);
    const cp = human ? contactParams(sw.assist) : { reach: PLAYER.reach, height: Infinity };
    if (sw?.pose) {
      const center = humanCenter(i, pl, sw.pose.dir, sw);
      const delta = sh.p.map((p,k) => p - center[k]);
      const far = (step) => Math.hypot(...reachCoordinates(delta, clamp(sw.assist ?? HIT.defaultAssist, 0, 1), sw.pose.dir[1], this.raised(i), step));
      const off = poseActive(sw.pose, sw) ? far(true) : Infinity;   // 拍子沒在揮就打不到
      return { dH: Math.hypot(delta[0],delta[2]), dY: delta[1], off, arm: far(false), center, delta, ...cp };
    }
    const dH = Math.hypot(sh.p[0] - pl.x, sh.p[2] - pl.z);
    const dY = human && sw.headY !== undefined ? sh.p[1] - (HIT.shoulderY + HIT.armLen * sw.headY) : 0;
    return { dH, dY, reach: cp.reach, height: cp.height };
  }

  /* 揮空事件：提示原因，加上峰值那一刻球與拍心的位置，事後才查得出是時機、高度還是站位。
   * 很輕的動作多半是引拍，標成 quiet：照樣記錄，但畫面不跳「揮空・太早」誤導玩家。 */
  whiffEvent(i, sw, snap = null) {
    const why = this.whiffReason(i, sw, snap);
    const ev = { player: i, why, quiet: !(sw.power >= HIT.hintMinPower) };
    if (!sw.pose || why === null) return ev;
    const sh = snap ?? this.shuttle, pl = snap ? snap.players[i] : this.players[i];
    const r2 = (v) => +v.toFixed(2);
    const center = humanCenter(i, pl, sw.pose.dir, sw);
    const g = this.contactGeometry(i, sw, snap);
    const shaft = (pose) => r2(Math.asin(clamp(pose.dir[1], -1, 1)) / DEG);
    ev.diag = { ball: sh.p.map(r2), vel: sh.v.map(r2), player: [r2(pl.x), r2(pl.z)], center: center.map(r2),
      off: r2(g.off ?? 0), stanceBias: r2(this.stanceBias[i]), shaftPeak: shaft(sw.pose),
      shaftEarly: sw.trace && Number.isFinite(sw.peakTime) ? shaft(poseAt(sw, sw.peakTime - 0.06)) : null };
    return ev;
  }

  /* 真人揮空的原因，用來提示玩家：'early' 太早、'late' 太晚；輪不到他打時回傳 null */
  whiffReason(i, sw, snap = null) {
    if (this.phase !== 'rally' || this.lastHitter === i) return null;
    const pl = snap ? snap.players[i] : this.players[i], sh = snap ?? this.shuttle, s = sideOf(i);
    const g = this.contactGeometry(i, sw, snap);
    if (sh.p[2] * s < -0.25) return 'early';                    // 球還在對面
    if (g.center && g.off > 1) {
      const horizontal = [sh.p[0] - g.center[0], 0, sh.p[2] - g.center[2]];
      if (Math.abs(g.dY) > 0.3 && Math.hypot(...reachCoordinates(horizontal,
          clamp(sw.assist ?? HIT.defaultAssist, 0, 1))) <= 1) {
        // 網前短球還沒掉下來就撈：不是拍子太低，是太早
        return g.dY < 0 ? 'racketHigh' : this.players[i].intercept?.low > this.time - (sw.age ?? 0) ? 'wait' : 'racketLow';
      }
      if (Math.abs(g.dY) < 0.2 && g.dH < 0.35) return 'frame';
      const approaching = sh.p.reduce((sum,p,k) => sum + (p-g.center[k])*sh.v[k], 0) < 0;
      return approaching ? 'early' : 'late';
    }
    if (g.dH > g.reach) {
      // 球還在靠近就是太早，已經飛過去就是太晚
      const approaching = (sh.p[0] - pl.x) * sh.v[0] + (sh.p[2] - pl.z) * sh.v[2] < 0;
      return approaching ? 'early' : 'late';
    }
    if (sh.p[1] > PLAYER.maxContactY || g.dY > g.height) return sh.v[1] < 0 ? 'early' : 'late';
    if (Math.abs(g.dY) <= g.height && Math.hypot(g.dH / g.reach, g.dY / g.height) > 1) return 'reach';
    return 'late';                                              // 球已經掉到球拍下面
  }

  canHit(i, sw = null, snap = null) {
    const sh = snap ?? this.shuttle, s = sideOf(i);
    if (this.phase === 'serve') return i === this.server;
    if (this.lastHitter === i) return null;
    if (sh.p[2] * s < -0.25) return null;            // 球還在對面
    if (sh.p[1] > PLAYER.maxContactY || sh.p[1] < 0.15) return null;
    // 真人：球要在球拍碰得到的地方（水平距離夠近，而且拍頭高度對得上球的高度：
    // 球在頭頂就要舉高打，球在膝蓋就要放低打）。電腦 / 鍵盤只看水平距離。
    const g = this.contactGeometry(i, sw, snap);
    const off = g.off ?? Math.hypot(g.dH / g.reach, g.dY / g.height);
    if (off > 1) return null;
    this.lastOff = off;
    this.lastArm = g.arm ?? off;
    return g.dH;
  }

  /* 發球機的下一顆。換發球時就先抽好：殺球連落點、球速也決定，才能在出手前預告 */
  drawFeed() {
    const ball = this.nextFeed(), pick = ([a, b]) => a + this.rng() * (b - a);
    return ball.smash ? { ...ball, aim: { x: (this.rng() * 2 - 1) * ball.x, depth: pick(ball.depth), kmh: pick(ball.kmh) } } : ball;
  }

  /* 發球機下一顆的球種：混合球從洗好的三種裡抽（抽完再洗），其他就是固定那一種 */
  nextFeed() {
    const spec = FEEDS[this.feed];
    if (spec.mix) {
      if (!this.feedBag.length) {
        this.feedBag = [...spec.mix];
        for (let k = this.feedBag.length - 1; k > 0; k--) {
          const j = Math.floor(this.rng() * (k + 1));
          [this.feedBag[k], this.feedBag[j]] = [this.feedBag[j], this.feedBag[k]];
        }
      }
      this.feedKind = this.feedBag.pop();
    } else this.feedKind = this.feed;
    return FEEDS[this.feedKind];
  }

  /* 引拍修正沿用原接觸點與擊球品質。 */
  tryHit(i, sw, rehit = null, snap = null, touch = null) {
    if (sw.trace && !rehit) sw = { ...sw, pose: poseAt(sw,snap?.t ?? this.time) };
    const pl = this.players[i], sh = this.shuttle, s = sideOf(i);
    // 先用歷史狀態檢查，確認打到後才改變比賽中的球。
    const near = touch && this.contactGeometry(i, sw, snap);           // 已經停在拍面上：不用再判定一次
    const d = rehit ? rehit.d : near ? near.dH : this.canHit(i, sw, snap);
    if (d === null || d === false) return false;
    let off = rehit ? rehit.off : near ? touch.off : this.lastOff ?? 0, arm = rehit ? off : near ? near.arm : this.lastArm ?? off;
    if (rehit && sw.pose && !rehit.serve) {
      const original = { p: rehit.pos, players: this.players.map((p,k) => k === i ? rehit.playerPos : p) };
      ({ off, arm } = this.contactGeometry(i, sw, original));
      if (off > 1) return false;
    }
    if (snap) sh.p = [...snap.p];
    if (rehit) sh.p = [...rehit.pos];
    const serving = this.phase === 'serve' || !!(rehit && rehit.serve);   // 重打的是發球：還是發球

    const feed = serving && !rehit && i === this.feeder ? this.nextBall ?? this.drawFeed() : null;
    if (serving && !rehit) {
      sh.p = [pl.x - s * 0.35, feed ? feed.y : 1.05, pl.z - s * 0.45];
    }
    const h = sh.p[1];
    const power = Math.min(1, Math.max(0, sw.power));
    // 準度：手臂要伸得越長越不準；要跨一步才碰到的，跟手臂剛好伸直一樣（站不準不是玩家的錯）
    const quality = serving ? 1 : 1 - Math.min(1, arm) ** 2 * 0.8;
    const spread = (1 - quality) * 1.3;
    const jx = (this.rng() * 2 - 1) * spread, jz = (this.rng() * 2 - 1) * spread;

    let shot, vel, phys = null;
    const aimX = Math.max(-1.4, Math.min(1.4, sw.side)) * 2.0 * s;   // side 是「玩家自己的右邊」；超過 1 會瞄到界外
    const tgt = (depth) => [
      Math.max(-COURT.halfWid - 0.6, Math.min(COURT.halfWid + 0.6, aimX + jx)),
      0, -s * Math.max(0.6, depth + jz)];

    if (feed?.smash) {
      shot = 'smash';
      vel = solveAngle(sh.p, [feed.aim.x, 0, -s * feed.aim.depth], feed.aim.kmh / 3.6);
      this.feedCount++;
    } else if (feed) {
      shot = 'serve';
      const [d0, d1] = feed.depth, x = -s * (feed.cx ?? 0) + (this.rng() * 2 - 1) * feed.x;   // 玩家的右邊 = 發球機的左邊
      vel = solveSpeed(sh.p, [x, 0, -s * (d0 + this.rng() * (d1 - d0))], feed.el);
      this.feedCount++;
    } else if (serving) {
      shot = 'serve';
      // 發到對角：看站位在哪半場（tx），不看現在走到哪。還在走過去就發的話，球會飛到沒有人的那一邊
      const xs = -Math.sign((rehit ? pl.x : pl.tx) || s) * 1.2;
      // 兩個真人對打：輕輕發也發高遠球。短球飛到網後 1.6 m 還有 1.9 m 高，對方的角色跑到網前往下打，
      // 12/23 晚上 18 個這樣的發球有 13 個在第二拍內結束（對方直接得分 7、出界 4、沒過網 1、沒接到 1）
      const deep = power > 0.55 || this.duel;
      const depth = deep ? 5.4 + power * 0.9 : 2.5 + power * 1.2;
      vel = solveSpeed(sh.p, [xs + aimX * 0.3, 0, -s * depth], deep ? 52 : 34);
    } else if (sw.miss) {
      ({ shot, vel } = this.missShot(sh.p, s, sw.miss, power, tgt(COURT.halfLen + 0.5 + power * 0.6)));
    } else if (sw.dir) {
      // 引拍修正（rehit）的接觸時刻在這一拍的姿態紀錄之外，維持峰值方向。
      const aimed = rehit ? { sw, lag: 0 } : contactDirection(sw, snap?.t ?? this.time);
      phys = physicsHit(sh.p, s, aimed.sw, quality, rehit ? null : snap?.v ?? sh.v);   // 重打時球已經往對面飛，不是來球
      phys.lag = aimed.lag;
      ({ vel, shot } = phys);
    } else if (sw.up < -0.25 && h > SMASH_MIN_Y) {
      if (power > 0.4) {
        shot = 'smash';
        const limit = this.ai[i] && !this.ai[1 - i] ? this.smashLimit(sh.p[2]) : Infinity;
        vel = solveAngle(sh.p, tgt(3.4 + power * 2.2), Math.min(26 + power * 22, limit));
      } else {
        shot = 'drop';
        vel = solveSpeed(sh.p, tgt(1.5 + power), 14);
      }
    } else if (sw.up > 0.25 || h < 1.25) {
      shot = h < 1.25 ? 'lift' : 'clear';
      vel = solveSpeed(sh.p, tgt(4.9 + power * 1.6), 42);
    } else {
      shot = 'drive';
      vel = solveSpeed(sh.p, tgt(3.8 + power * 2.4), 14);
    }

    if (!phys && !feed && !serving) { const fast = Math.hypot(...vel) / TOP_SPEED; if (fast > 1) vel = vel.map((n) => n / fast); }
    // 確保過網（品質好時才自動修正；打得很差就可能掛網）
    let pr = phys ? phys.pr : predict(sh.p, vel);
    for (let k = 0; !phys && !sw.miss && k < 6 && quality > 0.35 && pr.netY !== null && pr.netY < COURT.netH + 0.12; k++) {
      const sp = Math.hypot(vel[0], vel[2]);
      const el = Math.atan2(vel[1], sp) + 0.07;
      const tot = Math.hypot(sp, vel[1]) * 1.03;
      const ux = vel[0] / sp, uz = vel[2] / sp;
      vel = [ux * Math.cos(el) * tot, Math.sin(el) * tot, uz * Math.cos(el) * tot];
      pr = predict(sh.p, vel);
    }

    const foe = this.players[1 - i], cross = pr.path.find((pt) => (pt.z - foe.tz) * s <= 0) ?? pr.path.at(-1);
    pl.shotSide = this.foeCue(1 - i)?.side ?? ((cross.x - foe.tx) * s > 0 ? 'left' : 'right');      // 對方的左右跟自己相反
    this.players[1 - i].smashMiss = null;
    sh.v = vel;
    this.landedAt = null;
    this.phase = 'rally';
    this.lastHitter = i;
    if (!rehit) this.hitCount++;
    this.netTouched = false;
    pl.pending = null;
    const hitTime = rehit?.t ?? snap?.t ?? this.time;
    // 畫面上球已經停在拍面等這一拍（hold）：就從接觸點現在出球，不再往後補飛行時間（補了球會瞬移）
    const held = !!touch || !rehit && this.stopped?.i === i && Math.abs(hitTime - this.stopped.t) <= HIT.holdSec;
    this.hold = this.touched = pl.moved = null;
    const playerPos = rehit?.playerPos ?? snap?.players[i] ?? pl;
    pl.lastHit = { t: hitTime, pos: [...sh.p], playerPos: {x: playerPos.x,z: playerPos.z},
      power, d, off, shot, serve: serving, replaced: !!rehit, held, miss: sw.miss ?? null };
    pl.intercept = null;
    let contact = null;
    if (phys && sw.pose) {
      const center = humanCenter(i, playerPos, sw.pose.dir, sw);
      const delta = sh.p.map((n,k) => n-center[k]);
      // 畫面會把拍面送到球那裡（手臂 / 跨一步補上 delta，見 reachShift）；這裡記下補了多少
      const strictOff = Math.hypot(...reachCoordinates(delta, 0, 0, 0, false));
      pl.lastHit.reach = delta;
      contact = { cm: Math.round(Math.hypot(...delta)*100),
        zone: strictOff > 1 ? '輔助碰球' : strictOff > 0.5 ? '偏心' : '拍心',
        // 球減拍心（公分）：[往玩家右邊, 往上, 往玩家後方]，用來查拍心模型往哪邊偏
        d: [delta[0]*s, delta[1], delta[2]*s].map((v) => Math.round(v*100)) };
    }
    const speed = Math.hypot(...vel);
    this.emit('hit', { player: i, shot, speed, quality, pos: [...sh.p], power, rehit: !!rehit,
      timing: sw.timing, strokeName: sw.strokeName, estimate: sw.estimate, shown: !!sw.shown,
      backdated: this.time - hitTime, held, touch: !!touch, feed: feed ? { kind: this.feed, ball: this.feedKind, n: this.feedCount, land: [pr.land[0], pr.land[2]] } : null,
      miss: sw.miss ?? null, contact, launch: phys ? { raw: phys.raw, final: phys.final, lag: phys.lag, drive: phys.drive } : null });
    this.hist = [];
    if (hitTime < this.time && !held) this.advanceShuttle(this.time - hitTime);
    this.rememberPositions();

    // 打完回中間；對手跑去接球
    pl.tx = 0; pl.tz = s * PLAYER.baseZ;
    if (this.phase === 'rally') this.planIntercept(1 - i, pr, held ? 0 : this.time - hitTime);
    return true;
  }

  /* 跑位用的拍心位置（相對角色）：等球時的姿態，再往左右補上學到的偏差。
   * IMU 量不到手在哪，揮拍那一刻的拍子方向又常跟等球時不同（12/22 實測：高度對得上的揮空，
   * 球都在拍心左邊 0.7～1.3 m）。只補左右：前後的誤差多半是時機，交給玩家。 */
  stanceOffset(i, pose) {
    const live = racketCenter(i, { x: 0, z: 0 }, pose.dir), pl = this.players[i];
    // 記下最近一秒每次跑位用的拍心左右位置：揮拍途中姿態一直在變，要拿「開始揮之前」的來比
    (pl.stanceTrail ??= []).push({ t: this.time, x: live[0] });
    while (pl.stanceTrail.length && this.time - pl.stanceTrail[0].t > 1) pl.stanceTrail.shift();
    return [live[0] + this.stanceBias[i], live[1], live[2]];
  }

  /* 真人用力揮拍時，拿峰值姿態的拍心和揮拍前 0.3 秒跑位用的拍心比左右，慢慢學偏差（只在等這顆來球時）。 */
  learnStance(i, sw) {
    const pl = this.players[i];
    if (this.ai[i] || this.phase !== 'rally' || this.lastHitter === i || !pl.intercept ||
        !sw.pose || !sw.dir || !(sw.power >= HIT.stanceMinPower)) return;
    const before = this.time - (sw.age || 0) - HIT.stanceLead;
    const ref = pl.stanceTrail?.findLast((e) => e.t <= before);
    if (!ref) return;
    const miss = racketCenter(i, { x: 0, z: 0 }, sw.pose.dir, sw)[0] - ref.x;
    this.stanceBias[i] = clamp(this.stanceBias[i] + HIT.stanceRate * (miss - this.stanceBias[i]),
      -HIT.stanceMax, HIT.stanceMax);
  }

  /* 等球時拍子舉多高：0 = 打平或更低，1 = 舉高。揮拍中不更新（step 裡的 readyY），看的是揮之前的準備姿勢 */
  raised(i) {
    const y = this.players[i].readyY;
    return y == null ? 0 : clamp((y - RACKET.shoulderY - RACKET.armY) / PLAYER.readyRise, 0, 1);
  }

  /* 預定的擊球時刻過了還沒揮：角色繼續跟著球（以前就停在原地，球從旁邊掉下去）。
   * 高球等到掉到胸口再平揮、更低再用低手，都還來得及。plan 留著原本預定的時刻，紀錄用。 */
  followShuttle(i) {
    const pl = this.players[i], { p, v } = this.shuttle, t = PLAYER.trackLead;
    if (!t || pl.next || p[1] < PLAYER.trackMinY || p[2] * sideOf(i) <= 0) return;
    pl.intercept = { time: this.time + t, pos: p.map((n, k) => n + v[k] * t), plan: pl.intercept.plan ?? pl.intercept.time, low: pl.intercept.low };
  }

  /* 提示真人什麼時候揮、用哪一種揮法。不用提示時回傳 null，否則 { stroke: 'high' | 'mid' | 'low', now, back }；
   * back = true 是左邊的低球，準備用反手（只在「準備」時說，「現在」只說動作，拍子還在移的時候提示才不會跳）。
   * 對手要殺球、放短時是 foeCue 的預告。
   * 預定時刻之前看預定的擊球高度；過了之後看球 cueLead 秒後掉到哪裡，提示就從高手換成平揮、再換成低手。 */
  strokeCue(i) {
    const foe = this.foeCue(i);
    if (foe) return foe;
    const it = this.players[i].intercept;
    if (!it || this.phase !== 'rally' || this.lastHitter === i || this.netTouched || this.landedAt !== null) return null;
    const late = it.plan !== undefined, left = it.time - this.time;
    const y = late ? this.shuttle.p[1] + this.shuttle.v[1] * PLAYER.cueLead : it.pos[1];
    if (late && y < 0.4) return null;                             // 快落地了，來不及
    const due = it.low ? it.low - this.time : left;
    if (due >= 0.75 || !it.low && left <= -0.07) return null;
    const stroke = it.low ? 'low' : y > 1.85 ? 'high' : y < 1.15 ? 'low' : 'mid', now = due <= 0.16;
    return { stroke, now, back: !now && !!this.players[i].back && stroke !== 'high' };
  }

  interceptStance(i, x, z, offset) {
    const s = sideOf(i);
    return { x: clamp(x - offset[0], -COURT.halfWidDoubles, COURT.halfWidDoubles),
      z: s * clamp((z - offset[2])*s, 0.7, COURT.halfLen + 0.8) };
  }

  /* 反手的站位：拍心至少在身體左邊 backX；拍子已經伸得更左就照拍子 */
  backStance(offset, s) {
    return [s * Math.min(offset[0] * s, PLAYER.backX), offset[1], offset[2]];
  }

  /* 幫接球方找一個「來得及跑到」的擊球點 */
  planIntercept(i, pr, elapsed = 0) {
    const pl = this.players[i], s = sideOf(i);
    // 反應時間：人類玩家的角色反應快一點；電腦依難度決定
    const smash = !this.ai[i] && this.players[1 - i].lastHit?.shot === 'smash';     // 殺球預告過了，不用再等反應時間
    const react = Math.max(0, (this.ai[i] ? 0.12 + (1 - this.aiSkill) * 0.5 : smash ? 0 : 0.1) - elapsed);
    const pose = this.racketPoses?.[i];
    pl.leftBall = false;
    // 電腦跑到球後側，留出持拍手伸向前方的空間。
    const offset = pose ? this.stanceOffset(i, pose) : this.ai[i] ? [0.44*s,0,-0.36*s] : [0,0,0];
    let best = this.pickIntercept(i, pr, elapsed, react, offset);
    if (this.ai[i] && this.planMiss(i, pr, best, react + elapsed, offset) === 'leave') {
      // 看出界：照樣跑過去，站在落點旁邊讓開。以前走回中間站著，12/22 晚上 122 分有 25 分這樣結束，看起來像「電腦不打球」
      const [x, , z] = pr.land;
      pl.intercept = pl.shotPlan = null;
      pl.next = { x: clamp(x - Math.sign(x || 1) * AI_MISS.aside, -COURT.halfWid, COURT.halfWid), z: s * Math.min(Math.abs(z), COURT.halfLen - 0.3) };
      pl.reactT = react;
      pl.letGo = this.time + Math.max(react, pr.t - elapsed - 0.5);
      return;
    }
    const board = pose && !this.ai[i], short = board && Math.abs(pr.land[2]) < PLAYER.shortZ;
    pl.back = false;
    if (board && !smash) {                          // 左邊的低球：反手（拍子在身體左邊）接得到就先照反手站；殺球跟著拍子站
      const left = this.backStance(offset, s), alt = this.pickIntercept(i, pr, elapsed, react, left);
      if (alt && (alt.x - pl.x) * s < -PLAYER.backSide && (short || !best || best.y < PLAYER.backMaxY)) {
        pl.back = true; best = alt; offset[0] = left[0];
      }
    }
    if (!best && pr.land[2] * s <= 0) {
      pl.intercept = null;
      pl.next = null;
      pl.tx = 0; pl.tz = s * PLAYER.baseZ;
      return;
    }
    if (!best) {                                    // 來不及：還是往落點衝
      best = { x: pr.land[0], z: pr.land[2], y: 0.6, t: pr.t };
    }
    // 球在左邊：拍子往左移多半是在準備反手（boardRejection）。殺球時角色已經先站過去了，看預告的左右
    pl.leftBall = board && (smash ? this.players[1 - i].shotSide === 'left' : (best.x - pl.x) * s < -PLAYER.backSide);
    pl.next = this.interceptStance(i, best.x, best.z, offset);
    // 網前短球：提示等球掉到 shortY（low 是那個時刻），角色照樣先跑到第一個接得到的點，之後跟著球
    const fall = short && pr.path.find((pt) => pt.t >= best.t && pt.vy < 0 && pt.y <= PLAYER.shortY);
    pl.intercept = { time: this.time + best.t - elapsed, pos: [best.x, best.y, best.z], low: fall ? this.time + fall.t - elapsed : undefined };
    pl.reactT = react;
    pl.contactY = best.y;
    // 對手是真人：起跑時就決定要打什麼（以前到擊球那一刻才擲骰子），殺球才能先預告。電腦對電腦照舊。
    pl.shotPlan = this.ai[i] && !this.ai[1 - i] ? this.planShot(best.y, best.z) : null;
  }

  /* 電腦接這一球會怎樣（AI_MISS），記在 miss：null 打得回去、'net' 打掛網、'out' 打出界、'leave' 看出界不接。
   * late：最快也慢幾秒才到得了（≤ 0 就是跑得到），得分時告訴玩家電腦是不是真的接不到。best 是跑得到的擊球點，沒有就是 undefined。 */
  planMiss(i, pr, best, react, offset) {
    const pl = this.players[i], s = sideOf(i), roll = this.rng(), which = this.rng();
    pl.lunged = false;
    pl.late = Infinity;
    for (const pt of pr.path) {
      if (pt.z * s < 0.3 || pt.y < 0.5) continue;
      const run = Math.hypot(pt.x - offset[0] - pl.x, pt.z - offset[2] - pl.z);
      pl.late = Math.min(pl.late, react + Math.max(0, run - 0.35) / PLAYER.speed - pt.t);
    }
    const over = Math.max(Math.abs(pr.land[0]) - COURT.halfWid, Math.abs(pr.land[2]) - COURT.halfLen);
    const rush = best ? clamp(1 - (pr.t - best.t) / AI_MISS.easyRoom, 0, 1) : 1;
    pl.miss = pr.land[2] * s <= 0 ? null : over > AI_MISS.leave ? 'leave'
      : roll < (0.2 - this.aiSkill * 0.16) * (AI_MISS.easy + AI_MISS.rush * rush) ? (which < AI_MISS.net ? 'net' : 'out') : null;
    return pl.miss;
  }

  /* 電腦趕著打、打壞的球：'net' 平平打出去，過網的地方低於網頂；'out' 打太深（落點 deep 在底線外） */
  missShot(p, s, kind, power, deep) {
    const low = p[1] < 1.25;
    if (kind === 'out') return { shot: low ? 'lift' : 'clear', vel: solveSpeed(p, deep, 42) };
    const y = 0.9 + this.rng() * 0.45, speed = 13 + power * 9, d = Math.hypot(deep[0] - p[0], deep[2] - p[2]);
    const mk = (el) => [(deep[0] - p[0]) / d * Math.cos(el) * speed, Math.sin(el) * speed, (deep[2] - p[2]) / d * Math.cos(el) * speed];
    let lo = -0.7, hi = 0.8;                          // 弧度：越往上，過網的地方越高
    for (let k = 0; k < 22; k++) { const el = 0.5 * (lo + hi); if ((predict(p, mk(el)).netY ?? 0) < y) lo = el; else hi = el; }
    return { shot: low ? 'net' : 'drive', vel: mk(lo) };
  }

  /* 電腦這一拍打什麼：y 是預定的擊球高度。實際打到的時候球比預定的高 0.1～0.3 m（球落到預定高度上方 0.25 m 就出手），
   * 以前預告看預定高度（> 2.05 m）、出手時看實際高度（> 2 m），兩邊對不上：12/22 14:10 那場 4 顆殺球有 1 顆、5 顆放短有 3 顆沒有預告。 */
  planShot(y, z) {
    const r = this.rng(), power = this.rng(), side = this.rng() * 2 - 1, high = y > PLAYER.attackY;
    // 太靠近網：殺慢了不像殺球，殺快了沒人接得到，改平推
    return { kind: high && r < this.smashChance() ? (this.smashLimit(z) < SMASH_SLOWEST ? 'drive' : 'smash') : high && r < DROP_ROLL ? 'drop' : r < 0.85 ? 'clear' : 'drive', power, side };
  }

  /* 電腦對真人殺球，球速上限（m/s）：到網後 3 m 至少要留 smashTime 秒，離網越近就越慢。
   * 12/22 真人 36 顆殺球：0.4 秒以上才到的接回 12/14，更快的 3/22（從看到到揮拍峰值約 0.5～0.6 秒），再快就不是在比技術。 */
  smashTime() { return 0.71 - 0.35 * this.aiSkill; }
  smashLimit(z) { return (Math.exp(DRAG * (Math.abs(z) + 3)) - 1) / (DRAG * this.smashTime()); }

  /* 電腦這一拍會不會殺球 */
  smashChance() { return 0.35 * this.aiSkill + 0.1; }

  /* 對手的殺球 'smash' / 放短 'drop'：出手前（預告）和殺過來之後（now）。沒有就回傳 null，否則 { stroke, now, x(z) }，
   * x(z) 是球在離網 z 的地方會經過哪裡（俯視是直線）。 */
  foeShot(i) {
    if (this.ai[i]) return null;
    const foe = this.players[1 - i], s = sideOf(i), sh = this.shuttle;
    const line = (stroke, now, [x0, z0], [x1, z1]) => ({ stroke, now, x: (z) => x0 + clamp((z - z0) / (z1 - z0 || 1), 0, now ? 9 : 1) * (x1 - x0) });
    if (this.phase === 'serve') {
      const ball = this.nextBall;
      return !ball?.aim || foe.aiDelay >= ball.warn ? null : line('smash', false, [sh.p[0], sh.p[2]], [ball.aim.x, s * ball.aim.depth]);
    }
    if (this.phase !== 'rally' || this.netTouched || this.landedAt !== null) return null;
    if (this.lastHitter !== i) return foe.lastHit?.shot === 'smash' ? line('smash', true, [sh.p[0], sh.p[2]], [sh.p[0] + sh.v[0], sh.p[2] + sh.v[2]]) : null;
    const plan = foe.shotPlan, it = foe.intercept;
    if (!plan || !it || foe.miss || plan.kind !== 'smash' && plan.kind !== 'drop') return null;
    const smash = plan.kind === 'smash', x = clamp(2 * plan.side * this.shotSpread() * -s, -3.2, 3.2);
    return line(plan.kind, false, [it.pos[0], it.pos[2]], [x, s * (smash ? 3.4 + (0.55 + 0.45 * plan.power) * 2.2 : 1.5 + 0.35 * plan.power)]);
  }

  /* 對手這一拍的預告。真人從看到球到揮拍峰值要 0.6 秒，殺球 0.3～0.6 秒就到、吊球 1 秒就落地，看到才動來不及，
   * 所以電腦一決定（shotPlan）就先說。沒有就回傳 null，否則 { stroke, now, side }：now = true 是已經打過來了；
   * side 是球會從玩家的哪一邊過來（以待機位置來看；角色會提早站過去，用現在的位置算左右會跳）。 */
  foeCue(i) {
    const shot = this.foeShot(i), foe = this.players[1 - i], s = sideOf(i);
    if (!shot || shot.now && this.stopped) return null;
    if (shot.now) return { stroke: 'smash', now: true, side: foe.shotSide };
    return { stroke: shot.stroke, now: false, side: shot.x(this.players[i].tz) * s < (shot.stroke === 'smash' ? 0 : -PLAYER.backSide) ? 'left' : 'right' };
  }

  /* 殺球一預告，角色就先往球會經過的那一側站，不等打出來才跑：打出來到面前只有 0.3～0.5 秒，只跑得到 2 m。
   * 12/22 14:04 接殺練習，左邊 8 顆有 3 顆沒接到，都是拍子還在右邊、角色卻站著等反手，差 0.6～0.8 m 到不了。
   * 先站在「拍子現在的位置」和「預告的那一側」中間，拍子移過去或留在原地都來得及；打出來之後等到再不走就來不及了，才跟著拍子補位。
   * 換邊的時機從早 0.4 秒掃到晚 0.3 秒（12 種移法）：打出來就跟著拍子跑，擋到 81%；先等再補位 86%。 */
  meetSmash(i, pose, shot) {
    const pl = this.players[i], s = sideOf(i), last = shot.now ? this.hist.at(-1) : null, was = last?.shown?.[i]?.dir;
    let dir = pose.dir;
    if (was && this.time > last.t) {
      const d = dir.map((v, k) => v + (v - was[k]) / (this.time - last.t) * PLAYER.smashLead), n = Math.hypot(...d);
      if (n > 1e-6) dir = d.map((v) => v / n);
    }
    const offset = this.stanceOffset(i, { dir });
    if (shot.now) { const [bx, , bz] = pl.intercept.pos, stand = this.interceptStance(i, bx, bz, offset); pl.tx = stand.x; pl.tz = stand.z; }
    const x = shot.x(pl.tz + offset[2]), at = (offset[0] * s + (x * s < 0 ? PLAYER.backX : PLAYER.foreX)) / 2;
    const middle = clamp(x - at * s, -COURT.halfWidDoubles, COURT.halfWidDoubles);
    if (!shot.now) { pl.tx = middle; return; }
    const reach = PLAYER.humanSpeed * (pl.intercept.time - this.time) + PLAYER.smashSlack;
    const wait = Math.sqrt(Math.max(0, reach * reach - (pl.tz - pl.z) ** 2));
    pl.tx += clamp(middle - pl.tx, -wait, wait);
  }

  /* 電腦左右瞄準的範圍（1 = 邊線附近） */
  shotSpread() { return 0.95 + (1 - this.aiSkill) * 0.9; }

  /* 球的預測路徑上，第一個跑得到的擊球點。真人等球時拍子放低（readyTarget），先找球落到那個高度的點，
   * 找不到（來不及、出界太遠）再照原本的規則在頭頂接。 */
  pickIntercept(i, pr, elapsed, react, offset) {
    const pl = this.players[i], s = sideOf(i);
    const drill = this.feeder >= 0 && i !== this.feeder ? FEEDS[this.feedKind ?? this.feed] : null;
    const smash = !this.ai[i] && this.players[1 - i].lastHit?.shot === 'smash';
    const maxY = drill?.maxY ?? (smash ? PLAYER.smashY : 2.45), minT = drill?.minT ?? (!this.ai[i] && this.hitCount === 1 ? PLAYER.receiveMinT : 0);
    const ready = drill ? null : this.readyTarget(i);
    for (const top of ready === null ? [maxY] : [Math.min(maxY, ready), maxY]) {
      for (const pt of pr.path) {
        if (pt.t <= elapsed || pt.t < minT || pt.z * s < 0.3) continue;
        if (pt.y > top || pt.y < 0.5) continue;
        if (pt.vy > 0 && pt.y < 1.8) continue;        // 還在上升的低球不好打
        const dist = Math.hypot(pt.x - offset[0] - pl.x, pt.z - offset[2] - pl.z);
        if (dist <= PLAYER.speed * (pt.t - elapsed - react) + 0.35) return pt;
      }
    }
    return null;
  }

  /* 真人等球時拍子放低：想在多高接球（公尺）。拍子舉高、電腦、沒有板子、或關掉這個功能時回傳 null（照舊在頭頂接）。 */
  readyTarget(i) {
    const pl = this.players[i], pose = this.racketPoses?.[i];
    if (!this.readyIntercept || this.ai[i] || !pose) return null;
    const y = pl.readyY ?? humanCenter(i, pl, pose.dir)[1];
    return y >= PLAYER.readyHigh ? null : Math.max(0.6, y + PLAYER.readyLift);
  }

  /* 等球時重選擊球點（拍子高度變了，擊球點跟著變）。不重算反應時間：角色已經在動了。 */
  replanIntercept(i) {
    const pl = this.players[i], pose = this.racketPoses?.[i], sh = this.shuttle;
    const offset = this.stanceOffset(i, pose);
    const best = this.pickIntercept(i, predict(sh.p, sh.v), 0, 0, offset);
    if (!best) return;
    pl.intercept = { time: this.time + best.t, pos: [best.x, best.y, best.z] };
    pl.contactY = best.y;
    if (pl.next) pl.next = this.interceptStance(i, best.x, best.z, offset);
  }

  step(dt) {
    dt = Math.min(dt, 0.05);
    this.time += dt;
    this.phaseT += dt;
    if (this.landedAt !== null) {
      // 落地前的揮拍可能還在等姿態資料
      const waiting = this.players[1 - this.lastHitter]?.pending;
      if (waiting?.pose) this.resolvePoseSwing(1 - this.lastHitter, waiting);
      if (this.landedAt !== null && this.hold) this.releaseHold();
      if (this.landedAt !== null) this.touchLate();
      if (this.landedAt !== null && !this.stopped && this.time - this.landedAt >= HIT.landingGrace) this.onLand();
      return;
    }

    // 玩家自動跑位
    for (let i = 0; i < 2; i++) {
      const pl = this.players[i];
      if (pl.next && (pl.reactT -= dt) <= 0) { pl.tx = pl.next.x; pl.tz = pl.next.z; pl.next = null; }
      const pose = this.racketPoses?.[i];
      if (pose && !this.ai[i] && pose.gyro < PLAYER.readyDps) {
        // 等球時的拍心高度（平滑）：揮拍中不更新，揮法由揮之前的準備姿勢決定
        const y = humanCenter(i, pl, pose.dir)[1];
        pl.readyY = pl.readyY == null ? y : pl.readyY + (y - pl.readyY) * (1 - Math.exp(-dt / PLAYER.readyTau));
        if (this.readyIntercept && this.feeder < 0 && this.phase === 'rally' && this.lastHitter !== i &&
            pl.intercept && this.time < pl.intercept.time - PLAYER.replanStop &&
            !(this.time - pl.replanT < PLAYER.replanSec)) {
          pl.replanT = this.time;
          this.replanIntercept(i);
        }
      }
      const chasing = pose && !this.ai[i] && this.phase === 'rally' && this.lastHitter !== i && pl.intercept;
      if (chasing && (pl.intercept.plan !== undefined || this.time > pl.intercept.time)) this.followShuttle(i);
      const run = chasing && !pl.next && this.time <= pl.intercept.time, foe = pose && !this.ai[i] ? this.foeShot(i) : null;
      if (foe?.stroke === 'smash' && (run || !foe.now)) this.meetSmash(i, pose, foe);
      else if (run) {
        let offset = this.stanceOffset(i, pose);
        // 反手：拍子已經在左邊，或還有時間移過去，就站在球的右邊；時間到了拍子還在右邊，就繞過去用正手
        const s = sideOf(i), it = pl.intercept;
        if (pl.back && (offset[0] * s < 0.05 || it.plan === undefined && (it.low ?? it.time) - this.time > PLAYER.backWait))
          offset = this.backStance(offset, s);
        const [x,,z] = pl.intercept.pos;
        const target = this.interceptStance(i, x, z, offset);
        pl.tx = target.x; pl.tz = target.z;
      }
      const dx = pl.tx - pl.x, dz = pl.tz - pl.z, d = Math.hypot(dx, dz);
      const stepLen = (pose && !this.ai[i] ? PLAYER.humanSpeed : PLAYER.speed) * dt;
      if (d <= stepLen) { pl.x = pl.tx; pl.z = pl.tz; }
      else { pl.x += (dx / d) * stepLen; pl.z += (dz / d) * stepLen; }
      if (pl.swingT > 0) pl.swingT -= dt;
    }

    const sh = this.shuttle;
    if (this.phase === 'serve') {
      const pl = this.players[this.server], s = sideOf(this.server);
      // 拿在手上；發球機要殺球的話，出手前 0.5 秒把球往上拋
      const toss = this.nextBall?.aim ? clamp(1 - pl.aiDelay / 0.5, 0, 1) : 0;
      sh.p = [pl.x - s * 0.35, 1.05 + ((this.nextBall?.y ?? 1.05) - 1.05) * (1 - (1 - toss) ** 2), pl.z - s * 0.45];
      sh.v = [0, 0, 0];
    } else if (this.phase === 'rally') {
      const recv = 1 - this.lastHitter;
      const from = this.hist.at(-1);
      this.advanceShuttle(dt);
      this.rememberPositions(true);
      // 揮早了的拍子在等球、或姿態資料還沒到：每一格重掃一次時間窗
      const queued = this.players[recv].pending;
      if (queued?.pose && this.phase === 'rally') this.resolvePoseSwing(recv, queued);
      if (this.hold) this.releaseHold();
      this.touchLate();
      this.players[recv].aside = this.movingAside(recv, from);
      if (from && this.landedAt === null && !this.tryBlock(recv, from)) this.predictContact(recv, from);
      if (this.landedAt !== null) return;
      while (this.hist.length && this.time - this.hist[0].t > HIT.historySec) this.hist.shift();
      const receiver = 1 - this.lastHitter;
      const pl = this.players[receiver];
      if (this.phase === 'rally' && pl.pending && !pl.pending.pose) {   // 有姿態的揮拍由 resolvePoseSwing 處理
        const pending = pl.pending;
        pending.ttl -= dt;
        const expiry = pending.ttl < 0 ? this.snapshotAt(this.time + pending.ttl) : null;
        if (!this.tryHit(receiver, pending, null, expiry) && pending.ttl <= 0) {
          if (pending.why) this.emit('whiff', pending.whiff ?? { player: receiver, why: pending.why });
          pl.pending = null;
        }
      }
    } else if (this.phase === 'point') {
      // 球落地後停在地上
      if (this.phaseT > 1.8) {
        if (this.winner !== null) { this.phase = 'gameover'; this.emit('gameover', { winner: this.winner }); }
        else this.startServe();
      }
    }

    for (let i = 0; i < 2; i++) if (this.ai[i]) this.stepAI(i, dt);
  }

  onLand() {
    this.landedAt = null;
    this.hold = this.touched = null;
    const sh = this.shuttle;
    sh.p[1] = 0;
    sh.v = [0, 0, 0];
    const hitter = this.lastHitter ?? this.server;
    const landSide = sh.p[2] > 0 ? 0 : 1;           // 落在誰的場地
    const inBounds = Math.abs(sh.p[0]) <= COURT.halfWid && Math.abs(sh.p[2]) <= COURT.halfLen;
    let scorer, reason;
    if (landSide === hitter) { scorer = 1 - hitter; reason = this.netTouched ? '掛網' : '沒過網'; }
    else if (inBounds) { scorer = hitter; reason = '得分'; }
    else { scorer = 1 - hitter; reason = '出界'; }
    this.score[scorer]++;
    this.server = scorer;
    this.phase = 'point';
    this.phaseT = 0;
    const [a, b] = this.score, w = this.pointsToWin, feeder = this.feeder;
    if (feeder >= 0) {                              // 練習：送完一組就結束，不比分數
      if (this.feedCount >= feedTotal(this.feed)) this.winner = 1 - feeder;
    } else if ((a >= w || b >= w) && (Math.abs(a - b) >= 2 || a >= w + 4 || b >= w + 4))
      this.winner = a > b ? 0 : 1;
    // 沒接到殺球：拍子差在哪裡（blockContact 的 why）
    const miss = reason === '得分' && this.players[hitter].lastHit?.shot === 'smash' ? this.players[1 - hitter].smashMiss : null;
    // 真人打過去、電腦沒打回來：真的慢了幾秒（late），還是看出界不接（leave）；電腦自己打壞的是 net / out
    const foe = this.ai[1 - hitter] && landSide !== hitter && feeder < 0 ? this.players[1 - hitter] : null;
    const why = foe ? (foe.miss === 'leave' ? 'leave' : inBounds ? (foe.late > 0 ? 'late' : 'missed') : null) : this.ai[hitter] ? this.players[hitter].lastHit?.miss ?? null : null;
    this.emit('point', { scorer, reason, hitter, pos: [...sh.p], inBounds, score: [...this.score], miss, ai: why && { why, late: foe && Number.isFinite(foe.late) ? foe.late : null } });
  }

  /* 電腦對手：球進入範圍且高度合適就揮拍 */
  stepAI(i, dt) {
    const pl = this.players[i], sh = this.shuttle;
    if (this.phase === 'serve') {
      if (i !== this.server) return;
      if (this.waiting[1 - i]) { pl.aiDelay = Math.max(pl.aiDelay, PLAYER.settleSec); return; }   // 校正完再等一下才發
      pl.aiDelay -= dt;
      if (pl.aiDelay <= 0 && Math.hypot(pl.tx - pl.x, pl.tz - pl.z) < 0.05)
        this.swing(i, { power: 0.3 + this.rng() * 0.6, up: 1, side: this.rng() * 2 - 1 });
      return;
    }
    if (this.phase !== 'rally' || this.lastHitter === i || i === this.feeder) return;  // 發球機不回球
    if (pl.miss === 'leave') {                        // 讓球：球快落地時說一聲
      if (pl.letGo !== null && this.time >= pl.letGo) { pl.letGo = null; this.emit('leave', { player: i }); }
      return;
    }
    if (!pl.lunged && !this.netTouched && sh.v[1] < 0 && sh.p[1] < 0.45 && Math.hypot(sh.p[0] - pl.x, sh.p[2] - pl.z) < 2.4) {
      pl.lunged = true;                               // 來不及了還是伸手撈一下，看得出來是真的沒趕上
      pl.swingT = 0.28;
    }
    const d = this.canHit(i);
    if (d === null) return;
    const goodHeight = Math.abs(sh.p[1] - pl.contactY) < 0.25 || (sh.v[1] < 0 && sh.p[1] < 1.1);
    const side = sideOf(i);
    const shoulderDistance = Math.hypot(sh.p[0] - pl.x - 0.20*side, sh.p[1] - RACKET.shoulderY,
      sh.p[2] - pl.z + 0.10*side);
    if (d < PLAYER.reach * 0.75 && goodHeight && shoulderDistance <= 1.32) {
      const plan = pl.shotPlan, r = plan ? null : this.rng(), h = sh.p[1];
      const kind = plan?.kind ?? (h > 2.0 && r < this.smashChance() ? 'smash' : h > 2.0 && r < DROP_ROLL ? 'drop' : r < 0.85 ? 'clear' : 'drive');
      const level = plan?.power ?? this.rng();
      let up, power;
      if (kind === 'smash') { up = -1; power = 0.55 + level * 0.45; }
      else if (kind === 'drop') { up = -1; power = level * 0.35; }
      else if (kind === 'clear') { up = 1; power = 0.3 + level * 0.7; }
      else { up = 0; power = 0.3 + level * 0.6; }
      this.swing(i, { power, up, side: (plan?.side ?? this.rng() * 2 - 1) * this.shotSpread(), miss: pl.miss });
    }
  }
}
