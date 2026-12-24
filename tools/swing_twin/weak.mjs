/* weak.mjs - 針對弱點的模擬：把真人比賽的揮拍（真實姿態、真實時機）拿來打三種弱點球，比較新舊規則。
 * 用法：node tools/swing_twin/weak.mjs [--era=1～5] [--rules=1～5] [--only=match,serve,control,curve] [--check] [參數=值 ...]
 *   match    重播比賽裡的每一拍：打到、進場、時間窗（揮拍往前、往後挪多少毫秒還打得到）
 *   serve    發球機的弱點球（FEEDS 的 body / right / short）× 真人的揮拍，揮拍時刻 = 遊戲提示的時刻 + 這一拍當時的早晚
 *   control  不該打到的揮拍：揮法跟球的高度對不上、太早、太晚
 *   curve    揮拍時刻（相對提示）對打到率，跟真人實際揮在哪裡並排
 *   --era    重播哪個時期打的比賽：1（預設）12/22 11:03～12:32 的 150 拍，2、3、4 是 12:32、13:46、14:55 的規則上線後，5 是現在的規則上線後
 *   --rules  用哪個時期的規則判定：1 是 12/22 11:41 的，2 是 12:32 的，3 是 13:46 的，4 是 14:55 的，5（預設）是現在的
 *   --check  用當時的規則重播，對照真實結果，確認分身準不準
 *   參數=值  改 RACKET / PLAYER / HIT 裡任何一個值再跑，例如 armRaise=0.3 humanSpeed=6 step=0
 * 跟 match.mjs 不同：角色從真正的位置出發（接發球站位、或上一拍之後往中間跑到的地方），並帶著當時學到的左右偏差。 */
import { loadRows, extractSwings, calibrate } from './data.mjs';
import { makeRacket, swingProfile, seeded, sendSwing, poseFn } from './twin.mjs';
import { Game, PLAYER, HIT, FEEDS, predict } from '../../pc/web/js/sim.js';
import { RACKET } from '../../pc/web/js/racket.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const G = 9.81, DRAG = 0.215;
const GRIP_OK = 1797898900;      // 12/22 08:21 起握法、校正都對
const MATCHES = 1797908620;      // 12/22 11:03:40 起的幾場對電腦
const DEPLOYED = 1797913945;     // 12/22 12:32:25 胸口、右邊、短球的規則上線：之後的揮拍是照新規則的提示打的
const LEFT_SIDE = 1797918379;    // 12/22 13:46:19 左邊反手、接殺、發球站位的規則上線
const PREPARE = 1797922556;      // 12/22 14:55:55 往左擺拍不算揮拍、接殺先站中間的規則上線
const LATEST = 1797932151;       // 12/22 17:35:51 揮拍時跨一步去碰球、挑球有自己的力道和角度的規則上線
const SCOOP = 1797963745;        // 12/23 由下往上撈時手會抬高的規則上線
/* 每個時期當時的規則（跟現在不同的部分）。receiveSide：真人接發球站在發球方的斜對角（-1）；
 * 舊版有錯，站在同一側（1），每次接發球都要橫跑 2.4 m。backSide 99 = 沒有反手站位。asideDeg 999 = 往左擺拍也算揮拍。
 * 殺球在這裡都當成一般的球（沒有預告），所以接殺的站位跟規則時期無關。 */
const FIFTH = { armScoop: 0 };     // 由下往上撈時不多搆
const FOURTH = { ...FIFTH, step: 0, activeSoft: 400, lobUp: [9, 10] };       // 不跨步；輕的揮拍也要 400 dps 以上才算在揮；沒有挑球的規則（出球的鉛直分量不會超過 1）
const THIRD = { ...FOURTH, asideDeg: 999 };
const SECOND = { ...THIRD, receiveZ: 3.4, receiveSide: 1, backSide: 99, armDrop: 0 };
export const OLD = { ...SECOND, armRaise: 0, humanSpeed: 4.3, trackLead: 0, stanceMax: 1.2, receiveZ: 4.0, receiveMinT: 0 };
let receiveSide = -1;
const NOW = Object.fromEntries(Object.keys(OLD).map((k) => [k, k === 'receiveSide' ? receiveSide : [RACKET, PLAYER, HIT].find((t) => k in t)[k]]));
export const ERAS = { 1: { from: MATCHES, to: DEPLOYED, rules: OLD }, 2: { from: DEPLOYED, to: LEFT_SIDE, rules: SECOND },
  3: { from: LEFT_SIDE, to: PREPARE, rules: THIRD }, 4: { from: PREPARE, to: LATEST, rules: FOURTH }, 5: { from: LATEST, to: SCOOP, rules: FIFTH }, 6: { from: SCOOP, to: Infinity, rules: NOW } };

