/* check.js - 逐步驗證第 1 步「揮拍檢查」的判定邏輯（不碰畫面，可以用 node 測試）。
 * 不發球，照提示擺姿勢、揮拍，比對程式量到的跟你實際做的：
 *   姿態：畫面上的拍子方向和手上的板子一不一樣（校正對不對）
 *   偵測：揮一下是不是剛好記一下（不漏記、不重複）
 *   方向：往下壓、往前平揮、往上撈，量到的拍頭速度方向對不對
 *   力道：輕揮是不是比較小
 *   誤觸發：沒揮的時候會不會亂記
 * 方向一律用玩家座標 [往前(朝螢幕), 往右, 往上]。 */

const DEG = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const CHECK = {
  poseTol: 25,        // 姿態誤差幾度內算對準
  holdSec: 1,         // 對準後要維持幾秒
  poseTimeout: 20,    // 幾秒內沒對準就算沒通過
  doubleSec: 0.4,     // 兩次偵測間隔比這短，當成同一下被記了兩次
  pauseSec: 2.5,      // 每一項做完，結果停留幾秒再換下一項
  swingTimeout: 45,   // 揮拍項目幾秒內沒做完就結束（例如輕揮根本偵測不到時，不會卡住）
  downMax: 0,         // 高手揮拍：拍頭速度仰角要小於 0°（往下）
  flatMax: 30,        // 平抽：仰角在 ±30° 內
  upMin: 15,          // 低手挑球：仰角至少 +15°
  gentleMax: 0.5,     // 輕揮：力道要在 50% 以下
};

export const CHECK_ITEMS = [
  { key: 'up', kind: 'pose', name: '拍頭朝上', how: '照打球的握法，把板子<b>豎直、拍頭朝天花板</b>，停住', target: [0, 0, 1] },
  { key: 'front', kind: 'pose', name: '拍頭指向螢幕', how: '把板子<b>放平、拍頭指向螢幕</b>，停住', target: [1, 0, 0] },
  { key: 'down', kind: 'pose', name: '拍頭朝下', how: '手放鬆，<b>拍頭朝地板</b>，停住', target: [0, 0, -1] },
  { key: 'right', kind: 'pose', name: '拍頭朝右', how: '把板子<b>放平、拍頭指向你的右手邊</b>，停住', target: [0, 1, 0] },
  { key: 'overhead', kind: 'swing', rule: 'down', n: 5, name: '高手揮拍', how: '拍子舉過頭，<b>往前下壓</b>（像殺球），每下之間停 2 秒' },
  { key: 'drive', kind: 'swing', rule: 'flat', n: 5, name: '平抽', how: '拍子在胸前，<b>往前平平揮出</b>，每下之間停 2 秒' },
  { key: 'lift', kind: 'swing', rule: 'up', n: 5, name: '低手挑球', how: '拍頭朝下，<b>由下往前上撈</b>，每下之間停 2 秒' },
  { key: 'gentle', kind: 'swing', rule: 'gentle', n: 3, name: '輕揮', how: '像吊球、放小球那樣<b>輕輕往前送</b>，每下之間停 2 秒' },
  { key: 'still', kind: 'still', sec: 10, name: '不揮拍',
    how: '拿著板子<b>走兩步、轉轉手腕、把拍子慢慢舉起再放下</b>，但不要揮出去' },
];

const norm = (v) => Math.hypot(...v);
export const elevation = (dir) => Math.asin(clamp(dir[2] / (norm(dir) || 1), -1, 1)) * DEG;
export function angleTo(a, b) {
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / ((norm(a) || 1) * (norm(b) || 1));
  return Math.acos(clamp(c, -1, 1)) * DEG;
}

/* 把方向說成人看得懂的話：「仰角 +62°、偏右 15°」 */
export function describe(dir) {
  const el = Math.round(elevation(dir));
  if (Math.abs(el) >= 75) return el > 0 ? `幾乎朝上（仰角 +${el}°）` : `幾乎朝下（仰角 ${el}°）`;
  const az = Math.round(Math.atan2(dir[1], dir[0]) * DEG);
  const facing = Math.abs(az) > 135 ? '朝背後' : Math.abs(az) <= 10 ? '朝前' : `${az > 0 ? '偏右' : '偏左'} ${Math.abs(az)}°`;
  return `仰角 ${el >= 0 ? '+' : ''}${el}°、${facing}`;
}

const signed = (el) => `${el >= 0 ? '往上' : '往下'} ${Math.abs(Math.round(el))}°`;

/* 一下揮拍符不符合這一項的要求。s = { power, el, twist } */
export function judgeSwing(item, s) {
  if (s.twist) return { ok: false, why: '拍頭幾乎沒移動（像只在轉手腕）' };
  switch (item.rule) {
    case 'down': return s.el < CHECK.downMax ? { ok: true } : { ok: false, why: `量到拍頭${signed(s.el)}，應該往下` };
    case 'flat': return Math.abs(s.el) <= CHECK.flatMax ? { ok: true } : { ok: false, why: `量到拍頭${signed(s.el)}，應該接近水平` };
    case 'up': return s.el >= CHECK.upMin ? { ok: true } : { ok: false, why: `量到拍頭${signed(s.el)}，應該往上` };
    case 'gentle': return s.power <= CHECK.gentleMax ? { ok: true }
      : { ok: false, why: `力道 ${Math.round(s.power * 100)}%，輕揮應該在 ${CHECK.gentleMax * 100}% 以下` };
    default: return { ok: true };
  }
}

export class SwingCheck {
  constructor(items = CHECK_ITEMS) {
    this.items = items;
    this.idx = 0;
    this.results = [];
    this.cur = null;
    this.pauseUntil = null;
    this.lastNow = null;
  }

