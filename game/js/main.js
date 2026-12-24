/* main.js - 把板子輸入、遊戲邏輯、3D 畫面與 HUD 接在一起 */
import { Game, SHOT_NAMES, FEEDS, HIT, feedTotal, outBy, pointText } from './sim.js';
import { View } from './scene.js';
import { RacketInput, BoardLink, CALIB, POWER_SWINGS, POWER_DEFAULT_FULL, STROKE_NAMES, strokeLabel, racketLost, lostText } from './input.js';
import { SwingCheck, CHECK, elevation, describe, angleTo } from './check.js';
import { setupTiming } from './timing.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

let view;
try { view = new View($('view')); }
catch (err) { $('nogl').hidden = false; throw err; }     // 靜態展示版：瀏覽器不能用 WebGL 時顯示說明
const game = new Game({ pointsToWin: +(params.get('points') || 11) });
const rackets = [new RacketInput(0), new RacketInput(1)];
const link = new BoardLink([...rackets], () => {});      // 照伺服器的座位；rackets 照玩家，單人時兩支可能對調（swapRackets）
const profile = params.has('timing') ? setupTiming(link.rackets, link) : null;

let mode = null;            // '1p' | '2p' | 'demo' | 'check'
let checker = null, checkLogged = 0, checkEnded = false;   // 逐步驗證第 1 步「揮拍檢查」，見 check.js
let running = false;
const keys = new Set();