export function setParams(o) {
  for (const [k, v] of Object.entries(o)) {
    if (k === 'receiveSide') { receiveSide = v; continue; }
    const t = [RACKET, PLAYER, HIT].find((x) => k in x);
    if (!t) throw new Error(`沒有這個參數：${k}`);
    t[k] = v;
  }
}

/* 把球沿軌跡倒推回對方出手（z ≤ −back）的那一刻 */
function rewind(ball, back = 2.5, maxT = 2.4, h = 1 / 480) {
  const p = ball.slice(0, 3), v = ball.slice(3, 6);
  let t = 0;
  while (t < maxT && p[2] > -back && p[1] < 12) {
    const k = DRAG * Math.hypot(...v);
    v[0] += k * v[0] * h; v[1] += (G + k * v[1]) * h; v[2] += k * v[2] * h;
    for (let i = 0; i < 3; i++) p[i] -= v[i] * h;
    t += h;
  }
  return { p, v, t };
}

/* 比賽中的每一拍，加上：start 角色出發的位置、first 是不是接發球、bias 當時學到的左右偏差、lead 揮拍峰值比預定時刻晚多少秒 */
export function loadMatch(path = join(here, '../../pc/logs/swings.jsonl'), since = MATCHES, until = DEPLOYED) {
  const rows = loadRows(path), all = extractSwings(rows, { since: GRIP_OK });
  calibrate(all);
  const diag = rows.filter((r) => r.k === 'whiff' && r.diag?.stanceBias !== undefined);
  let bias = 0;
  for (const s of all) {
    if (!s.trail || !s.calib) continue;
    const pose = poseFn(s);
    s.bias = bias;
    const most = s.t < DEPLOYED ? OLD.stanceMax : HIT.stanceMax;
    if (s.phase === 'rally' && s.power >= HIT.stanceMinPower)
      bias = Math.max(-most, Math.min(most, bias + HIT.stanceRate * (pose(0).dir[0] - pose(-HIT.stanceLead).dir[0] - bias)));
    const w = diag.find((r) => r.t >= s.t && r.t - s.t < 0.5);
    if (w) bias = w.diag.stanceBias;                     // 紀錄裡有當時真正的值就用它
  }
  const points = rows.filter((r) => r.k === 'point').map((r) => r.t), list = [];
  let prev = null;
  for (const s of all) {
    if (s.phase === 'serve') { prev = { t: s.t, pl: s.pl }; continue; }
    if (!s.trail || !s.calib || !s.ball || !s.pl || !s.outcome || s.drill) continue;
    const r = rewind(s.ball), launch = s.t - r.t, lastPoint = points.filter((t) => t < s.t).at(-1) ?? 0;
    s.first = !(prev && prev.t > lastPoint && prev.t < launch);
    if (s.first) s.serveX = r.p[0] >= 0 ? 1.2 : -1.2;
    else {
      const dx = -prev.pl[0], dz = PLAYER.baseZ - prev.pl[1], d = Math.hypot(dx, dz);
      const f = d ? Math.min(1, (s.t < DEPLOYED ? OLD.humanSpeed : PLAYER.humanSpeed) * Math.max(0, launch - prev.t) / d) : 1;
      s.start = [prev.pl[0] + dx * f, prev.pl[1] + dz * f];
    }
    if (s.outcome.k === 'hit') prev = { t: s.t, pl: s.pl };
    // 很輕的動作是引拍，不算；低手往上挑本來就轉得慢，輕的也算
    if (s.t < since || s.t >= until || !(s.power > 0.3 || s.headY < -0.1 && s.dir[2] > 0.1 && s.power > 0.1)) continue;
    const a = (s.age ?? 30) / 1000;
    s.y0 = s.ball[1] - s.ball[4] * a; s.z0 = s.ball[2] - s.ball[5] * a;       // 揮拍峰值那一刻的球
    s.stroke3 = s.headY > 0.5 ? 'over' : s.headY < -0.3 ? 'low' : 'flat';
    list.push(s);
  }
  return list;
}

