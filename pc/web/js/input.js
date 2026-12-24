/*
 * input.js - 接收板子資料、球拍校正、把揮拍事件轉成遊戲用的參數
 *
 * 韌體的世界座標：Z 朝上，X/Y 水平但方位任意（6 軸 IMU 沒有絕對方位）。
 * 所以需要校正兩件事：
 *   1.「球拍軸」是板子的哪個方向   -> 把板子直直朝上握，按按鈕
 *   2.「螢幕在哪個方位」(yaw 零點) -> 把板子指向螢幕，按按鈕
 * 之後短按按鈕可以隨時重新對準螢幕（陀螺儀的 yaw 會慢慢漂）。
 */

import { movesAside } from './racket.js';
import { HEADING, HeadingTracker, sideways } from './heading.js';

/* ---- 四元數工具（[w, x, y, z]） ---- */
export function qRotate(q, v) {
  const [w, x, y, z] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}
export const qConj = (q) => [q[0], -q[1], -q[2], -q[3]];
export const qMul = (a, b) => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a) => { const n = norm(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };

/* 板子用 DTW 辨識出的揮拍種類（韌體只給編號 0..4，0 = 不認得或沒錄樣板） */
export const STROKE_NAMES = ['', '高手', '低手', '平抽', '反手'];

// A calibrated vector describes racket tilt, not the wrist's absolute height.
// Keep the heuristic separate from DTW, so an estimate can never become a
// training label or override a rejection when a personal model is present.
export function estimateStroke(tilt, up, perp, effective) {
  if (![tilt, up, perp, effective].every(Number.isFinite) || perp < .55 || effective < 300) return 0;
  if (tilt > .55 && up < .35) return 1;
  if (tilt < -.35 && up > .20) return 2;
  if (Math.abs(tilt) < .32 && Math.abs(up) < .25) return 3;
  return 0;
}

export function strokeLabel(s) {
  if (s.strokeName) return s.strokeName + (s.gesture?.localCls ? '（本機）' : '（板端）');
  return s.estimate ? STROKE_NAMES[s.estimate] + '（推估）' : '未分類';
}
/* 量不到可靠的揮拍方向時，依揮拍種類給一個預設方向 [往球網, 往右, 往上] */
const STROKE_DIR = [null, [0.996, 0, 0.087], [0.866, 0, 0.5], [0.985, 0, 0.174], [0.985, 0, 0.174]];

export const CALIB = { NEED_UP: 0, NEED_POINT: 1, NEED_POWER: 2, DONE: 3 };

/* 板子的實體方向（B-L475E-IOT01A，感測器座標）。12/22 用使用者手上的板子實測：
 * USB 插孔那條長邊朝天花板時量到 +Y 朝上、平放且藍色按鈕那面朝上時量到 +Z 朝上
 * （所以藍色按鈕那一端的短邊是 -X）。
 * 握法約定：手握 USB 插孔那條長邊，對面那條長邊是拍頭（-Y），藍色按鈕那面是拍面（+Z）。
 * 為什麼是長邊當拍頭：真人揮拍的角速度主要繞板子的長軸 X（轉手腕），繞 X 轉時動得最多的是兩條長邊；
 * 以 -Y 當拍頭，12/22 三局與 12/23 早上那局的揮拍都有 93～100% 的轉動在移動拍頭，出球仰角合理。
 * 12/23 早上校正成 -X（豎著握、藍色按鈕那端當拍頭），同樣的揮拍只有 70% 在移動拍頭，
 * 平球出手仰角中位數 −48°，30 顆 0 顆進。所以校正時拍軸、拍面要在約定方向附近才收。 */
export const BOARD = {
  head: [0, -1, 0],
  face: [0, 0, 1],
  headCos: Math.cos(40 * Math.PI / 180),   // 校正量到的拍軸跟約定方向最多差 40°
  faceMin: 0.7,                            // 步驟 2：藍色按鈕那面朝上（朝上分量至少 0.7，約 45°）
};
const fitsBoard = (r) => Array.isArray(r) && r.length === 3 && dot(r, BOARD.head) >= BOARD.headCos;

/* 揮拍力道：峰值角速度 (dps) -> 0..1。下限要跟韌體的 SWING_HIT_DPS 一致；
 * 上限每個人不一樣，校正第 3 步請玩家全力揮 POWER_SWINGS 下量出來（peakFull）。
 * 實測校正時常常揮得比比賽時輕（量到 600，比賽卻揮到 1600），結果用力的揮拍全部被當成同樣的 100%：
 * 球速沒有變化，也分不出引拍和真正的揮拍。所以比賽中只要揮得比上限更用力，上限就跟著調高。 */
export const POWER_MIN_DPS = 350;
export const POWER_DEFAULT_FULL = 1000;        // 跳過量測時用的預設值
export const POWER_SWINGS = 3;
const POWER_FULL_RANGE = [600, 1900];          // 感測器 2000 dps 就飽和
const POWER_FULL_MARGIN = 0.95;                // 上限 = 最用力那一下的 95%（跟校正時一樣）
/* 垂直於球拍軸的角速度占比低於這個值：拍頭幾乎沒移動，方向不可信 */
const PERP_MIN = 0.35;
/* 輕的揮拍量到的左右不可靠，力道低於這個值時依比例打折：越輕越接近直球。
 * 12/23 比較揮動方向和拍面方向（扣掉漂移後的相關）：力道 0.2 以下 0.03（亂的）、0.2～0.35 是 0.38、
 * 0.35～0.5 是 0.51、0.7 以上 0.77。以前 0.6 以下就打折，輕輕放到對角的球都被拉直了。 */
const AIM_POWER_TRUST = 0.4;
/* 往左擺拍（movesAside）：力道不超過 ASIDE_POWER 才算擺拍（12/22 實測 0.06～0.48；0.6 以上往左的都是真的揮拍）。
 * 連續超過 ASIDE_MAX 下都像在擺拍，多半是校正時指歪了，照舊算揮拍，正前方的估計才修得回來。 */
const ASIDE_POWER = 0.55, ASIDE_MAX = 2;
/* 拍頭朝下（拍桿方向的鉛直分量低於這個值）是由下往上撈，不是擺拍。12/23 02:01 那場有兩球球已經停在拍面上，
 * 卻被當成「往左擺拍」丟掉。之前記到的 106 下擺拍，拍頭低於這條線的只有 3 下，另外 2 下就是這兩球。 */
const SCOOP_Y = -0.2;
/* 板子漏送的揮拍（missedSwing）：峰值至少 MISSED_DPS 才補。韌體對 MISSED_STRONG 以上的強拍一過峰值就送，
 * 比較弱的會先保留 120 ms，看後面有沒有更強的。MISSED_VALLEY：兩下之間要慢到後一下的幾成，才算不同的動作（不是收拍的尾巴）。 */
const MISSED_DPS = 500, MISSED_STRONG = 750, MISSED_VALLEY = 0.75;
/* 同一拍補過了、板子的 H 後來才到：峰值時刻差這麼近（毫秒）就是同一拍，不再算一次 */
const SAME_SWING_MS = 60;
/* 板子的時鐘倒退這麼多（毫秒）：重新開機了。Wi-Fi 的備份、亂序只會差幾十毫秒 */
const REBOOT_MS = 3000;
/* 真人的板子這麼久沒有任何資料（毫秒）就算斷線。12/22 實測平常最久 190 ms；待機的板子一秒才送一次心跳 */
export const LOST_MS = 1000, LOST_RESTING_MS = 3200;

/* 這支球拍是不是斷線了。頁面沒接過板子、伺服器也沒說這一輪該有：本來就是用鍵盤玩，不算 */
export function racketLost(r, now) {
  if (!r.uid && !r.lost || r.keyboard) return false;
  return !r.connected || now - r.lastSeen > (r.info?.resting ? LOST_RESTING_MS : LOST_MS);
}

/* 斷線時給玩家看的說明：哪裡有問題、要做什麼。sec：已經等了幾秒；server：跟遊戲伺服器的連線還在不在 */
export function lostText(r, sec, server = true) {
  const l = r.lost;
  if (!server) return '跟遊戲程式的連線斷了。遊戲程式重新啟動後，這裡會自動接回來。';
  if (l?.wireless) return '收不到球拍的資料，它會自己重新連線。看板子上的黃燈：<b>不亮</b>是沒有電（行動電源可能自己關了），<b>快閃</b>是正在連網路，<b>亮著、每秒暗一下</b>是網路好了、正在找這台電腦。';
  if (l && !l.usb) return '電腦從 USB 也問不到板子。請檢查 USB 線有沒有鬆，再按一下板子上的<b>黑色重設鍵</b>。';
  if (l && !l.setup) return '這一輪沒有保留 Wi-Fi 設定，沒辦法自動重連。請關掉遊戲，重新執行 <b>start_wifi.bat</b>。';
  if (l && (l.rejoins >= 2 || sec > 60)) return '自動重連沒有成功。請按一下板子上的<b>黑色重設鍵</b>，大約 20 秒會自動接回來，接著重新對準螢幕一次。';
  if (l) return '板子離開了 Wi-Fi，正在自動重連，大約 20 秒。不用按任何東西，拿好球拍等一下。';
  return sec < 4 ? '收不到板子的資料，正在確認…' : '收不到板子的資料。請檢查 USB 線和電源，接回來就會自動繼續。';
}

// Q carries filtered gyro magnitude (17 ms group delay), with an undelayed
// quaternion. Both sides of a broad, low-energy peak must be observed.
export function slowAdjustment(history, peakMs, peak, mg, gesture) {
  if (!gesture || gesture.cls || gesture.localCls || gesture.ageMs < 220 ||
      peak >= 500 || mg >= 1550) return false;
  const speeds = history.filter(s => Math.abs(s.stamp - 17 - peakMs) <= 95);
  const offset = s => s.stamp - 17 - peakMs;
  return speeds.some(s => offset(s) <= -65) && speeds.some(s => offset(s) >= 65) &&
    speeds.every((s,k) => s.gyro >= .55*peak && (!k || s.stamp-speeds[k-1].stamp <= 32));
}

/* 板子時間 ms 那一刻的角速度大小（dps），由 Q 封包內插。Q 的角速度經過濾波、晚 17 ms，所以往後查 17 ms。
 * 超出紀錄範圍就用最接近的那一筆；完全沒有紀錄回傳 undefined（呼叫端當成不知道）。 */
export function gyroAt(history, ms) {
  const t = ms + 17;
  let prev = null;
  for (const s of history) {
    if (s.stamp >= t) {
      if (!prev || s.stamp === prev.stamp) return s.gyro;
      return prev.gyro + (t - prev.stamp) / (s.stamp - prev.stamp) * (s.gyro - prev.gyro);
    }
    prev = s;
  }
  return prev ? prev.gyro : undefined;
}

// Interpolate measured quaternions around the event, always including the H
// peak. Stop at the first missing packet. Do not extrapolate a rotating wrist.
export function poseTrace(history, peakMs, peakQ, axes) {
  const before = [], after = [];
  for (const {stamp, q} of history) {
    const dt = stamp - peakMs;
    if (dt && Math.abs(dt) <= 60) (dt < 0 ? before : after).push({dt,q});
  }
  const samples = [{dt:0,q:peakQ}];
  for (const s of before.reverse()) {
    if (samples[0].dt - s.dt > 32) break;
    samples.unshift(s);
  }
  for (const s of after) {
    if (s.dt - samples.at(-1).dt > 32) break;
    samples.push(s);
  }
  if (samples.length < 2) return null;
  return seconds => {
    const t = seconds * 1000;
    if (t <= samples[0].dt) return axes(samples[0].q);
    const i = samples.findIndex(s => s.dt >= t);
    if (i < 0) return axes(samples.at(-1).q);
    const a = samples[i-1], b = samples[i], f = (t-a.dt)/(b.dt-a.dt);
    const sign = a.q.reduce((sum,x,k) => sum+x*b.q[k], 0) < 0 ? -1 : 1;
    const q = a.q.map((x,k) => (1-f)*x + f*sign*b.q[k]);
    const len = Math.hypot(...q);
    return axes(q.map(x => x/len));
  };
}

/* Wi-Fi 偶爾會把一拍的 H 和它的備份一起掉（兩包只差約 5 ms，一次短干擾就兩包都沒了）。
 * 這時用姿態封包重建這一拍：角速度找峰值（前後三筆配拋物線；Q 的角速度晚 17 ms），
 * 峰值前後兩筆姿態之間的轉動就是揮拍方向。387 拍真人紀錄驗證：峰值誤差中位數 0%、方向 3°。
 * stamp：H 的時間戳；after：上一拍的時間戳，之前的動作不算。資料不夠就回傳 null，不猜。 */
export function rebuildHit(history, stamp, after) {
  const from = Math.max(stamp - 330, after < stamp ? after : 0);
  const s = history.filter((x) => x.stamp > from);
  const n = s.filter((x) => x.stamp <= stamp).length;
  let k = 0;
  for (let i = 1; i < n; i++) if (s[i].gyro >= s[k].gyro) k = i;
  // 第一筆就最快：那是上一拍的尾巴，或紀錄不夠長。H 之前 40 ms 沒有姿態：姿態也掉了
  if (!k || stamp - s[n - 1].stamp > 40) return null;
  const a = s[k - 1], b = s[k], c = s[k + 1];
  let at = b.stamp, peak = b.gyro;
  if (c && c.stamp - a.stamp <= 60) {
    const h1 = b.stamp - a.stamp, h2 = c.stamp - b.stamp;
    const s1 = (b.gyro - a.gyro) / h1, s2 = (c.gyro - b.gyro) / h2;
    const slope = (s1 * h2 + s2 * h1) / (h1 + h2), bend = (s1 - s2) / (h1 + h2);
    if (bend > 0) {
      const x = Math.max(-h1 / 2, Math.min(h2 / 2, slope / (2 * bend)));
      at += x; peak += slope * x - bend * x * x;
    }
  }
  const peakMs = Math.round(Math.min(at, stamp) - 17);
  const j = Math.max(1, s.findIndex((x) => x.stamp >= peakMs)), p = s[j - 1], e = s[j];
  const turn = qMul(e.q, qConj(p.q)), len = norm(turn.slice(1));
  if (!(len > 1e-4)) return null;
  const scale = (turn[0] < 0 ? -1 : 1) * peak / len;
  const f = Math.max(0, Math.min(1, (peakMs - p.stamp) / (e.stamp - p.stamp)));
  const sign = p.q.reduce((sum, x, i) => sum + x * e.q[i], 0) < 0 ? -1 : 1;
  const q = p.q.map((x, i) => (1 - f) * x + f * sign * e.q[i]), size = Math.hypot(...q);
  return { peak: Math.round(peak), peakMs, w: turn.slice(1).map((x) => Math.round(x * scale)),
    q: q.map((x) => x / size), mg: Math.max(...s.slice(0, n).map((x) => x.mg)) };
}

export class RacketInput {
  constructor(idx) {
    this.idx = idx;
    this.q = [1, 0, 0, 0];
    this.history = [];
    this.lastTrialMs = null;
    this.lastPeak = null;
    this.recognized = null;
    this.waking = null;
    this.wifi = null;
    this.rBody = [...BOARD.head]; // 球拍軸（握把 -> 拍頭）在板子座標的方向
    this.nBody = [...BOARD.face]; // 拍面法線
    this.yaw0 = 0;
    this.peakFull = null;         // 這位玩家全力揮拍的峰值角速度 (dps)
    this.track = new HeadingTracker();     // 對準螢幕之後，正前方又漂了多少
    this.asides = 0;              // 連續幾下像往左擺拍
    this.powerTrials = [];
    this.calib = CALIB.NEED_UP;
    this.connected = false;
    this.lost = null;             // 伺服器說這支球拍該在、卻沒有資料：{link, usb, rejoins, setup}
    this.keyboard = false;        // 斷線時玩家選擇改用鍵盤；板子接回來就恢復
    this.clock = -Infinity;       // 最近一筆姿態的板子時間，倒退代表重新開機
    this.eventMs = null;          // 板子最近送來的一下（不管算不算揮拍）的峰值時刻
    this.missedMs = null;         // 最近一次補的揮拍（missedSwing）的峰值時刻
    this.radioMs = 0;             // 最近一個 H 的傳輸延遲，補的揮拍沿用
    this.port = null;
    this.uid = null;
    this.info = null;             // {calibrated, hz, dropped, ble 狀態, bleItv 連線間隔 (x1.25 ms)}
    this.zero = null;             // 板子最近一次學到的陀螺儀零點 [x, y, z]（dps）；只拿來寫紀錄，查方向為什麼會漂
    this.gyro = 0;                // 目前角速度大小 (dps)
    this.lastSeen = 0;
    this.lastPoseAt = -Infinity;
    this.lastSwing = null;
    this.onSwing = null;          // (params) => void
    this.onButton = null;         // (kind, message) => void
    this.onRaw = null;            // (values[]) => void
    this.gesture = null;          // 最近一次 DTW 辨識結果 {cls, best, second, d[4], us}
    this.pendingGesture = null;   // 剛收到、等著配給下一個 H 封包的辨識結果
    this.hitStamp = null;         // 最近一個 H 的時間戳
    this.lostHit = null;          // 確定掉了的 H {stamp, radioMs, at}，等下一筆姿態就重建
    this.train = null;            // 樣板狀態 {armed, counts[4], saved, fixUs, f32Us}
    this.onGesture = null;        // () => void
    this.onHitReport = null;      // (gesture 或 null) => void，校正前也能檢驗板端辨識
    this.onReboot = null;         // (之前幾秒沒有資料) => void，板子重新開機、要重新對準螢幕
    this.onTrain = null;          // () => void
  }

  /* 校正結果依板子 UID 存在瀏覽器，下次不用重做（yaw 還是要重新對準） */
  load() {
    this.lastPoseAt = -Infinity;
    this.clock = -Infinity;
    this.eventMs = this.missedMs = null;
    this.recognized = null;
    this.history = [];
    this.lastTrialMs = null;
    this.lastPeak = null;
    this.waking = null;
    this.calib = CALIB.NEED_UP;
    this.peakFull = null;
    this.powerTrials = [];
    this.train = this.gesture = this.pendingGesture = this.lastSwing = null;
    this.track.restart();
    this.rBody = [...BOARD.head];
    this.nBody = [...BOARD.face];
    try {
      const s = JSON.parse(localStorage.getItem(`racket-${this.uid}`));
      // 存的拍軸不符合握法約定（例如以前豎著握校正的）：不用，從步驟 1 重新校正
      if (s && s.r && s.n && fitsBoard(s.r)) {
        this.rBody = s.r; this.nBody = s.n; this.calib = CALIB.NEED_POINT;
        if (s.powerModel === 'transverse' && s.peak >= POWER_FULL_RANGE[0] && s.peak <= POWER_FULL_RANGE[1])
          this.peakFull = s.peak;
      }
    } catch { /* 沒存過 */ }
  }
  save() {
    try { localStorage.setItem(`racket-${this.uid}`, JSON.stringify({ r: this.rBody, n: this.nBody, peak: this.peakFull, powerModel: 'transverse' })); }
    catch { /* 無痕模式等 */ }
  }

  handleLine(line, now) {
    const f = line.split(',');
    this.lastSeen = now;
    switch (f[0]) {
      case 'Q': {
        const q = f.slice(2,6).map(x => x / 1e4);
        if (q.length !== 4 || !(Math.abs(Math.hypot(...q)-1) < 0.02)) break;
        this.checkReboot(+f[1]);
        this.q = q;
        this.lastPoseAt = now;
        if (this.info) this.info.resting = false;
        if (+f[1] <= this.history.at(-1)?.stamp) this.history = [];
        this.history.push({ stamp: +f[1], q, gyro:+f[6], mg:+f[7], at: now });
        if (this.history.length > 32) this.history.shift();
        this.gyro = +f[6];
        if (this.waking) {
          // Picking the racket up can produce several weak alternating peaks.
          // Release the guard early when it is held still for a quarter second.
          const w = this.waking, stamp = +f[1];
          w.start ??= stamp;
          if (stamp - w.last > 45 || this.gyro > 50 || Math.abs(+f[7]-1000) > 150)
            w.still = null;
          else w.still ??= stamp;
          w.last = stamp;
          if (stamp < w.start || stamp-w.start >= 2500 ||
              (w.still !== null && stamp-w.still >= 250)) this.waking = null;
        }
        if (this.lostHit) this.recoverHit(now);
        break;
      }
      case 'H':
        this.handleHit(f.slice(1,11).map(Number), { received: now, stamp: +f[1],
          radioMs: Number(f.find(s => s.startsWith('lagms='))?.slice(6) ?? 0),
          bridgeUs: f.at(-1)?.startsWith('pcus=') ? Number(f.at(-1).slice(5)) : null });
        break;
      case 'L': {
        // 板子每一拍依序送 G、H、L，時間戳相同；橋接程式只替 Wi-Fi 的真實揮拍加 lagms，而且不會改變先後。
        // 所以 L 到了還沒看到同一拍的 H，就確定 H 掉了
        const lag = f.find(s => s.startsWith('lagms='));
        if (lag && +f[1] !== this.hitStamp) this.lostHit = { stamp: +f[1], radioMs: +lag.slice(6), at: now };
        if (this.onLatency && f.length >= 11) {
          const word = k => (+f[k] & 65535) + (+f[k+1] & 65535)*65536;
          this.onLatency({ probe: +f[2] === 1, received: now, stamp: +f[1], sampleUs: word(3),
            dspUs: word(5), dtwUs: word(7), txUs: word(9),
            rttUs: f[11]?.startsWith('rttus=') ? Number(f[11].slice(6)) : null,
            bridgeUs: f.at(-1)?.startsWith('pcus=') ? Number(f.at(-1).slice(5)) : null });
        }
        break;
      }
      case 'B': this.handleButton(+f[2], +f[1]); break;
      case 'C': this.zero = f.slice(2, 5).map((v) => +v / 100); break;      // 板子靜止滿 1 秒，重新學到陀螺儀零點（dps）
      case 'I':
        if (this.uid !== f[1]) { this.uid = f[1]; this.load(); }
        this.info = { fw: +f[2], calibrated: +f[3], hz: +f[4], dropped: +f[5], ble: +f[6] || 0, bleItv: +f[7] || 0,
          resting: !!(+f[9] & 1), rawWifi: !!(+f[9] & 2), trained: f.length > 9 ? (+f[9] >> 4) & 15 : null };
        if (this.info.resting) {
          this.recognized = null;
          this.gyro = 0;
          this.history = [];
          this.lastPeak = null;
          this.waking = {start:null, still:null, last:null};
          this.pendingGesture = null;
        }
        break;
      case 'R': if (this.onRaw) this.onRaw(f.slice(1).map(Number)); break;
      case 'G':                                // 緊接在後面的 H 是同一次揮拍
        this.gesture = { stamp: +f[1], cls: +f[2], best: +f[3], second: +f[4], d: [+f[5], +f[6], +f[7], +f[8]], us: +f[9],
          ageMs: +f[10] || 0 };            // 這次揮拍的峰值其實是多久以前（弱的揮拍板子會先保留一下）
        this.pendingGesture = this.gesture;
        const local = f.find(field => /^local=[1-4]$/.test(field));
        if (local) this.gesture.localCls = Number(local.slice(6));
        if (this.onGesture) this.onGesture();
        break;
      case 'T':
        this.train = { armed: +f[2], counts: [+f[3], +f[4], +f[5], +f[6]], saved: +f[7], fixUs: +f[8], f32Us: +f[9] };
        if (this.onTrain) this.onTrain();
        break;
      default: break;
    }
  }

  /* 板子重新開機過（按了黑色重設鍵、或斷電）：姿態的水平零點換了，以前對準螢幕的方向不能再用，
   * 不重新對準的話，畫面上的拍子和出球方向會整個轉掉。拍軸、拍面、力道是板子和玩家的，沿用。 */
  checkReboot(stamp) {
    const before = this.clock, silent = Math.max(0, this.lastSeen - this.lastPoseAt) / 1000;
    this.clock = stamp;
    if (!(stamp < before - REBOOT_MS)) return;
    this.history = [];
    this.lastSwing = this.lastPeak = this.recognized = this.pendingGesture = this.lostHit = null;
    this.hitStamp = this.eventMs = this.missedMs = this.lastTrialMs = null;
    this.asides = 0;
    this.track.restart();
    if (this.calib <= CALIB.NEED_POINT) return;
    this.calib = CALIB.NEED_POINT;
    this.powerTrials = [];
    this.onReboot?.(silent);
  }

  /* 對準螢幕之後，正前方又漂了多少（弧度，往玩家右邊為正） */
  get aimBias() { return this.track.bias * Math.PI / 180; }

  /* 螢幕現在在韌體世界座標的哪個方位（弧度）：對準時記下的，扣掉之後的漂移。
   * 畫面、擊球判定、出球方向都從這裡換算。以前只有出球方向扣漂移，打幾分鐘後畫面上的拍子就歪了。 */
  get heading() { return this.yaw0 - this.aimBias; }

  /* 韌體世界座標 -> 玩家座標（+X 朝螢幕、+Y 左、+Z 上） */
  toLocal(v, heading = this.heading) {
    const c = Math.cos(heading), s = Math.sin(heading);
    return [c * v[0] + s * v[1], -s * v[0] + c * v[1], v[2]];
  }

  /* 玩家座標 -> three.js 場景座標（玩家 0 面向 -z，玩家 1 面向 +z） */
  toScene(l) {
    return this.idx === 0 ? [-l[1], l[2], -l[0]] : [l[1], l[2], l[0]];
  }

  /* 現在的角速度估計（dps）。Q 封包的角速度濾過波，比姿態慢 17 ms，再加上傳輸時間；
   * 揮拍時上升很快（100 ms 內從 100 到 1000 dps），只看最後一筆，畫面會晚好幾格才知道「拍子在揮」。
   * 照最後兩筆的斜率往前推到現在（now 用收封包的同一個時鐘，毫秒），最多推 45 ms。 */
  liveGyro(now) {
    const h = this.history, b = h.at(-1), a = h.at(-2);
    if (!b) return this.gyro;
    if (!a || b.stamp - a.stamp > 40 || !(b.at >= 0) || !(now >= 0)) return b.gyro;
    const lead = Math.min(45, 17 + Math.max(0, now - b.at));
    return Math.max(0, b.gyro + (b.gyro - a.gyro) / (b.stamp - a.stamp) * lead);
  }

  /* 畫面用的姿態：最新一筆 Q 是 4～23 ms 前量的（52 Hz 加傳輸），揮拍 1000 dps 時拍心已經跑了 20 多公分。
   * 照最後兩筆之間的轉動往前推到現在（最多推 25 ms、30°）。判定用的 trace 仍只用量到的姿態。
   * ahead（毫秒）：只給畫面用，再往前推到這一格真的亮起來的時刻，見 main.js 的 aheadMs。 */
  liveAxes(now, ahead = 0) {
    const h = this.history, b = h.at(-1), a = h.at(-2);
    if (!b || !a || !(b.stamp > a.stamp) || b.stamp - a.stamp > 40 || !(b.at >= 0) || !(now >= 0)) return this.racketAxes();
    const lead = Math.min(25, Math.max(0, now - b.at)) + ahead;
    let d = qMul(b.q, qConj(a.q));                 // 世界座標裡 a → b 的轉動
    if (d[0] < 0) d = d.map((x) => -x);
    const half = Math.acos(Math.min(1, d[0])), s = Math.sin(half);
    const angle = Math.min(2 * half * lead / (b.stamp - a.stamp), (ahead ? 45 : 30) * Math.PI / 180);
    if (s < 1e-6 || angle < 1e-4) return this.racketAxes(b.q);
    const k = Math.sin(angle / 2) / s;
    return this.racketAxes(qMul([Math.cos(angle / 2), d[1] * k, d[2] * k, d[3] * k], b.q));
  }

  /* 引拍時（峰值前 0.3 秒）拍面朝哪個方位：弧度，往自己右邊為正。沒有那時的姿態、或拍面幾乎朝天就是 null */
  faceBefore(peakMs, heading) {
    const at = peakMs - HEADING.backMs;
    const s = this.history.reduce((a, x) => (!a || Math.abs(x.stamp - at) < Math.abs(a.stamp - at) ? x : a), null);
    if (!s || Math.abs(s.stamp - at) > HEADING.backSlack) return null;
    const n = this.toLocal(qRotate(s.q, this.nBody), heading);
    return Math.hypot(n[0], n[1]) > 0.35 ? Math.atan2(-n[1], n[0]) : null;
  }

  /* 目前球拍在場景中的方向：dir = 握把到拍頭，normal = 拍面法線 */
  racketAxes(q = this.q, heading = this.heading) {
    const dir = normalize(this.toScene(this.toLocal(qRotate(q, this.rBody), heading)));
    const n = this.toScene(this.toLocal(qRotate(q, this.nBody), heading));
    const tilt = dot(dir,n);
    return {
      dir, normal: normalize(n.map((x,i) => x - tilt*dir[i])),
    };
  }

  // Average a short, stationary pose window rather than the last packet
  // disturbed by the button press. q and -q represent the same rotation.
  calibrationPose(buttonMs) {
    const newest = this.history.at(-1);
    if (!newest || this.info?.resting || this.gyro > 60) return null;
    const sum = [0,0,0,0];
    if (buttonMs && (buttonMs - newest.stamp > 100 || buttonMs < newest.stamp - 25)) return null;
    let count = 0;
    for (const {q,stamp,gyro,mg} of this.history.slice(-5)) {
      if (newest.stamp - stamp > 90) continue;
      if (gyro > 60 || Math.abs(mg-1000) > 150) return null;
      count++;
      const cosHalf = q.reduce((v,x,k) => v+x*newest.q[k],0);
      if (Math.abs(cosHalf) < Math.cos(3*Math.PI/180)) return null;
      q.forEach((x,k) => { sum[k] += Math.sign(cosHalf)*x; });
    }
    if (buttonMs && count < 3) return null;
    const len = Math.hypot(...sum);
    return sum.map(x => x/len);
  }

  handleButton(kind, buttonMs) {
    let msg;
    const pose = this.calibrationPose(buttonMs);
    if (kind === 2) {                          // 長按：重新校正
      this.lastTrialMs = null;
      this.lastPeak = null;
      this.lastSwing = null;
      this.powerTrials = [];
      this.calib = CALIB.NEED_UP;
      this.peakFull = null;
      msg = '重新校正：請把球拍直直朝上';
    } else if (this.calib === CALIB.NEED_POWER) {
      this.finishPower(POWER_DEFAULT_FULL);    // 不想量：用預設值
      msg = '已跳過力道量測，使用預設值';
    } else if (!pose) {
      msg = '請穩住球拍片刻，再按一下';
    } else if (this.calib === CALIB.NEED_UP) {
      // 此刻「朝上」的那個板子方向就是球拍軸；要跟握法約定（USB 那條長邊的對面朝上）差不多才收
      const up = normalize(qRotate(qConj(pose), [0, 0, 1]));
      if (fitsBoard(up)) {
        this.rBody = up;
        this.calib = CALIB.NEED_POINT;
        msg = '好！接著把球拍指向螢幕';
      } else {
        msg = dot(up, BOARD.head) <= -BOARD.headCos
          ? '拿反了：USB 那條長邊要朝下（在手裡），對面那條長邊朝天花板'
          : '握法不對：手握 USB 插孔那條長邊，對面那條長邊朝天花板，再按一次';
      }
    } else {
      // 指向螢幕：此刻朝上的方向當拍面法線，球拍軸的水平方位當 yaw 零點
      const up = qRotate(qConj(pose), [0, 0, 1]);
      const d = dot(up, this.rBody);
      const n = [up[0] - d * this.rBody[0], up[1] - d * this.rBody[1], up[2] - d * this.rBody[2]];
      const f = qRotate(pose, this.rBody);
      if (norm(n) < 0.85 || Math.hypot(f[0], f[1]) < 0.85) {
        msg = '球拍要放平指向螢幕再按';
      } else if (dot(up, BOARD.face) < BOARD.faceMin) {
        msg = '藍色按鈕那面要朝上（朝天花板）再按';
      } else {
        const first = this.calib !== CALIB.DONE;
        if (first) { this.nBody = normalize(n); this.save(); }
        this.yaw0 = Math.atan2(f[1], f[0]);
        this.track.restart();
        if (this.peakFull) {
          this.calib = CALIB.DONE;
          msg = first ? '校正完成！' : '已重新對準螢幕';
        } else {
          this.calib = CALIB.NEED_POWER;
          this.powerTrials = [];
          this.lastTrialMs = null;
          msg = '好！最後用全力空揮幾下';
        }
      }
    }
    if (this.onButton) this.onButton(kind, msg);
  }

  finishPower(peak) {
    this.peakFull = Math.min(POWER_FULL_RANGE[1], Math.max(POWER_FULL_RANGE[0], Math.round(peak)));
    this.powerTrials = [];
    this.calib = CALIB.DONE;
    this.save();
  }

  /* 掉了的 H 等緊接著的那筆姿態才重建（L 通常就是搭那一包的備份來的，不用多等），峰值兩側才都有資料。
   * 重建的這一拍沒有板子的分類結果，其他都照正常的 H 處理 */
  recoverHit(now) {
    const { stamp, radioMs, at } = this.lostHit, waited = now - at;
    this.lostHit = null;
    const hit = waited <= 100 ? rebuildHit(this.history, stamp, this.hitStamp) : null;
    if (!hit) return;
    this.pendingGesture = { stamp, cls: 0, best: -1, second: -1, d: [-1, -1, -1, -1], us: 0,
      ageMs: stamp - hit.peakMs, rebuilt: true };
    this.handleHit([stamp, hit.peak, ...hit.w, ...hit.q.map((x) => Math.round(x * 1e4)), hit.mg],
      { received: now, stamp, radioMs: radioMs + waited, bridgeUs: null });
  }

  /* 拍子高速掃過球（遊戲已經把球停在拍面上），板子卻沒有送出這一拍：用連續姿態補。
   * 韌體剛送出一下之後，下一下要強 1.5 倍、或轉動方向相反才會再送；往左擺得快、接著往前推，兩個都不成立
   * （12/22 左邊球第 8、9 顆：擺拍 910、781 dps，推 1206、1198 dps，拍子離球 0.1 m，卻沒有揮拍事件）。
   * H 和備份都掉了、連 L 也沒到的那一拍也由這裡補。
   * urgent：球停不住了，比較弱的一下也不再等板子。回傳有沒有補。 */
  missedSwing(now, urgent = false) {
    const h = this.history, last = h.at(-1);
    if (this.calib !== CALIB.DONE || !last || this.pendingGesture || this.lostHit) return false;
    // 只看板子送來的上一下（峰值）之後的動作；Q 的角速度比姿態晚 17 ms
    const since = Math.max(last.stamp - 330, (this.eventMs ?? -Infinity) + 17);
    const hit = rebuildHit(h, last.stamp, since);
    if (!hit || hit.peak < MISSED_DPS) return false;
    const top = hit.peakMs + 17, before = h.filter((x) => x.stamp > since && x.stamp < top), after = h.filter((x) => x.stamp >= top);
    if (!before.length || Math.min(...before.map((x) => x.gyro)) > MISSED_VALLEY * hit.peak) return false;   // 上一下的尾巴
    const drop = after.findIndex((x) => x.gyro < 0.9 * hit.peak);
    if (drop < 0) return false;                                   // 還沒過峰值
    if (!urgent && !(hit.peak >= MISSED_STRONG && after.length > drop + 1)) return false;   // 板子可能正要送
    this.pendingGesture = { stamp: last.stamp, cls: 0, best: -1, second: -1, d: [-1, -1, -1, -1], us: 0,
      ageMs: last.stamp - hit.peakMs, rebuilt: 'missed' };
    this.handleHit([last.stamp, hit.peak, ...hit.w, ...hit.q.map((x) => Math.round(x * 1e4)), hit.mg],
      { received: now, stamp: last.stamp, radioMs: this.radioMs + Math.max(0, now - last.at), bridgeUs: null });
    return true;
  }

  /* H 封包：[t, peak, wx, wy, wz, qw, qx, qy, qz, acc_mg] */
  handleHit(v, timing) {
    this.hitStamp = v[0];
    const peak = v[1];
    // USB 的 G/H 使用同一板端時間。BLE 由橋接端逐包標時，容許通知分批抵達。
    // 120 ms 短於板端兩次揮拍之間的 300 ms 冷卻時間。
    const pending = this.pendingGesture;
    const gap = pending ? v[0] - pending.stamp : NaN;
    const gesture = (gap === 0 || (this.port === 'BLE' && gap > 0 && gap <= 120)) ? pending : null;
    this.pendingGesture = null;
    const stroke = gesture ? (gesture.localCls || gesture.cls) : 0;
    const peakMs = v[0] - (gesture?.ageMs || 0);
    if (gesture?.rebuilt === 'missed') this.missedMs = peakMs;
    else {
      if (timing?.radioMs > 0) this.radioMs = Math.min(40, timing.radioMs);
      if (this.missedMs !== null && Math.abs(peakMs - this.missedMs) <= SAME_SWING_MS) {
        this.onIgnored?.('duplicate', peak, peakMs);              // 這一拍已經用姿態補過了
        return;
      }
    }
    this.eventMs = peakMs;
    const q = [v[5] / 1e4, v[6] / 1e4, v[7] / 1e4, v[8] / 1e4];
    if (!(Math.abs(Math.hypot(...q)-1) < 0.02) || !(peak > 0)) return;
    // A second, unclassified reversal immediately after a recognized hit may
    // exceed the firmware's 750 dps threshold. A distinct recognized return
    // or a more forceful new hit must remain playable.
    const prior = this.recognized, velocity = normalize(v.slice(2,5));
    const since = peakMs - prior?.peakMs;
    const rebound = !stroke && gesture && since > 0 && since < 210 &&
      peak < .9*prior.peak && v[9] < .6*prior.mg && dot(velocity, prior.velocity) < -.25;
    const ignored = rebound ? 'rebound' :
      slowAdjustment(this.history, peakMs, peak, v[9], gesture) ? 'slow' : null;
    this.onHitReport?.(gesture, { ignored, peak, peakMs, mg:v[9] });
    if (ignored) {
      if (rebound) this.gesture = prior.gesture;
      this.onIgnored?.(ignored, peak, peakMs);
      return;
    }
    this.recognized = stroke ? {peak, peakMs, mg:v[9], velocity, gesture} : null;
    if (this.calib < CALIB.NEED_POWER) return;
    if (this.waking) {
      // Keep raw diagnostics available via onHitReport. Only suppress weak
      // pickup movements for gameplay and power calibration.
      this.waking.start ??= peakMs;
      if (peakMs-this.waking.start < 2500 && peak < 750 && v[9] < 1600) return;
      this.waking = null;
    }
    // Older boards can emit a second event during a slow return. Use the
    // sensor frame, so a change of yaw reference cannot flip the comparison.
    if ((this.info?.fw ?? 0) < 15) {
      const axis = normalize(qRotate(qConj(q), v.slice(2,5)));
      const prior = this.lastPeak;
      const dt = peakMs - prior?.peakMs;
      if (dt > 0 && dt <= 950 && prior.peak >= 1000 && peak < 750 && peak < 0.65 * prior.peak) {
        const cos = dot(axis,prior.axis);
        if ((dt <= 900 && cos <= -0.90) || (peak < 0.5 * prior.peak && cos <= -0.50)) return;
      }
      this.lastPeak = {peak, peakMs, axis};
    }
    const heading = this.heading, local = (a) => this.toLocal(a, heading);   // 這一拍從頭到尾用同一個正前方（下面會更新它）
    const w = local([v[2], v[3], v[4]]);
    const r = local(qRotate(q, this.rBody));
    const c = cross(w, r);
    const perp = Math.min(1, norm(c) / (norm(w) || 1));
    // 拍頭速度方向在球拍自己座標的分量 [沿拍桿, 沿拍面法線, 拍面橫向]：拍子轉到別的姿態時，
    // 拍頭速度跟著一起轉（sim.js 的 contactDirection 用它換算接觸那一刻的出球方向）
    const nWorld = local(qRotate(q, this.nBody));
    const nPerp = normalize(nWorld.map((x, k) => x - dot(nWorld, r) * r[k]));
    const cLen = norm(c) || 1;
    const headVel = [dot(c, r) / cLen, dot(c, nPerp) / cLen, dot(c, cross(r, nPerp)) / cLen];
    const effectivePeak = Math.round(peak * perp);
    // The first peak of the last trial can be a backswing. Its stronger
    // follow-up must update the calibration instead of serving the shuttle.
    if (this.calib === CALIB.DONE && this.lastTrialMs !== null && v[0] !== 0 &&
        peakMs >= this.lastTrialMs && peakMs-this.lastTrialMs < 450) {
      if (perp >= PERP_MIN && effectivePeak * POWER_FULL_MARGIN > this.peakFull)
        this.finishPower(effectivePeak * POWER_FULL_MARGIN);
      return;
    }
    if (this.calib === CALIB.NEED_POWER) {     // 校正第 3 步：量全力揮拍的峰值
      if (effectivePeak <= POWER_MIN_DPS || perp < PERP_MIN) {
        this.onButton?.(0, '請揮動拍頭，再試一次');
        return;
      }
      // A preparation and its strike count as one trial. Replace the weaker
      // peak, without extending the grouping window on every follow-through.
      const since = peakMs - this.lastTrialMs;
      if (this.lastTrialMs !== null && since >= 0 && since < 450 && v[0] !== 0) {
        const k = this.powerTrials.length-1;
        this.powerTrials[k] = Math.max(this.powerTrials[k],effectivePeak);
      } else {
        this.lastTrialMs = peakMs;
        this.powerTrials.push(effectivePeak);
      }
      let msg = `第 ${this.powerTrials.length} 下：${effectivePeak} dps`;
      if (this.powerTrials.length >= POWER_SWINGS) {
        // 取最大的那一下再打 95 折：比賽中不會每一拍都揮到極限
        this.finishPower(Math.max(...this.powerTrials) * 0.95);
        msg = `校正完成！你的全力是 ${this.peakFull} dps`;
      }
      if (this.onButton) this.onButton(0, msg);
      return;
    }
    const overhead = r[2] > 0.5;
    const previous = this.lastSwing;
    const gapMs = peakMs - previous?.peakMs;
    if (gapMs > 0 && gapMs < 300 && previous.effectivePeak >= 750 && !previous.prepare &&
        effectivePeak < previous.effectivePeak * 0.65) return;
    let full = this.peakFull ?? POWER_DEFAULT_FULL;
    const candidate = Math.min(POWER_FULL_RANGE[1], Math.round(effectivePeak * POWER_FULL_MARGIN));
    if (candidate > full) {
      full = candidate;
      this.peakFull = full;
      this.save();
    }
    const power = Math.min(1, Math.max(0, (effectivePeak - POWER_MIN_DPS) / (full - POWER_MIN_DPS)));

    // 拍頭速度方向 = 角速度 x 球拍軸。如果轉動大部分是繞著球拍軸自己轉（轉手腕），
    // 拍頭其實沒什麼移動，算出來的方向只是雜訊：改用依握拍高度決定的預設方向。
    const reliable = perp >= PERP_MIN;
    // 預設方向優先用板子辨識出的揮拍種類，沒有的話看球拍是不是舉高的
    const vel = reliable ? normalize(c) : (STROKE_DIR[stroke] ?? (overhead ? STROKE_DIR[1] : STROKE_DIR[2]));

    // 上下方向以重力為基準，很可靠；左右 / 前後方向靠陀螺儀積分，會漂。漂了多少由 heading.js 追，heading 已經扣掉了。
    const horiz = Math.hypot(vel[0], vel[1]);
    const swung = Math.atan2(-vel[1], vel[0]);      // 水平方向角，往自己右邊為正
    let phi = 0, aside = false, prepare = false, scoop = false;    // 方向不可信的時候：當成正前方
    if (reliable && horiz > 0.3) {
      phi = sideways(swung * 180 / Math.PI) * Math.PI / 180 * Math.min(1, power / AIM_POWER_TRUST);
      // 只是把拍子移到左邊準備反手：球在左邊時不當成揮拍（sim.js 的 boardRejection）
      aside = power <= ASIDE_POWER && movesAside([horiz * Math.cos(swung), horiz * Math.sin(swung), vel[2]], headVel[1]);
      this.asides = aside ? this.asides + 1 : 0;
      scoop = aside && r[2] < SCOOP_Y;
      prepare = aside && !scoop && this.asides <= ASIDE_MAX;
      // 用這一拍追漂移。擺拍、往左撈、反手（背面在前）不算：反手本來就是從左往右掃，
      // 左邊球練習打完，估計會被拉偏 20～40°，接下來的正手就全部偏掉
      if (!prepare && !scoop && headVel[1] >= 0) {
        const turned = this.yaw0 - heading, back = this.faceBefore(peakMs, heading);
        this.track.update((swung + turned) * 180 / Math.PI, back === null ? null : (back + turned) * 180 / Math.PI, power);
      }
    }
    const dir = [horiz * Math.cos(phi), horiz * Math.sin(phi), vel[2]];

    // A fast H can arrive before the next 52 Hz Q. Refresh the contact
    // trajectory while this swing is pending, without spanning a data gap.
    const history = this.history;
    const axes = sample => this.racketAxes(sample, heading);
    let latest, measured;
    const trace = gesture && (seconds => {
      if (latest !== history.at(-1) && (!latest || latest.stamp < peakMs+60)) {
        latest = history.at(-1);
        measured = poseTrace(history, peakMs, q, axes);
      }
      // 附上那一刻的角速度大小：判定只認拍子真的在揮的時段（sim.js 的 HIT.activeDps），畫面也用同一個門檻
      return { ...(measured ? measured(seconds) : axes(q)), gyro: gyroAt(history, peakMs + seconds * 1000) };
    });
    // 量到哪裡了（相對峰值的毫秒）：之後的姿態還沒收到，trace 只是撐著最後一筆。
    // 角速度晚 17 ms（濾波），所以再扣 17 ms 才是姿態和角速度都量到的
    if (trace) trace.known = () => (history.at(-1)?.stamp ?? peakMs) - 17 - peakMs;
    const untrained = gesture ? gesture.d.every(d => d === -1) : this.info?.trained === 0;
    const estimate = !stroke && untrained ? estimateStroke(r[2], vel[2], perp, effectivePeak) : 0;
    const pose = axes(q);                           // H 封包在揮拍峰值記下的姿態
    const params = {
      power, peak, effectivePeak, peakMs, trace, headVel, aside, prepare,
      face: pose.normal,                           // 跟 headVel 同一刻的拍面法線（場景座標），出球方向用（sim.js 的 faceLaunch）
      twistOnly: (!reliable && effectivePeak <= POWER_MIN_DPS) || effectivePeak < 210,
      overhead, accG: v[9] / 1000,
      stroke, strokeName: STROKE_NAMES[stroke] ?? '', estimate, gesture, timing,
      age: ((gesture?.ageMs || 0) + Math.max(0, timing?.radioMs || 0)) / 1000 +
        Math.max(0, timing?.bridgeUs || 0) / 1e6,
      // 物理式擊球用（sim.js 的 physicsHit）：拍頭速度方向 [往球網, 往自己右邊, 往上]、拍頭有多高
      dir,
      headY: r[2], pose,
      // 以下只用來顯示與記錄
      up: vel[2], upRaw: vel[2], side: dir[1], forward: dir[0],
      perp, rawDir: [vel[0], -vel[1], vel[2]], raw: v.slice(1, 9), turn: (this.yaw0 - heading) * 180 / Math.PI,
    };
    if (!params.twistOnly) this.lastSwing = params;
    if (this.onSwing) this.onSwing(params);
  }
}

/* 與 bridge.py 的 WebSocket 連線，自動重連 */
export class BoardLink {
  constructor(rackets, onStatus) {
    this.rackets = rackets;
    this.onStatus = onStatus;
    this.ws = null;
    this.connected = false;
    this.connect();
  }

  connect() {
    const ws = new WebSocket(`ws://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => { this.connected = true; this.onStatus?.(); };
    ws.onclose = () => {
      this.connected = false;
      for (const r of this.rackets) { r.connected = false; r.pendingGesture = null; }
      this.onStatus?.();
      setTimeout(() => this.connect(), 1000);
    };
    ws.onmessage = (ev) => {
      const d = ev.data;
      if (d[0] === '{') {
        const s = JSON.parse(d);
        if (s.type === 'status') {
          // 橋接程式回報網頁檔案的版本：跟這個分頁載入時不一樣，表示程式更新過了，自動重新整理
          if (s.build) {
            if (this.build && this.build !== s.build) { location.reload(); return; }
            this.build = s.build;
          }
          for (const r of this.rackets) { r.connected = false; r.port = r.lost = null; }
          for (const l of s.lost ?? []) if (this.rackets[l.idx]) this.rackets[l.idx].lost = l;
          for (const b of s.boards) {
            const r = this.rackets[b.idx];
            if (r) {
              r.connected = b.open; r.port = b.port;
              if (b.open) r.keyboard = false;
              r.wifi = b.port === 'Wi-Fi' ? {lost:b.wifiLost, recovered:b.wifiRecovered || 0,
                drops:b.boardDrops, control:!!b.usbControl} : null;
              if (b.uid && b.uid !== r.uid) { r.uid = b.uid; r.info = null; r.load(); }
            }
          }
          for (const r of this.rackets) if (!r.connected) {
            r.pendingGesture = null; r.history = []; r.lastSwing = r.lastPeak = r.waking = r.recognized = null;
          }
          this.onStatus?.();
        }
        return;
      }
      const bar = d.indexOf('|');
      const r = this.rackets[+d.slice(0, bar)];
      if (r) r.handleLine(d.slice(bar + 1), performance.now());
    };
  }

  send(idx, cmd) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(`${idx}|${cmd}`);
  }
}