/* ---------------- 音效（WebAudio 合成，不需要音檔） ---------------- */
let audio = null;
function ensureAudio() {
  /* 靜態展示版：頁面一開就自動開始對打，不發出聲音（audio 保持 null，thwack / beep 直接返回） */
}
function thwack(strength = 0.5) {
  if (!audio) return;
  const t = audio.currentTime, len = 0.09;
  const buf = audio.createBuffer(1, audio.sampleRate * len, audio.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 3;
  const src = audio.createBufferSource(); src.buffer = buf;
  const bp = audio.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1400 + strength * 2600; bp.Q.value = 1.2;
  const g = audio.createGain(); g.gain.value = 0.35 + strength * 0.6;
  src.connect(bp).connect(g).connect(audio.destination); src.start(t);
}
function beep(freq, dur = 0.12, vol = 0.15) {
  if (!audio) return;
  const t = audio.currentTime;
  const o = audio.createOscillator(), g = audio.createGain();
  o.frequency.value = freq; o.type = 'triangle';
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(audio.destination); o.start(t); o.stop(t + dur);
}

/* ---------------- HUD ---------------- */
const popupTimers = [0, 0];
function popup(i, text, sub = '') {
  const el = $(`popup${i}`);
  el.innerHTML = `${text}${sub ? `<small>${sub}</small>` : ''}`;
  el.style.color = i === 0 ? 'var(--p0)' : 'var(--p1)';
  el.classList.add('show');
  clearTimeout(popupTimers[i]);
  popupTimers[i] = setTimeout(() => el.classList.remove('show'), 900);
}
/* 橫幅裡怎麼稱呼第 i 位：對電腦時真人就是「你」；「玩家 2」「電腦 A」後面空一格 */
const called = (i) => (mode !== '2p' && isHuman(i) ? '你' : $(`name${i}`).textContent.replace(/[\dA-Z]$/, '$& '));
let bannerTimer = 0;
function banner(text, ms = 1500) {
  const el = $('banner');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function layoutHud() {
  const split = mode === '2p';
  $('popup0').style.left = split ? '25%' : '50%';
  $('popup1').style.left = split ? '75%' : '50%';
  $('popup1').style.top = split ? '34%' : '24%';
  $('name0').textContent = mode === 'demo' ? '電腦 A' : '玩家 1';
  $('name1').textContent = mode === '2p' ? '玩家 2' : mode === 'demo' ? '電腦 B' : game.feed ? '發球機' : '電腦';
  $('target').textContent = mode === 'check' ? '揮拍檢查' : `先得 ${game.pointsToWin} 分`;
  $('popup0').style.top = mode === 'check' ? '64%' : '';       // 檢查面板在上方，提示往下放
}

const calibMsg = ['', ''];
// 接球提示（sim.js strokeCue）：預定時刻之前說要準備哪一種揮法，時間到了說「現在」；還沒揮的話球會往下掉，提示跟著換。
// 左邊的低球用反手；對手要殺球、放短時，出手前就先說。
const CUES = {
  wait: { high: '準備舉高', mid: '準備平接', low: '準備低接' }, now: { high: '現在揮拍', mid: '現在平揮', low: '現在往上挑' },
  back: { mid: '← 準備反手，拍子移到左邊', low: '← 準備反手，拍子移到左邊放低' },
};
function cueText(h) {
  const left = h.side === 'left';
  if (h.stroke === 'smash') {                           // 只有 0.6～1 秒可以看：左右都做同一件事，箭頭指出球從哪邊來
    const text = h.now ? '擋住！不用揮' : '殺球！拍子放低';
    return left ? `← ${text}` : `${text} →`;
  }
  if (h.stroke === 'drop') return left ? '← 放短！準備反手低接' : '放短！準備低接 →';
  return CUES[h.now ? 'now' : h.back ? 'back' : 'wait'][h.stroke];
}
/* 提示要顯示多少（選單或 H 鍵）：all 全部；foe 只留對手殺球、放短的預告；off 全關。
 * 發球前的「先握穩 / 向前上方揮拍發球」一直都在，沒有它不知道什麼時候可以發。揮空的原因關掉之後，左下角的上一拍還是看得到。 */
const HINTS = { all: '全部', foe: '只留殺球、放短預告', off: '關閉' };
const hintEl = $('hints');
let hints = 'foe';
try { hints = params.get('hints') ?? localStorage.getItem('hints') ?? 'foe'; } catch { /* 無痕模式 */ }
function setHints(v) {
  hints = v in HINTS ? v : 'foe';
  hintEl.value = hints;
  try { localStorage.setItem('hints', hints); } catch { /* 無痕模式 */ }
}
setHints(hints);
hintEl.addEventListener('change', () => setHints(hintEl.value));
const shownHint = (h) => (hints === 'all' || hints === 'foe' && (h?.stroke === 'smash' || h?.stroke === 'drop') ? h : null);
const warned = [null, null];            // 這一球已經預告過什麼（響一聲、記進紀錄）
function updateHud(now) {
  $('pts0').textContent = game.score[0];
  $('pts1').textContent = game.score[1];
  if (game.feeder >= 0) $('target').textContent = `${FEEDS[game.feed].name}練習 ${game.feedCount} / ${feedTotal(game.feed)}` +
    (game.phase === 'serve' && game.waiting.some(Boolean) ? '・先完成左上角的校正，發球機等你' : '');
  const serving = game.phase === 'serve';
  $('serve0').classList.toggle('on', serving && game.server === 0);
  $('serve1').classList.toggle('on', serving && game.server === 1);

  for (let i = 0; i < 2; i++) {
    const r = rackets[i], human = isHuman(i);
    const alive = r.connected && now - r.lastSeen < (r.wifi && r.info?.resting ? 3200 : 1500);
    const cue = $('cue'+i), hint = shownHint(game.strokeCue(i));
    cue.hidden = !(running && mode !== 'check' && human && alive && r.calib === CALIB.DONE && assist > 0 &&
      (hint || (serving && game.server === i)));
    if (!cue.hidden) {
      cue.style.left = mode === '2p' ? (i ? '75%' : '25%') : '50%';
      const ready = game.players[i].serveReady;
      cue.classList.toggle('now', hint ? hint.now : ready);
      cue.classList.toggle('smash', hint?.stroke === 'smash');
      cue.textContent = hint ? cueText(hint) : ready ? '向前上方揮拍發球' : game.foeNotReady(i) ? '對方還沒準備好，等一下再發球' : '先握穩，等綠色再發球';
    }
    // 對手還沒打就先預告的球（殺球、放短）：殺球響一聲，記下提早了多久
    const ahead = !cue.hidden && hint && !hint.now && (hint.stroke === 'smash' || hint.stroke === 'drop') ? hint : null;
    if (ahead) $('banner').classList.remove('show');      // 預告跟橫幅在同一個位置，先收掉橫幅
    if (ahead && warned[i]?.stroke !== ahead.stroke) {
      if (ahead.stroke === 'smash') beep(330, 0.25, 0.3);
      warned[i] = { stroke: ahead.stroke, side: ahead.side, t: game.time };
    }
    let state;
    if (!link.connected) state = '<span class="off">橋接程式未連線（請執行 pc/bridge.py）</span>';
    else if (!r.connected) state = '<span class="off">未偵測到板子' + (human ? '，可用鍵盤' : '') + '</span>';
    else if (!alive) state = `<span class="warn">${r.port} 沒有資料</span>`;
    else {
      const cal = r.info?.calibrated ? '<span class="ok">零偏已校正</span>' : '<span class="warn">請靜置 1 秒校正零偏</span>';
      const via = r.port === 'BLE' ? `藍牙${r.info?.bleItv ? ` ${Math.round(r.info.bleItv * 1.25)} ms` : ''}` : r.port;
      const power = r.info?.resting ? '<span class="warn">待機中，拿起後先握穩</span>' :
        r.waking ? '<span class="warn">已喚醒，握穩片刻再輕揮</span>' : `${r.info?.hz ?? '--'} Hz · ${cal}`;
      const loss = r.wifi ? ` · UDP 補回 ${r.wifi.recovered} 包，仍缺 ${r.wifi.lost-r.wifi.recovered} 包 · 板端丟 ${r.wifi.drops} 筆` : '';
      const missing = r.info?.trained === 0 || (r.info?.trained == null && r.gesture?.d.every(d => d === -1));
      const train = missing && !r.gesture?.localCls ? ' · <span class="warn">無樣板，僅推估拍頭動作</span>'
        : r.info?.trained != null && r.info.trained < 15 && !r.gesture?.localCls ? ' · 四類樣板尚未齊全' : '';
      state = `<span class="ok">${via}</span> · ${power}${loss}${train}`;
    }
    const sw = r.lastSwing;
    const dir = sw && (sw.upRaw > 0.35 ? '往上' : sw.upRaw < -0.25 ? '往下' : '往前');
    const last = sw
      ? `${strokeLabel(sw)} · 拍頭${dir} · ${sw.peak} dps · 有效 ${sw.effectivePeak} dps · 力道 ${Math.round(sw.power * 100)}%` +
        `${sw.result ? ` → ${sw.result}` : ''}`
      : '';
    $(`chip${i}`).innerHTML =
      `<b>${$(`name${i}`).textContent}</b> <span class="state">${state}</span><br>${last}` +
      `<div class="meter"><i style="width:${Math.min(100, (r.gyro / (r.peakFull ?? POWER_DEFAULT_FULL)) * 100)}%"></i></div>`;

    // 校正精靈：只在這位玩家是真人、板子有連上、還沒校正完時顯示
    const need = running && human && alive && r.calib !== CALIB.DONE;
    const el = $(`calib${i}`);
    el.classList.toggle('show', need);
    if (need) {
      // 插電之後還沒有靜止過 1 秒：陀螺儀的零點是 0，玩家這塊板子實際是 2.5 dps，方向每分鐘最多會漂 150°。先學到再對準
      const unzeroed = r.info && !r.info.calibrated;
      const step = unzeroed ? ['開始之前', '<b>先把球拍平放在桌上 2 秒</b>，等板子上閃的綠燈停下來再拿起來。<br>沒做的話，打一打方向會一直偏掉。']
        : r.calib === CALIB.NEED_UP
        ? ['步驟 1 / 3', '握法：<b>手握有 USB 插孔的那條長邊</b>，對面那條長邊是拍頭，藍色按鈕那面是拍面。<br>' +
            '照這個握法把板子<b>立起來、拍頭那條長邊朝天花板</b>（USB 那邊在下面、握在手裡），停住後按一下<b>藍色按鈕</b>。']
        : r.calib === CALIB.NEED_POINT
          ? ['步驟 2 / 3', '握法不變，把板子<b>放平、拍頭指向螢幕</b>，<b>藍色按鈕那面朝上</b>，停住後按一下<b>藍色按鈕</b>。']
          : ['步驟 3 / 3', `用<b>你最大的力氣空揮 ${POWER_SWINGS} 下</b>，每下間隔 1 秒（已完成 ${r.powerTrials.length} 下）。` +
              '之後就以這個力道當 100%。不想量就按一下<b>藍色按鈕</b>跳過。'];
      const note = !unzeroed && (r.calib === CALIB.NEED_UP || r.calib === CALIB.NEED_POINT)
        ? '<br><small>步驟 2 做完之前，畫面上的球拍還不會跟著你的板子轉（遊戲還不知道螢幕在哪個方向），不用管它。</small>' : '';
      el.innerHTML = `<h3>${$(`name${i}`).textContent} 球拍校正</h3><div class="step">${step[0]}</div>${step[1]}${note}` +
        `<div class="msg">${calibMsg[i]}</div>`;
    }
  }
}

/* ---------------- 球拍斷線：比賽暫停，接回來自動繼續 ----------------
 * 12/22 15:55 板子的 Wi-Fi 停了，畫面只有左上角的小字，發球機照樣發了 10 顆殺球、全部算沒打到，玩家以為是自己打不到。 */
let lost = null, lostFrames = 0;          // lost：這次暫停裡斷過線的玩家 who、什麼時候開始暫停 since
const nameOf = (i) => $(`name${i}`).textContent;
/* 第 i 位玩家的球拍突然不能用（斷線、重新開機），之前已經 silent 秒沒有資料：這一球不算，練習的成績也退回去 */
function undoBall(i, silent) {
  if (!game.annul(i, silent)) return false;
  if (drill && tally) Object.assign(drill, tally);
  game.drainEvents();
  warned.fill(null);
  return true;
}
function watchLink(now) {
  const gone = running && mode !== 'demo' && mode !== 'check' ? [0, 1].filter((i) => isHuman(i) && racketLost(rackets[i], now)) : [];
  if (!gone.length) {
    lostFrames = 0;
    if (lost) resumePlay(now);
    return;
  }
  if (!lost) {
    if (++lostFrames < 5) return;         // 分頁卡了一下時，排隊的封包下一格就會補上：連續幾格都沒有才算斷線
    lost = { who: [], since: now };
    game.drainEvents();
    $('banner').classList.remove('show');
    beep(220, 0.4, 0.3);
  }
  for (const i of gone) {                 // 雙人時可能兩支一起斷（無線基地台停了），或暫停中另一支也斷：各自看是不是斷線之後才失分
    if (lost.who.includes(i)) continue;
    lost.who.push(i);
    const r = rackets[i], silent = Math.max(0, lost.since - r.lastSeen) / 1000;
    swingLog({ k: 'lost', p: i, uid: r.uid, silent: +silent.toFixed(2), annulled: undoBall(i, silent) });
  }
  const sec = Math.floor((now - lost.since) / 1000), el = $('lost');
  const key = (i) => `按${i ? ' Enter ' : '空白鍵'}`;
  const html = `<h3>${mode === '2p' ? gone.map(nameOf).join('、') : ''}球拍斷線，比賽暫停</h3>` +
    [...new Set(gone.map((i) => lostText(rackets[i], sec, link.connected)))].join('<br>') +
    `<small>已等 ${sec} 秒。這一球不算，接回來會重發。不想等就${gone.length > 1 ? gone.map((i) => `${nameOf(i)} ${key(i)}`).join('、') : key(gone[0])}改用鍵盤。</small>`;
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  el.hidden = false;
}
function resumePlay(now) {
  const { who, since } = lost, aim = who.filter((i) => !rackets[i].keyboard && rackets[i].calib !== CALIB.DONE);
  lost = null;
  $('lost').hidden = true;
  if (!running) return;
  for (const i of who) {
    const r = rackets[i];
    game.settle(i);
    swingLog({ k: 'back', p: i, uid: r.uid, sec: +((now - since) / 1000).toFixed(1), calib: r.calib, keyboard: r.keyboard });
  }
  beep(880, 0.15);
  banner(aim.length ? `球拍接回來了，${mode === '2p' ? aim.map(nameOf).join('、') : ''}先重新對準螢幕`
    : who.every((i) => rackets[i].keyboard) ? '改用鍵盤繼續' : '球拍接回來了，繼續！', 2000);
}

/* ---------------- 單人時哪一支是玩家 1 ----------------
 * 兩支球拍都可能自己連上來，誰先到不一定。按了藍色按鈕的那支就是玩家 1；正在用的（校正好、沒待機）不會被搶走。 */
function swapRackets() {
  rackets.reverse();
  rackets.forEach((r, i) => { r.idx = i; r.lastSwing = null; });      // idx：站在球場哪一邊，方向換算要用
  calibMsg.reverse();
  warned.fill(null);
}
const inUse = (r, now) => r.connected && !racketLost(r, now) && r.calib === CALIB.DONE && !r.info?.resting;

/* ---------------- 輸入 ---------------- */
const isHuman = (i) => mode === '2p' || ((mode === '1p' || mode === 'check') && i === 0);

/* 擊球輔助：可以原諒多大的方向 / 力道誤差（1 = 幾乎都會進，0 = 完全照物理） */
const assistEl = $('assist');
let assist = 0.6;
try { assist = +(params.get('assist') ?? localStorage.getItem('assist') ?? 0.6); } catch { /* 無痕模式 */ }
if (!(assist >= 0 && assist <= 1)) assist = 0.6;
assistEl.value = String([1, 0.6, 0.3, 0].reduce((best, v) => (Math.abs(v - assist) < Math.abs(best - assist) ? v : best)));
assistEl.addEventListener('change', () => {
  assist = +assistEl.value;
  try { localStorage.setItem('assist', assistEl.value); } catch { /* 無痕模式 */ }
});
/* 電腦對手的強度（sim.js 的 aiSkill）：越強失誤越少、反應越快、殺球越快 */
const skillEl = $('skill');
let skill = 0.8;
try { skill = +(params.get('skill') ?? localStorage.getItem('skill') ?? 0.8); } catch { /* 無痕模式 */ }
if (!(skill >= 0 && skill <= 1)) skill = 0.8;
skillEl.value = String([0.4, 0.6, 0.8, 1].reduce((best, v) => (Math.abs(v - skill) < Math.abs(best - skill) ? v : best)));
skillEl.addEventListener('change', () => {
  skill = +skillEl.value;
  try { localStorage.setItem('skill', skillEl.value); } catch { /* 無痕模式 */ }
});
/* 每次揮拍與判定結果都請 bridge.py 記到 pc/logs/swings.jsonl，之後調參數用 */
// 發球機練習時每一筆都標上練的是哪一種球，事後才能分組比較
// 揮拍檢查時標上正在做哪一項
const swingLog = (o) => {
  if (mode === 'demo') return;
  const tag = mode === 'check' ? (checker?.item ? { check: checker.item.key } : {}) : game.feed ? { drill: game.feed } : {};
  link.send('log', JSON.stringify({ ...o, ...tag }));
};
const r2 = (a) => a.map((x) => +x.toFixed(2));
const swingRow = (i, r, p, h, phase) => ({ k: 'swing', p: i, uid:r.uid, peakMs:p.peakMs, peak: p.peak, effectivePeak: p.effectivePeak, full: r.peakFull, power: +p.power.toFixed(2),
  dir: r2(p.dir), rawDir: r2(p.rawDir), perp: +p.perp.toFixed(2), turn: +p.turn.toFixed(1), track: r2(r.track.x),   // 這一拍扣掉了幾度的方位漂移、扣完之後的估計（heading.js）
  cal: r.info?.calibrated, zero: r.zero, radio: p.timing?.radioMs,      // 陀螺儀零點學到了沒、學到多少（dps）；這一拍的封包比平常晚幾毫秒到
 
  headY: +p.headY.toFixed(2), acc: p.accG, assist, phase, shuttleY: +h.toFixed(2), raw: p.raw,
  stroke: p.stroke, estimate: p.estimate, gd: p.gesture ? p.gesture.d : null, age: p.gesture ? p.gesture.ageMs : null,
  rebuilt: p.gesture?.rebuilt,         // 這一拍的 H 掉了，是用姿態封包重建的
  // 數位分身用：峰值前 300 ms 到現在量到的姿態 [相對峰值 ms, q×1e4, 角速度]，不必再用合成的揮拍
  trail: r.history.filter((q) => q.stamp >= p.peakMs - 300).map((q) => [q.stamp - p.peakMs, ...q.q.map((x) => Math.round(x * 1e4)), Math.round(q.gyro)]),
  headVel: p.headVel && r2(p.headVel), face: p.face && r2(p.face) });
// 揮拍那一刻（判定之前）的遊戲狀態：遊戲時間、球的位置 / 速度、角色位置，
// lead 揮拍峰值比預定的擊球時刻晚幾秒（負的是早），raised 等球時拍子舉多高（0～1，見 sim.js）
const gameState = (i, p) => {
  const pl = game.players[i], it = pl.intercept;
  return { gt: +game.time.toFixed(3), ball: [...r2(game.shuttle.p), ...r2(game.shuttle.v)], pl: r2([pl.x, pl.z]),
    lead: it ? +(game.time - (p.age ?? 0) - (it.plan ?? it.time)).toFixed(3) : undefined, raised: +game.raised(i).toFixed(2) };
};

for (const r of [...rackets]) {
  const at = () => rackets.indexOf(r);           // 現在是玩家幾
  r.onHitReport = (g, detail) => {
    const i = at();
    if (running && isHuman(i)) swingLog({ k:'detected', p:i, uid:r.uid, calib:r.calib,
      peakMs:detail.peakMs, peak:detail.peak, cls:g?.cls ?? null, ignored:detail.ignored, rebuilt:g?.rebuilt });
  };
  r.onIgnored = (reason, peak, peakMs) => {
    const i = at();
    if (running && isHuman(i)) swingLog({ k:'ignored', p:i, reason, peak, peakMs, uid:r.uid });
  };
  // 按到黑色重設鍵，板子不到 1 秒就回來（12/22 20:49:50），不算斷線；但對準螢幕之前揮拍都不算，所以打到一半的這一球也不算
  r.onReboot = (silent) => {
    const i = at();
    calibMsg[i] = '板子重新開機過：方向要重新對準一次';
    if (!running || !isHuman(i)) return;
    const undone = !lost && undoBall(i, silent);
    if (undone) banner(`${mode === '2p' ? nameOf(i) : ''}板子重新開機，這一球不算`, 2000);
    swingLog({ k: 'reboot', p: i, uid: r.uid, annulled: undone });
  };
  r.onLatency = row => {
    const i = at();
    if (row.probe) profile?.receive(link.rackets.indexOf(r), row);
    else swingLog({ k: 'boardTiming', p: i, uid: r.uid, transport: r.port, stamp: row.stamp,
      sampleUs: row.sampleUs, dspUs: row.dspUs, dtwUs: row.dtwUs, txUs: row.txUs, bridgeUs: row.bridgeUs });
  };
  r.onSwing = (p) => {
    const i = at();
    if (!running || lost || !isHuman(i)) return;       // 暫停中揮拍不算：不然發球方一揮，球就停在半空，對方一接回來就掉在他面前
    if (mode === 'check') { checkSwing(i, r, p); return; }
    const rejected = game.boardRejection(i,p);
    if (rejected) {
      // 擺拍、太輕、或這顆已經打過了：姿態也記下來，分身才能重播「擺拍之後真正往前推」的那一下
      swingLog({ ...(['prepare', 'alreadyHit', 'adjustment'].includes(rejected) ? swingRow(i, r, p, game.shuttle.p[1], game.phase) : {}),
        k:'ignored',p:i,uid:r.uid,reason:rejected,peak:p.peak,peakMs:p.peakMs});
      if (rejected === 'notReady') popup(i,'先握穩','穩定後再揮拍發球');
      // 12/22 20:53：發球太輕，兩下都被當成調整握拍，畫面沒有反應，停了 51 秒
      if (rejected === 'adjustment' && game.phase === 'serve') popup(i,'太輕了','再揮大力一點發球');
      if (rejected === 'foeNotReady') popup(i, '先等對方', '對方的球拍還沒準備好');
      return;
    }
    if (p.twistOnly) {
      swingLog({k:'ignored', p:i, uid:r.uid, reason:'twist', peak:p.peak, peakMs:p.peakMs});
      if (hints === 'all') popup(i, '拍頭移動太小', '試著往前揮動前臂');
      return;
    }
    const h = game.shuttle.p[1], phase = game.phase, state = gameState(i, p);
    // 能不能打到看時機與拍頭高度，容許範圍由輔助等級決定（sim.js 的 HIT.contact）
    game.swing(i, { ...p, assist });
    swingLog({ ...swingRow(i, r, p, h, phase), ...state });
  };
  r.onButton = (kind, msg) => {
    if (running && at() === 1 && isHuman(0) && !isHuman(1) && !inUse(rackets[0], performance.now())) {
      swapRackets();
      swingLog({ k: 'swap', uid: r.uid });
    }
    const i = at();
    if (running && isHuman(i)) swingLog({k:'calibration',p:i,uid:r.uid,kind,step:r.calib,msg});
    calibMsg[i] = msg || '';
    if (running && r.calib === CALIB.DONE && msg) banner(`${$(`name${i}`).textContent}：${msg}`, 1200);
    beep(kind === 2 ? 440 : 880, 0.08);
  };
}

const KEYMAP = [
  { swing: 'Space', up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' },
  { swing: 'Enter', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' },
];
window.addEventListener('keydown', (e) => {
  ensureAudio();
  if (e.code === 'Escape') return;                 // 靜態展示版：只有電腦對打，沒有選單可回
  if (e.repeat) return;
  keys.add(e.code);
  if (!running) return;
  if (e.code === 'KeyH') {
    const keys3 = Object.keys(HINTS);
    setHints(keys3[(keys3.indexOf(hints) + 1) % keys3.length]);
    banner(`提示：${HINTS[hints]}`, 1200);
    return;
  }
  if (mode === 'check') {                         // 揮拍檢查不發球：只收「漏記」回報
    if (e.code === 'KeyM' && checker?.miss()) {
      swingLog({ k: 'checkMiss', p: 0 });
      popup(0, '記下：漏記一下', '請再揮一次');
    }
    return;
  }
  KEYMAP.forEach((k, i) => {
    if (e.code !== k.swing || !isHuman(i)) return;
    e.preventDefault();
    if (lost) { if (racketLost(rackets[i], performance.now())) rackets[i].keyboard = true; return; }      // 不等板子了：改用鍵盤
    if (game.foeNotReady(i)) { popup(i, '先等對方', '對方的球拍還沒準備好'); return; }
    const up = keys.has(k.up) ? 1 : keys.has(k.down) ? -1 : 0.6;
    const side = (keys.has(k.right) ? 1 : 0) - (keys.has(k.left) ? 1 : 0);
    game.swing(i, { power: keys.has(k.down) ? 0.9 : 0.7, up, side: side * 0.8 });
  });
});
window.addEventListener('keyup', (e) => keys.delete(e.code));

/* ---------------- 模式 / 選單 ---------------- */
/* 發球機練習的成績：每顆球的結果只會是其中一種 */
let drill = null, tally = null;           // tally：這一球發出之前的成績，斷線時這一球不算
const drillText = (d) => `${FEEDS[d.kind].name} ${d.fed} 顆：回擊進場 ${d.in} · 沒過網 ${d.net} · 出界 ${d.out} · 沒打到 ${d.missed}`;

function start(m, feed = null) {
  ensureAudio();
  mode = m;
  document.body.classList.toggle('demo',m === 'demo');
  game.ai = [m === 'demo', m !== '2p'];
  game.duel = m === '2p';                        // 兩個真人：發球一律發高遠球（sim.js tryHit）
  game.aiSkill = m === 'demo' ? 0.8 : skill;
  game.feed = m === '1p' && FEEDS[feed] ? feed : null;
  game.reset();
  game.drainEvents();
  drill = game.feed ? { kind: game.feed, fed: 0, in: 0, net: 0, out: 0, missed: 0 } : null;
  tally = null;
  checker = m === 'check' ? new SwingCheck() : null;
  checkLogged = 0; checkEnded = false;
  $('check').hidden = !checker;
  running = true;
  $('menu').classList.add('hide');
  $('result').textContent = '';
  layoutHud();
  if (drill) swingLog({ k: 'drillStart', total: feedTotal(drill.kind), assist });
  if (checker) swingLog({ k: 'checkStart', assist });
  banner(drill ? `${FEEDS[drill.kind].name}練習：${FEEDS[drill.kind].stroke}，共 ${feedTotal(drill.kind)} 顆`
    : m === 'check' ? '揮拍檢查：照畫面上方的指示做' : m === '2p' ? '雙人對戰開始！' : m === '1p' ? '對戰開始！揮拍發球' : '示範模式',
    drill || checker ? 2600 : 1600);
}
function showMenu(result = '') {
  running = false;
  $('check').hidden = true;
  $('result').textContent = result;
  $('menu').classList.remove('hide');
}
document.querySelectorAll('#menu button[data-mode]').forEach((b) =>
  b.addEventListener('click', () => start(b.dataset.mode, b.dataset.feed)));

/* ---------------- 遊戲事件 -> 畫面 / 音效 ---------------- */
function handleEvents() {
  for (const e of game.drainEvents()) {
    if (e.type === 'hit') {
      if (e.timing) frameHits.push({ player: e.player, timing: e.timing });
      // 停在拍面時已經有聲音和白圈；確定後只補殺球的金圈和震動
      if (!e.held || e.shot === 'smash') view.hitEffect(e.pos, e.shot, e.power);
      if (!e.held) thwack(Math.min(1, e.speed / 55));   // 球速越快，聲音越響越脆
      const sw = rackets[e.player].lastSwing;
      // 真人：前面加上板子辨識出的揮拍種類（例如「反手 平抽球」）
      const stroke = isHuman(e.player) && e.strokeName && e.shot !== 'serve' ? `${e.strokeName} ` : '';
      const contact = e.contact ? ` · ${e.contact.zone}（距拍心 ${e.contact.cm} cm）` : '';
      // 拍面太斜（側著掃過球）：當場提示，玩家才知道為什麼球軟軟的
      const drive = isHuman(e.player) ? e.launch?.drive ?? 1 : 1;
      const slice = e.touch && e.power < 0.2 ? ' · 只是碰到，揮一下才有力' : drive < 0.6 ? ` · 拍面斜了，力道剩 ${Math.round(drive * 10)} 成` : '';
      if (e.shot === 'block') popup(e.player, '擋到了！', `${Math.round(e.speed * 3.6)} km/h`);
      else popup(e.player, `${stroke}${SHOT_NAMES[e.shot]}${e.shot === 'smash' ? '！' : ''}`, `${Math.round(e.speed * 3.6)} km/h${slice || contact}`);
      if (e.feed) {                                   // 發球機送出一顆：記下第幾顆，之後的揮拍都屬於這顆
        if (drill) { tally = { ...drill }; drill.fed = e.feed.n; }
        swingLog({ k: 'feed', n: e.feed.n, ball: e.feed.ball, land: r2(e.feed.land), kmh: Math.round(e.speed * 3.6) });   // ball：混合球這一顆是哪一種；land：落點 [左右, 離網]
      }
      const rnd = (o) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, +v.toFixed(1)]));
      if (!isHuman(e.player) && !e.feed) {            // 對手打過來的球也記：沒揮拍的那幾顆才查得出球在哪、人在哪、有沒有預告
        const me = game.players[1 - e.player], w = warned[1 - e.player], it = me.intercept, r = rackets[1 - e.player];
        swingLog({ k: 'foe', shot: e.shot, kmh: Math.round(e.speed * 3.6), ball: r2([...e.pos, ...game.shuttle.v]), pl: r2([me.x, me.z]),
          plan: it && { t: +(it.time - game.time).toFixed(2), y: +it.pos[1].toFixed(2), low: it.low && +(it.low - game.time).toFixed(2), back: !!me.back },
          cue: w && { stroke: w.stroke, side: w.side, lead: +(game.time - w.t).toFixed(2) }, hints, skill: game.aiSkill, fps: Math.round(1000 / frameMs), miss: e.miss ?? undefined,
          pose: r.q.map((v) => Math.round(v * 1e4)), gyro: Math.round(r.gyro) });      // 等球時的姿態：查方位有沒有漂
      }
      warned[1 - e.player] = null;
      if (e.shot === 'block') {                       // 擋網沒有揮拍（或揮拍的時機不對），另外記
        const pose = game.racketPoses?.[e.player];
        swingLog({ k: 'block', p: e.player, kmh: Math.round(e.speed * 3.6), pos: r2(e.pos), held: e.held, contact: e.contact,
          raw: rnd(e.launch.raw), final: rnd(e.launch.final), dir: pose && r2(pose.dir), normal: pose && r2(pose.normal), gyro: pose && Math.round(pose.gyro) });
      } else if (isHuman(e.player) && (sw || e.touch)) {
        if (!e.touch) sw.result = SHOT_NAMES[e.shot];
        swingLog({ k: 'hit', p: e.player, shot: e.shot, kmh: Math.round(e.speed * 3.6),
          y: +e.pos[1].toFixed(2), quality: +e.quality.toFixed(2), rehit: e.rehit, back: +e.backdated.toFixed(3),
          contact: e.contact, shown:e.shown, held: e.held, touch: e.touch || undefined, raw: rnd(e.launch?.raw), final: rnd(e.launch?.final),
          lag: e.launch ? +(e.launch.lag ?? 0).toFixed(1) : undefined, drive: e.launch ? +e.launch.drive.toFixed(2) : undefined });
      }
    } else if (e.type === 'whiff') {
      const why = { frame: '球從拍面旁擦過', reach: '請調整拍頭高度', early: '太早', late: '太晚', wait: '太早：等球掉下來再揮',
        // 只說位置，不說揮的方向：「往上接」會讓人改成往上撈，球就變成往上飛
        racketHigh: '球比拍子低：拍子放低一點', racketLow: '球比拍子高：手舉高一點再往前揮' }[e.why];
      // 這一球本來就會出界：不管提示開不開都說一聲，不然揮了沒反應，會以為是沒偵測到
      if (e.out) popup(e.player, '出界球', '不用接');
      else if (!e.quiet && hints === 'all') popup(e.player, '揮空', why);       // 很輕的引拍不跳提示，只記錄
      const sw = rackets[e.player].lastSwing;
      if (sw && !e.quiet) sw.result = e.out ? '揮空（出界球）' : `揮空（${why}）`;
      swingLog({ k: 'whiff', p: e.player, why: e.why, quiet: e.quiet, out: e.out, diag: e.diag });
    } else if (e.type === 'hold') {
      // 球停在拍面：擊球聲和白圈先出現（不等 H 封包確定，中位數早 70～100 ms），力道用現在的角速度估
      thwack(Math.min(1, e.gyro / 1400));
      view.hitEffect(e.pos, null, 0);
      swingLog({ k: 'hold', p: e.player, off: e.off, gyro: e.gyro });
    } else if (e.type === 'leave') {
      popup(e.player, '讓球', '會出界');
    } else if (e.type === 'net') {
      beep(180, 0.15, 0.2);
    } else if (e.type === 'point') {
      view.landEffect(e.pos, e.inBounds);
      beep(e.scorer === 0 ? 660 : 520, 0.25);
      // 說清楚是誰的球、差多少；電腦沒接到的，說它慢了幾秒（sim.js 的 planMiss）
      const out = e.reason === '出界' ? outBy(e.pos, e.hitter) : null;
      banner(pointText(e, called), out ? 2200 : 1500);
      warned.fill(null);
      if (e.miss && isHuman(1 - e.hitter) && hints !== 'off') popup(1 - e.hitter, '沒接到殺球', { left: '球從左邊過去：再早一點把拍子放低', right: '球從右邊過去：再早一點把拍子放低',
        high: '拍子太高：放低，擋在身前', low: '拍子太低', face: '拍面沒朝螢幕：拍子橫著，面朝前' }[e.miss.why]);
      swingLog({ k: 'point', scorer: e.scorer, reason: e.reason, rally: game.hitCount, hitter: e.hitter, land: r2([e.pos[0], e.pos[2]]), miss: e.miss ? { why: e.miss.why, off: +e.miss.off.toFixed(2),
        ball: r2(e.miss.p), dir: r2(e.miss.pose.dir), normal: r2(e.miss.pose.normal), gyro: Math.round(e.miss.pose.gyro) } : undefined, ai: e.ai ? { why: e.ai.why, late: e.ai.late === null ? undefined : +e.ai.late.toFixed(2) } : undefined });
      if (drill) {
        // 發球機的球落地＝沒打到；自己打的球：沒過網 / 掛網、出界、進場
        const mine = e.hitter === 0;
        const key = !mine ? (e.reason === '得分' ? 'missed' : null)
          : e.reason === '得分' ? 'in' : e.reason === '出界' ? 'out' : 'net';
        if (key) drill[key]++;
      }
    } else if (e.type === 'gameover') {
      beep(880, 0.4);
      if (drill) swingLog({ k: 'drillEnd', ...drill });
      const text = drill ? drillText(drill) : `${$(`name${e.winner}`).textContent} 獲勝！ ${game.score[0]} : ${game.score[1]}`;
      // 靜態展示版：不回選單，顯示結果後自動開始下一局
      banner(text, 3600);
      setTimeout(() => start('demo'), 4000);
    }
  }
}

/* ---------------- 逐步驗證第 1 步：揮拍檢查（check.js） ----------------
 * 不發球。照面板指示擺姿勢、揮拍，比對程式量到的方向、力道和偵測次數。 */
function checkSwing(i, r, p) {
  swingLog(swingRow(i, r, p, game.shuttle.p[1], 'check'));
  const rec = checker?.swing(performance.now() / 1000,
    { power: p.power, el: elevation(p.dir), twist: !!p.twistOnly, stroke: p.stroke });
  if (!rec) return;
  const board = STROKE_NAMES[p.stroke] || '未分類';
  swingLog({ k: 'checkSwing', p: i, el: Math.round(rec.el), power: +p.power.toFixed(2), twist: !!rec.twist,
    double: !!rec.double, ok: rec.ok, why: rec.why, stroke: p.stroke });
  const head = rec.twist ? '拍頭沒移動' : `拍頭${rec.el >= 0 ? '往上' : '往下'} ${Math.abs(Math.round(rec.el))}°`;
  popup(i, `${rec.ok ? '✓' : '✗'} ${head}`, `力道 ${Math.round(p.power * 100)}% · 板子辨識：${board}`);
}

function updateCheck(now) {
  const r = rackets[0], pose = game.racketPoses?.[0];
  const alive = r.connected && now - r.lastSeen < (r.wifi && r.info?.resting ? 3200 : 1500);
  // 場景座標 -> 玩家座標 [往前(朝螢幕), 往右, 往上]：玩家 1 面向 -z、右手邊是 +x
  const local = pose ? [-pose.dir[2], pose.dir[0], pose.dir[1]] : null;
  const ready = alive && r.calib === CALIB.DONE && !!local;
  checker.update(now / 1000, local, ready);
  while (checkLogged < checker.results.length) swingLog({ k: 'checkItem', ...checker.results[checkLogged++] });
  if (checker.finished && !checkEnded) {
    checkEnded = true;
    swingLog({ k: 'checkEnd', passed: checker.passed, items: checker.results.map((x) => ({ key: x.key, pass: x.pass })) });
    banner(checker.passed ? '第 1 步全部通過！' : '第 1 步有項目沒通過', 2600);
  }
  renderCheck(now / 1000, local, ready);
}

function renderCheck(t, local, ready) {
  const box = $('check'), ch = checker;
  if (ch.finished) {
    const bad = ch.results.filter((x) => !x.pass).length;
    box.innerHTML = `<div class="step">步驟 1 揮拍檢查</div><h3>${bad ? `${bad} 項沒通過` : '全部通過'}</h3>` +
      `<table>${ch.results.map((x) => `<tr class="${x.pass ? 'pass' : 'fail'}"><td>${x.pass ? '✓' : '✗'}</td>` +
        `<td>${x.name}</td><td>${x.detail}</td></tr>`).join('')}</table>` +
      '<p class="hint">結果已寫進紀錄檔。按 Esc 回選單。</p>';
    return;
  }
  const it = ch.item, c = ch.cur;
  let body;
  if (ch.paused) {
    const last = ch.results.at(-1);
    body = `<div class="verdict ${last.pass ? 'pass' : 'fail'}">${last.pass ? '✓ 通過' : '✗ 沒通過'}：${last.detail}</div>`;
  } else if (!ready || !c) {
    body = '<div class="wait">等板子連上、完成左上角的球拍校正後開始</div>';
  } else if (it.kind === 'pose') {
    const held = c.holdFrom === null ? 0 : Math.min(1, (t - c.holdFrom) / CHECK.holdSec);
    body = `<div class="live">畫面上的拍子：${describe(local)}，差 ${Math.round(angleTo(local, it.target))}°</div>` +
      `<div class="bar"><i style="width:${Math.round(held * 100)}%"></i></div>` +
      `<div class="hint">差 ${CHECK.poseTol}° 以內維持 ${CHECK.holdSec} 秒就過，還有 ${Math.max(0, Math.ceil(CHECK.poseTimeout - (t - c.t0)))} 秒</div>`;
  } else if (it.kind === 'swing') {
    const last = c.swings.at(-1);
    const head = last && (last.twist ? '拍頭沒移動' : `拍頭${last.el >= 0 ? '往上' : '往下'} ${Math.abs(Math.round(last.el))}°`);
    body = `<div class="count">已偵測 <b>${c.count}</b> / ${it.n} 下</div>` +
      (last ? `<div class="live">上一下：${head}，力道 ${Math.round(last.power * 100)}%　${last.ok ? '✓' : `✗ ${last.why}`}</div>` : '') +
      '<div class="hint">揮了卻沒有跳數字 → 按鍵盤 <kbd>M</kbd></div>';
  } else {
    body = `<div class="count">倒數 <b>${Math.max(0, Math.ceil(it.sec - (t - c.t0)))}</b> 秒</div>` +
      `<div class="live">誤觸發 ${c.falseTriggers} 次</div>`;
  }
  box.innerHTML = `<div class="step">步驟 1 揮拍檢查 · 第 ${ch.idx + 1} / ${ch.items.length} 項</div>` +
    `<h3>${it.name}</h3><p>${it.how}</p>${body}`;
}

/* ---------------- 主迴圈 ---------------- */
let last = performance.now();
const frameHits = [];
/* 畫好的一格要再過一兩格才會亮：快揮時畫面上的拍子落後手 13°（144 Hz）～20°（60 Hz）。照轉速多推 1.5 格，
 * 12/22 的 427 下揮拍重算，減到約 7° 和 10°（顯示延遲以 2 格估計）。判定不用這個。 */
let frameMs = 7;
const aheadMs = () => Math.min(25, 1.5 * frameMs);
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  frameMs += (Math.min(50, now - last) - frameMs) * 0.05;
  last = now;

  // 有板子且已校正的玩家，球拍跟著板子即時轉動
  if (isHuman(0) && !isHuman(1) && !rackets[0].uid && !rackets[0].lost && rackets[1].connected) swapRackets();   // 只有一支，卻坐在玩家 2
  const poses = rackets.map((r, i) => {
    const live = r.connected && !r.info?.resting && now - r.lastPoseAt < 150 && (isHuman(i) || !running);
    game.prepareServe(i, running && !lost && live && r.calib === CALIB.DONE, r.gyro < 90);
    // 角速度一起帶著：判定只認「正在揮」的時刻，畫面把拍面送到球那裡也看同一個值
    return live ? { ...r.liveAxes(now), gyro: r.liveGyro(now) } : null;
  });
  game.racketPoses = poses.map((p,i) => rackets[i].calib === CALIB.DONE ? p : null);
  game.humanAssist = assist;                     // 先停在拍面（sim.js predictContact）用同一級的手臂範圍
  // 校正完才發球給他。雙人時，放在桌上不動的板子（待機）不等：那位玩家可能是用鍵盤
  game.waiting = rackets.map((r, i) => isHuman(i) && r.connected && r.calib !== CALIB.DONE && !(mode === '2p' && r.info?.resting));
  watchLink(now);
  if (running && !lost) {
    // 拍子高速掃過球了（球停在拍面上），板子卻沒有送出這一拍：用連續姿態補（input.js 的 missedSwing）
    const h = game.hold;
    if (h && isHuman(h.i)) rackets[h.i].missedSwing(now, game.time > h.t + HIT.holdSec - 0.02);
    game.step(dt);
    handleEvents();
    if (mode === 'check' && checker) updateCheck(now);
  }
  // 校正步驟 2（指向螢幕）完成前，遊戲還不知道螢幕在哪個方向（yaw0），畫出來的水平方向是亂的
  // （12/22 實測：使用者照步驟把拍頭指向螢幕，畫面上拍子卻指向右邊、拍面側著，以為自己握錯）。這時先用動畫。
  const shown = poses.map((p, i) => p && rackets[i].calib !== CALIB.NEED_UP && rackets[i].calib !== CALIB.NEED_POINT ? { ...p, ...rackets[i].liveAxes(now, aheadMs()) } : null);
  view.update(game, shown, dt, [0, 1].map((i) => running && isHuman(i)), assist);
  view.render(mode === '2p');
  const submitted = performance.now();
  for (const {player, timing} of frameHits) {
    swingLog({ k: 'hitTiming', p: player, uid: rackets[player].uid, transport: rackets[player].port,
      stamp: timing.stamp, radioMs: timing.radioMs, bridgeUs: timing.bridgeUs,
      receiveToRenderMs: +(submitted - timing.received).toFixed(2) });
  }
  frameHits.length = 0;
  profile?.rendered(submitted);
  updateHud(now);
  requestAnimationFrame(frame);
}

window.addEventListener('resize', () => view.resize());
layoutHud();
requestAnimationFrame(frame);

// 靜態展示版：沒有板子也沒有 bridge.py，一律直接進入電腦對打（原本要加網址參數 ?mode=demo）
start('demo');

// 除錯用
window.__game = { game, rackets, view, link };