/* 重播一拍。launch：改打這顆球 {p, v}（發球機的球），揮拍峰值在預定擊球時刻之後 lead 秒；shift：再往後挪幾秒。
 * when：不看提示，直接指定峰值在對方出手後幾秒；from：角色從哪裡出發 [x, z]；rally：這顆不是接發球。 */
export function replay(s, { shift = 0, launch = null, lead = 0, feed = null, radioMs = 4, assist = s.assist ?? 0.3, when = null, from = null, rally = false } = {}) {
  const b = launch ?? rewind(s.ball), age = s.age ?? 30;
  const g = new Game({ rng: seeded(7) });
  g.ai = [false, true]; g.feed = feed; g.reset(); g.feedKind = feed; g.drainEvents();
  const pl = g.players[0];                               // reset 會重建角色
  g.humanAssist = assist;
  g.stanceBias = [Math.max(-HIT.stanceMax, Math.min(HIT.stanceMax, s.bias ?? 0)), 0];
  const start = from ? from : launch ? [0, null] : s.first ? [receiveSide * s.serveX, null] : s.start;
  pl.x = pl.tx = start[0]; pl.z = pl.tz = start[1] ?? PLAYER.receiveZ;
  const pr = swingProfile(s);
  const text = (q) => q.map((v) => Math.round(v * 1e4)).join(',');
  const begin = (r, pose) => {                            // 對方出手的那一刻
    Object.assign(g, { phase: 'rally', lastHitter: 1, netTouched: false, landedAt: null, hitCount: rally ? 2 : launch || s.first ? 1 : 2 });
    g.shuttle.p = [...b.p]; g.shuttle.v = [...b.v];
    g.racketPoses = [pose, null]; g.hist = []; g.rememberPositions();
    g.planIntercept(0, predict(b.p, b.v), 0);
  };
  if (launch) {                                          // 先看遊戲會提示什麼時候揮
    const r = makeRacket(s);
    for (let ms = 0; ms < 60; ms += 19) r.handleLine(`Q,${ms},${text(pr.q(-0.6))},0,1000`, ms);
    begin(r, { ...r.liveAxes(60), gyro: 0 });
    b.t = (when ?? (pl.intercept?.time ?? 1) + lead) + (age + radioMs) / 1000;
  }
  const r = makeRacket(s);
  if (s.full) r.peakFull = s.full;
  const T = (b.t - (age + radioMs) / 1000 + shift) * 1000, rel = (ms) => (ms - T) / 1000;      // 揮拍峰值（毫秒，0 = 對方出手）
  const sendQ = (ms) => r.handleLine(`Q,${Math.round(ms)},${text(pr.q(Math.max(-0.6, rel(ms))))},${Math.round(rel(ms) < -0.6 ? 0 : pr.qGyro(rel(ms)))},1000`, ms + radioMs);
  let nextQ = 0;
  for (; nextQ <= 0; nextQ += 1000 / 52) sendQ(nextQ);
  begin(r, { ...r.liveAxes(0), gyro: 0 });
  const plan = { ...pl.intercept };
  r.onSwing = (p) => g.swing(0, { ...p, power: s.power, assist, dir: s.dir ?? p.dir });
  const H = Math.round(T + age), dt = 1 / 60;
  let sent = false, out = { result: 'miss' }, at = null, holds = 0;
  const done = (land) => ({ ...out, land: out.result === 'hit' ? land : 'MISS', plan, lead: T / 1000 - plan.time, at, holds });
  for (let f = 0; f < 360; f++) {
    const ms = (g.time + dt) * 1000;
    for (;;) {
      const qa = nextQ + radioMs, ha = sent ? Infinity : H + radioMs;
      if (Math.min(qa, ha) > ms) break;
      if (qa <= ha) { sendQ(nextQ); nextQ += 1000 / 52; } else { sent = true; at = [pl.x, pl.z]; sendSwing(r, s, H, H + radioMs, radioMs); }
    }
    g.racketPoses = [{ ...r.liveAxes(ms), gyro: r.liveGyro(ms) }, null];
    g.step(dt);
    for (const e of g.drainEvents()) {
      if (e.type === 'hold') holds++;
      if (e.type === 'hit' && e.player === 0 && out.result !== 'hit') out = { result: 'hit', e };
      else if (e.type === 'whiff' && e.player === 0 && out.result === 'miss' && !out.why) out = { result: 'miss', why: e.why, diag: e.diag };
      else if (e.type === 'hit' && e.player === 1 && out.result === 'hit') return done('IN');
      else if (e.type === 'point') return done(e.scorer === 0 ? 'IN' : e.reason === '出界' ? 'OUT' : 'NET');
    }
  }
  return done('?');
}