  get item() { return this.items[this.idx] ?? null; }
  get finished() { return this.idx >= this.items.length; }
  get passed() { return this.finished && this.results.every((r) => r.pass); }
  get paused() { return this.pauseUntil !== null; }

  fresh(now) {
    return { t0: now, swings: [], count: 0, misses: 0, falseTriggers: 0, holdFrom: null,
      err: null, local: null, best: Infinity, bestLocal: null };
  }

  /* 每個畫格呼叫一次。now：秒；local：目前拍子方向（沒有資料時 null）；
   * ready：板子連著而且校正完成，沒準備好時計時暫停。 */
  update(now, local, ready) {
    const dt = this.lastNow === null ? 0 : now - this.lastNow;
    this.lastNow = now;
    if (this.finished) return;
    if (this.paused) {
      if (now >= this.pauseUntil) { this.pauseUntil = null; this.idx++; this.cur = null; }
      return;
    }
    if (!ready) { if (this.cur) this.cur.t0 += dt; return; }
    if (!this.cur) this.cur = this.fresh(now);
    const it = this.item, c = this.cur;
    if (it.kind === 'pose') {
      if (local) {
        const err = angleTo(local, it.target);
        c.err = err; c.local = local;
        if (err < c.best) { c.best = err; c.bestLocal = local; }
        if (err <= CHECK.poseTol) {
          c.holdFrom ??= now;
          if (now - c.holdFrom >= CHECK.holdSec) {
            this.finish(now, true, `${(now - c.t0).toFixed(1)} 秒對準，誤差 ${Math.round(err)}°`);
            return;
          }
        } else c.holdFrom = null;
      }
      if (now - c.t0 >= CHECK.poseTimeout) {
        const seen = c.bestLocal ? `量到最接近的是${describe(c.bestLocal)}（差 ${Math.round(c.best)}°）` : '沒有收到拍子姿態';
        this.finish(now, false, `${CHECK.poseTimeout} 秒內沒對準：${seen}`);
      }
    } else if (it.kind === 'swing' && (c.misses >= it.n || now - c.t0 >= CHECK.swingTimeout)) {
      this.finishSwings(now, c.misses >= it.n ? '提早結束' : `${CHECK.swingTimeout} 秒時間到`);
    } else if (it.kind === 'still' && now - c.t0 >= it.sec) {
      const n = c.falseTriggers;
      this.finish(now, n === 0, n === 0 ? `${it.sec} 秒內沒有誤觸發` : `誤觸發 ${n} 次`);
    }
  }

  /* 程式收到一下揮拍。s = { power, el, twist, stroke }；回傳這一下的判定（給畫面顯示） */
  swing(now, s) {
    if (this.finished || this.paused || !this.cur) return null;
    const it = this.item, c = this.cur;
    if (it.kind === 'still') {
      const rec = { ...s, t: now, ok: !!s.twist, why: s.twist ? '拍頭移動太小，遊戲本來就不算' : '沒揮卻被當成揮拍' };
      if (!s.twist) c.falseTriggers++;
      c.swings.push(rec);
      return rec;
    }
    if (it.kind !== 'swing') return null;           // 擺姿勢時的動作不算
    const prev = c.swings.at(-1);
    const double = !!prev && now - prev.t < CHECK.doubleSec;
    const j = double ? { ok: false, why: '同一下被記了兩次' } : judgeSwing(it, s);
    const rec = { ...s, t: now, double, ok: j.ok, why: j.why };
    c.swings.push(rec);
    if (!double) c.count++;
    if (c.count >= it.n) this.finishSwings(now);
    return rec;
  }

  /* 玩家按 M：揮了但畫面沒有記到 */
  miss() {
    if (this.paused || !this.cur || this.item?.kind !== 'swing') return false;
    this.cur.misses++;
    return true;
  }

  finishSwings(now, stopped = null) {
    const it = this.item, c = this.cur, real = c.swings.filter((s) => !s.double);
    const ok = real.filter((s) => s.ok).length, doubles = c.swings.length - real.length;
    const pass = !stopped && c.misses === 0 && doubles === 0 && ok >= it.n - 1;
    const whys = [...new Set(c.swings.filter((s) => !s.ok).map((s) => s.why))];
    const parts = stopped ? [stopped, `只偵測到 ${c.count}/${it.n}`] : [`偵測 ${c.count}/${it.n}`];
    if (c.misses) parts.push(`漏記 ${c.misses} 下`);
    if (doubles) parts.push(`重複記 ${doubles} 次`);
    if (c.count) parts.push(`${it.rule === 'gentle' ? '力道' : '方向'}正確 ${ok}/${c.count}`);
    this.finish(now, pass, parts.join('，') + (whys.length ? `（${whys.join('；')}）` : ''));
  }

  finish(now, pass, detail) {
    const it = this.item, c = this.cur;
    const r2 = (v) => Math.round(v * 100) / 100;
    this.results.push({ key: it.key, name: it.name, kind: it.kind, pass, detail,
      count: c.count, misses: c.misses, falseTriggers: c.falseTriggers,
      err: c.err === null ? null : Math.round(c.err), best: Number.isFinite(c.best) ? Math.round(c.best) : null,
      bestLocal: c.bestLocal?.map(r2) ?? null,
      swings: c.swings.map((s) => ({ el: Math.round(s.el), power: r2(s.power), twist: !!s.twist,
        double: !!s.double, ok: s.ok, stroke: s.stroke ?? 0 })) });
    this.pauseUntil = now + CHECK.pauseSec;
  }
}
