/* heading.js - 追「正前方」漂到哪裡去了。
 *
 * 板子沒有用磁力計，水平方位全靠陀螺儀積分，每揮一下就多轉一點。12/21～12/23 玩家 1 的 27 段紀錄，
 * 平均每拍往右多轉 0.4°（跟揮拍次數比跟時間更有關係）；12/23 00:39 那場打 8 分鐘轉了約 80°，
 * 揮動方向、引拍的拍面、擊球的拍面一起轉。
 * 以前拿最近 12 拍的平均當正前方。方位一直在漂，平均就一直慢半拍：球固定偏右，站在右邊往左打，有一半過不去。
 *
 * 現在用卡爾曼濾波同時估三個量（單位都是度，往玩家右邊為正）：
 *   x[0] 正前方現在偏了幾度    x[1] 每揮一拍會再漂幾度    x[2] 這位玩家引拍時，拍面比正前方偏幾度（每個人不一樣）
 * 每一拍有兩個量測：
 *   揮動方向           = x[0] + 玩家想打左還是打右
 *   峰值前 0.3 秒的拍面 = x[0] + x[2] + 雜訊。跟想打哪一邊幾乎無關（1,077 拍的相關 0.09），連續往左打也不會被當成漂移。
 * 重播同一批紀錄（1,762 拍，node tools/swing_twin/heading.mjs）：固定偏差 −5.5° → −0.3°，誤差中位數 8.3° → 5.6°；
 * 連續 6 拍故意往左 35° 會被帶走約 7°。 */
export const HEADING = {
  habit: -5, startSd: [20, 1, 20],     // 30 段紀錄的實際分布：對準後第一拍偏 6° ± 17°，每拍漂 0.4° ± 0.5°（最快 1.6°），引拍拍面 −5° ± 17°
  // 每一拍，偏角和漂移速度自己會亂走多少。漂移速度的起始範圍和亂走原本是 0.8、0.05，12/23 早上那場每拍漂 1.35°，追得太慢，中途落後 25°。
  // 改成 1、0.1：那一場的誤差中位數 12.6° → 8.5°，其他 29 段 6.3° → 5.7°；代價是連續 6 拍故意打左邊會多被帶走約 1°，再大就超過 13°
  walk: [1.5, 0.1, 0],
  swingSd: 24, faceSd: 28,   // 兩個量測的散布（揮動方向的散布包含玩家故意打左打右）
  minPower: 0.3,             // 比這輕的揮拍方向不可靠，不拿來追
  trust: 0.6,                // 力道低於這個值，揮動方向的誤差照比例放大
  backMs: 290, backSlack: 20,   // 引拍的拍面看峰值前幾 ms，容許差多少
  odd: 60, oddRun: 4, oddFocus: 0.94,   // 差 60° 以上先不信；連續 4 拍都這樣、方向又一致，才是正前方真的錯了
};
const RAD = Math.PI / 180, wrap = (a) => a - 360 * Math.round(a / 360);

/* 揮動方向離正前方 off 度，出球左右算幾度。45° 以內照算；再大，多半是正前方還沒估準，慢慢收回來，正後方當成直球。
 * 真人 1,265 拍事後看：量到 50～60° 的，想打的平均 49°；60～75° 的 35°，75～90° 的 27°。 */
export const sideways = (off) => Math.sign(off) * Math.min(Math.abs(off), 60 - Math.abs(off) / 3);
const mean = (list) => [Math.cos, Math.sin].map((f) => list.reduce((s, a) => s + f(a * RAD), 0) / list.length);

export class HeadingTracker {
  constructor() { this.restart(); }

  /* 重新對準螢幕、換球拍：從頭學。每次握法、站的角度都不一樣，帶著上一段學到的漂移速度和引拍習慣，誤差反而大 1.5° */
  restart(bias = 0) {
    this.x = [bias, 0, HEADING.habit];
    this.P = HEADING.startSd.map((sd, i) => [0, 1, 2].map((j) => (i === j ? sd * sd : 0)));
    this.odd = [];
  }

  /* 正前方偏了幾度 */
  get bias() { return wrap(this.x[0]); }

  /* 揮了一拍。swing：量到的揮動方向，face：引拍時的拍面方位（沒有就 null），都還沒扣掉偏角 */
  update(swing, face, power) {
    const H = HEADING, { x, P } = this;
    x[0] += x[1];
    P[0][0] += 2 * P[0][1] + P[1][1];                       // 先把「每拍漂幾度」加進偏角
    P[0][1] = P[1][0] += P[1][1];
    P[0][2] = P[2][0] += P[1][2];
    H.walk.forEach((sd, k) => { P[k][k] += sd * sd; });
    if (!(power >= H.minPower)) return;
    const miss = wrap(swing - x[0]);
    if (Math.abs(miss) > H.odd) {
      this.odd = [...this.odd, swing].slice(-H.oddRun);
      const [c, s] = mean(this.odd);
      if (this.odd.length === H.oddRun && Math.hypot(c, s) > H.oddFocus) this.restart(Math.atan2(s, c) / RAD);
      return;
    }
    this.odd = [];
    // 差得越多越不信（故意打偏的），越輕也越不信
    this.#measure([1, 0, 0], miss, Math.max(H.swingSd, Math.abs(miss)) * Math.max(1, H.trust / power));
    if (face === null) return;
    const off = wrap(face - x[0] - x[2]);
    if (Math.abs(off) <= H.odd) this.#measure([1, 0, 1], off, Math.max(H.faceSd, Math.abs(off)));
  }

  /* 卡爾曼更新：量測 = h·x，實際量到的跟預測差 miss，標準差 sd */
  #measure(h, miss, sd) {
    const { x, P } = this, ph = P.map((row) => row.reduce((s, v, k) => s + v * h[k], 0));
    const sum = ph.reduce((s, v, k) => s + v * h[k], 0) + sd * sd;
    for (let i = 0; i < 3; i++) {
      x[i] += ph[i] / sum * miss;
      for (let j = 0; j < 3; j++) P[i][j] -= ph[i] * ph[j] / sum;
    }
  }
}