/* 發球機的前 n 顆 */
export function balls(kind, n) {
  const g = new Game({ rng: seeded(31) }), out = [];
  g.ai = [false, true]; g.feed = kind; g.reset(); g.drainEvents();
  while (out.length < n) {
    g.step(1 / 60);
    for (const e of g.drainEvents()) if (e.type === 'hit' && e.feed) out.push({ p: [...e.pos], v: [...g.shuttle.v] });
    if (g.phase === 'gameover') g.reset();
  }
  return out;
}

const pct = (a, b) => `${Math.round(100 * a / b)}%`;
const quant = (a, f) => a.length ? [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * f)] : NaN;
const group = (s) => s.z0 < 2.6 ? '網前短球' : s.y0 <= 2 ? '後場低球' : s.stroke3 === 'over' ? '高球・高手' : '高球・平揮';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2), opt = (k, d) => args.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d;
  const only = opt('only', 'match,serve,control').split(','), eraNo = opt('era', '1'), rulesNo = opt('rules', '6'), era = ERAS[eraNo];
  const list = loadMatch(undefined, era.from, era.to);
  if (!list.length) { console.log(`時期 ${eraNo} 還沒有對電腦的揮拍紀錄`); process.exit(0); }
  // 真人揮拍的早晚是對著當時的提示揮的：12:32 以前的用當時的規則量出來，之後的遊戲有記（lead）
  setParams({ ...NOW, ...era.rules });
  for (const s of list) s.lead = s.logLead ?? replay(s).lead;
  if (args.includes('--check')) {
    let same = 0; const err = [];
    for (const s of list) { const r = replay(s); same += (r.result === 'hit') === (s.outcome.k === 'hit'); if (r.at) err.push(Math.hypot(r.at[0] - s.pl[0], r.at[1] - s.pl[1])); }
    console.log(`分身對照真實（當時的規則，${list.length} 拍）：打到 / 沒打到一致 ${pct(same, list.length)}，角色位置誤差中位數 ${quant(err, 0.5).toFixed(2)} m`);
  }
  setParams({ ...NOW, ...ERAS[rulesNo].rules });
  setParams(Object.fromEntries(args.filter((a) => /^\w+=/.test(a)).map((a) => [a.split('=')[0], +a.split('=')[1]])));
  const usual = list.filter((s) => Math.abs(s.lead) < 0.3);
  console.log(`時期 ${eraNo} 的 ${list.length} 拍，規則 ${rulesNo}`, args.filter((a) => /^\w+=/.test(a)).join(' '));

  if (only.includes('match')) {
    const T = {}, right = [], sum = { n: 0, hit: 0, in: 0, win: 0 };
    let ghost = 0;
    for (const s of list) {
      const c = (T[group(s)] ??= { n: 0, hit: 0, win: 0 }), r = replay(s);
      let w = 0;
      for (let ms = -150; ms <= 150; ms += 25) w += replay(s, { shift: ms / 1000 }).result === 'hit' ? 25 : 0;
      c.n++; c.hit += r.result === 'hit'; c.win += w;
      sum.n++; sum.hit += r.result === 'hit'; sum.in += r.land === 'IN'; sum.win += w;
      ghost += r.holds > 0 && r.result !== 'hit';
      if (r.e && r.at) right.push(r.e.pos[0] - r.at[0]);
    }
    console.log(`比賽重播：打到 ${sum.hit}/${sum.n}，進場 ${sum.in}，時間窗平均 ${Math.round(sum.win / sum.n)} ms，停在拍面卻沒打到 ${ghost} 次；` +
      `擊球時球在身體右邊 ${quant(right, 0.5).toFixed(2)} m（90% 在 ${quant(right, 0.9).toFixed(2)} m 內）`);
    console.log('  ' + Object.entries(T).sort().map(([k, c]) => `${k} ${c.hit}/${c.n}（${Math.round(c.win / c.n)} ms）`).join('，'));
  }
  if (only.includes('serve')) {
    const deep = usual.filter((s) => s.z0 >= 2.6), flat = deep.filter((s) => s.stroke3 === 'flat'), over = deep.filter((s) => s.stroke3 === 'over').slice(-24);
    for (const [kind, pools] of [['body', { 平揮: flat, 高手: over }], ['right', { 平揮: flat, 高手: over }], ['short', { 當時的揮法: usual.filter((s) => s.z0 < 2.6) }]])
      for (const [name, pool] of Object.entries(pools)) {
        const B = balls(kind, 6), right = []; let n = 0, hit = 0, land = 0;
        for (const s of pool) for (const b of B) { const r = replay(s, { launch: b, lead: s.lead, feed: kind }); n++; hit += r.result === 'hit'; land += r.land === 'IN'; if (r.e && r.at) right.push(r.e.pos[0] - r.at[0]); }
        console.log(`弱點球 ${FEEDS[kind].name}・${name}：打到 ${pct(hit, n)}，進場 ${pct(land, n)}（${pool.length} 種揮拍 × ${B.length} 顆），球在身體右邊 ${quant(right, 0.5).toFixed(2)} m`);
      }
  }
  if (only.includes('control')) {
    const H = balls('high', 5), W = balls('low', 5), any = list.filter((_, i) => i % 6 === 0), out = [];
    const test = (name, pool, B, feed, lead) => { let n = 0, hit = 0; for (const s of pool) for (const b of B) { n++; hit += replay(s, { launch: b, lead, feed }).result === 'hit'; } out.push(`${name} ${hit}/${n}`); };
    test('低手揮高球', list.filter((s) => s.headY < -0.4), H, 'high', 0);
    test('高手揮低球', list.filter((s) => s.headY > 0.8).slice(0, 25), W, 'low', 0);
    test('平揮打低球', list.filter((s) => Math.abs(s.headY) < 0.3), W, 'low', 0);
    test('早 200 ms', any, H, 'high', -0.2); test('早 250 ms', any, H, 'high', -0.25); test('晚 300 ms', any, H, 'high', 0.3);
    console.log('不該打到的：' + out.join('，'));
  }
  if (only.includes('curve')) {
    const rel = []; for (let ms = -100; ms <= 250; ms += 25) rel.push(ms);
    console.log('揮拍峰值 − 預定時刻 (ms)'.padEnd(20), rel.map((m) => String(m).padStart(5)).join(''));
    for (const k of ['高球・高手', '高球・平揮', '後場低球', '網前短球']) {
      const L = usual.filter((s) => group(s) === k), lead = L.map((s) => replay(s).lead);
      console.log(`${k} n=${L.length} 打到%`.padEnd(20), rel.map((ms) => String(Math.round(100 * L.filter((s, i) => replay(s, { shift: ms / 1000 - lead[i] }).result === 'hit').length / L.length)).padStart(5)).join(''));
      console.log('    真人揮在這裡%'.padEnd(20), rel.map((m) => String(Math.round(100 * L.filter((s) => Math.abs(s.lead * 1000 - m) <= 12.5).length / L.length)).padStart(5)).join(''));
    }
  }
}
