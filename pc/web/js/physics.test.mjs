/* 物理式擊球（真人用板子揮拍）的測試： node pc/web/js/physics.test.mjs */
import { reachCoordinates as reachArm } from './racket.js';
import { Game, COURT, PLAYER, SHOT_NAMES, predict, physicsHit, contactDirection, faceLaunch, blockLaunch, HIT } from './sim.js';
import { runTrial } from './flight-trial.js';
// 測試把球放在「拍心」都用真人的拍心（剛性模型 + 手的高度修正 armY），跟判定一致
import { armLift, humanCenter as racketCenter, racketCenter as rigidCenter, movesAside, RACKET } from './racket.js';
import { poseTrace, RacketInput } from './input.js';

let failures = 0;
function check(cond, msg) {
  console.log(`  ${cond ? 'ok:  ' : 'FAIL:'} ${msg}`);
  if (!cond) failures++;
}

{
  const high = { stroke:1, headY:.22, dir:[.31,0,-.95], assist:.6,
    pose:{dir:[0,.22,-Math.sqrt(1-.22**2)], normal:[1,0,0]} };
  check(armLift(high,.22) === .32 && armLift({...high,assist:0},.22) === 0 &&
    armLift({...high,stroke:2},.22) === 0 && armLift({...high,stroke:0},.22) === 0 &&
    armLift({...high,headY:-.7},-.7) === 0 && armLift(high,.9) === 0,
    '向下的已辨識高手可補償持拍手高度，無輔助、低手、未知和已舉高的拍軸不改動');
  for (const i of [0,1]) {
    const game = new Game();
    game.phase = 'rally'; game.lastHitter = 1-i;
    const pt = racketCenter(i,game.players[i],high.pose.dir);
    game.shuttle.p = [pt[0],pt[1]+1.0,pt[2]];
    check(game.canHit(i,high) !== null && game.canHit(i,{...high,stroke:0}) === null,
      '玩家 '+(i+1)+' 同一來球用不同手臂高度重建拍面');
    game.shuttle.p[0] += 1.25;
    check(game.canHit(i,high) === null, '偏離拍面仍然揮空');
  }
}
{
  const g = new Game(), pose = {dir:[1,0,0],normal:[0,0,1]};
  const sw = {pose, timing:{}, power:.21, age:.16, effectivePeak:664,
    accG:2.63, dir:[.65,0,.76], side:0, assist:.6, stroke:0};
  g.swing(0,sw);
  check(g.phase === 'serve', '未穩定就觸發的舊動作不能發球');
  for (let j=0;j<27;j++) { g.prepareServe(0,true,true); g.step(1/60); }
  check(g.players[0].serveReady && g.phase==='serve','只握穩，沒有揮拍就不會自動發球');
  g.swing(0,{...sw,age:.45});
  g.swing(0,{...sw,effectivePeak:366,accG:1.02});
  check(g.phase==='serve','陳舊封包和未辨識的小幅調整不發球');
  g.swing(0,sw);
  for(let j=0;j<10;j++)g.step(.016);
  g.swing(0,{...sw,power:.49,age:.041});
  check(g.drainEvents().filter(e=>e.type==='hit').length===1 && g.hitCount===1,
    '實測重現，弱發球後 160 ms 收到較強峰，只出一次球');
}
for (const fps of [30,60,144]) {
  function shown(assist, late, includeSwing, live) {
    const g=new Game(), pl=g.players[0];
    const displayed={dir:[1,0,0],normal:[0,0,1]};
    g.phase='rally';g.lastHitter=1;
    pl.x=pl.tx=0;pl.z=pl.tz=3;
    g.shuttle.p=racketCenter(0,pl,displayed.dir);
    g.shuttle.v=[0,0,2];
    g.racketPoses=live?[displayed,null]:[];
    g.rememberPositions(true);
    g.racketPoses=[];
    for(let j=0;j<Math.round(.18*fps);j++)g.step(1/fps);
    if(includeSwing)g.swing(0,{dir:[.8,0,.6], side:0, assist, power:.6, effectivePeak:880, accG:5,
      pose:{dir:[-1,0,0],normal:[0,0,1]}, age:g.time-late, timing:{}});
    return g.drainEvents().some(e=>e.type==='hit' && e.shown);
  }
  check(shown(.6,.04,true,true) && !shown(0,.04,true,true) && !shown(.6,.14,true,true) &&
    !shown(.6,.04,false,true) && !shown(.6,.04,true,false),
    fps+' FPS 回查已顯示的拍面，只允許有揮拍、時間符合且開輔助的真實姿態');
}

// 固定亂數種子，結果可重現
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DEG = Math.PI / 180;
const kmh = (v) => (v * 3.6).toFixed(0);
/* 拍頭速度方向 [往球網, 往自己右邊, 往上]：仰角 el、偏右 az（度） */
const dirOf = (el, az) => [Math.cos(el * DEG) * Math.cos(az * DEG), Math.cos(el * DEG) * Math.sin(az * DEG), Math.sin(el * DEG)];

/* 玩家 0 發高遠球，玩家 1 在球落到指定高度時用給定的揮拍回擊；回傳 hit 事件與落點 */
function physReturn(sw, yLo = 2.0, yHi = 2.4, seed = 7) {
  const g = new Game({ rng: mulberry32(seed) });
  g.swing(0, { power: 0.8, up: 1, side: 0 });
  for (let i = 0; i < 3000 && g.phase === 'rally'; i++) {
    g.step(1 / 120);
    const sh = g.shuttle;
    if (g.canHit(1) !== null && sh.v[1] < 0 && sh.p[1] < yHi && sh.p[1] > yLo) {
      g.drainEvents();
      g.swing(1, sw);
      const hit = g.drainEvents().find((e) => e.type === 'hit');
      if (!hit) return { g, hit: null };
      const pr = predict(g.shuttle.p, g.shuttle.v);
      const over = pr.netY !== null && pr.netY > COURT.netH;
      const inb = over && Math.abs(pr.land[0]) <= COURT.halfWid && pr.land[2] > 0 && pr.land[2] <= COURT.halfLen;
      return { g, hit, pr, over, inb };
    }
  }
  return { g, hit: null };
}

console.log('[物理擊球] 球往拍頭揮動的方向飛，球速由力道決定');
{
  const base = { headY: 0.9, assist: 0 };
  let r = physReturn({ ...base, dir: dirOf(30, 0), power: 0.6 });
  check(r.hit?.shot === 'clear' && r.inb && r.pr.land[2] > 4,
    `往前上方 30 度、六成力：${r.hit?.shot}，落點深度 ${r.pr?.land[2].toFixed(1)} m，${kmh(r.hit?.speed)} km/h`);
  r = physReturn({ ...base, dir: dirOf(-4, 0), power: 0.9 });
  check(r.hit?.shot === 'smash' && r.inb, `往前下壓 4 度、九成力：${r.hit?.shot}，${kmh(r.hit?.speed)} km/h，界內=${r.inb}`);
  const slow = physReturn({ ...base, dir: dirOf(10, 0), power: 0.3 });
  const fast = physReturn({ ...base, dir: dirOf(10, 0), power: 0.8 });
  check(fast.hit.speed > slow.hit.speed * 1.5 && fast.pr.land[2] > slow.pr.land[2],
    `同方向不同力道：${kmh(slow.hit.speed)} / ${kmh(fast.hit.speed)} km/h，落點 ${slow.pr.land[2].toFixed(1)} / ${fast.pr.land[2].toFixed(1)} m`);
  const left = physReturn({ ...base, dir: dirOf(25, -20), power: 0.5 });
  const right = physReturn({ ...base, dir: dirOf(25, 20), power: 0.5 });
  // 玩家 1 面向 +z，他的右邊是 -x
  check(right.pr.land[0] < -0.5 && left.pr.land[0] > 0.5,
    `往右 / 往左揮：落點 x = ${right.pr.land[0].toFixed(2)} / ${left.pr.land[0].toFixed(2)}`);
}

console.log('[固定來球] 同一拍重複二十次，預測與遊戲各自算落點');
{
  const swing = { elevation: 18, power: 0.6, offset: 0.12 };
  const trials = Array.from({ length: 20 }, (_, i) => {
    let seed = i + 1;
    return runTrial(swing, () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296));
  });
  const edge = trials[0], center = runTrial({ ...swing, offset: 0 });
  check(trials.every(r => r && r.point.pos.every((n,i) => Math.abs(n - edge.point.pos[i]) < 1e-9)),
    '固定角度、力道、觸球位置，換 20 個亂數種子仍落在同一處');
  check(center.hit.speed > edge.hit.speed && Math.abs(center.hit.launch.raw.el - edge.hit.launch.raw.el) < 1e-9,
    '偏心球比同方向的甜蜜點擊球慢，保留揮拍仰角');
  check(runTrial({ ...swing, offset: 1 }) === null, '超出水平可及距離，這一瞬間揮空');

  for (const [elevation, reason] of [[-4, '得分'], [-15, '掛網']]) {
    const { prediction: pr, point } = runTrial({ elevation, power: 0.85, offset: 0 });
    check(point.reason === reason && pr.netHit === (reason === '掛網') &&
      Math.hypot(pr.land[0] - point.pos[0], pr.land[2] - point.pos[2]) < 0.001 &&
      pr.path.at(-1).y === 0,
      `揮拍 ${elevation}°：${point.reason}，到網面高度 ${pr.netY.toFixed(2)} m，預測及比賽落點 z = ${pr.land[2].toFixed(2)} / ${point.pos[2].toFixed(2)} m`);
  }
  const around = predict([4, 1, 1], [0, 0, -20]);
  const short = predict([0, 0.01, 0.04], [0, -15, -20]);
  check(!around.netHit && around.netY < COURT.netH && around.land[2] < 0, '從網柱外飛過，低於網高仍能穿越網面');
  check(short.netY === null && short.land[2] > 0, '同一步先落地，停止在己方');
}

console.log('[拍面] 鏡像站位、擦框和畫格間穿越');
{
  function crossing(player, fps, sideMiss, delayed) {
    const g = new Game(), side = player === 0 ? 1 : -1, pl = g.players[player];
    const pose = { dir:[0,1,0], normal:[0,0,-side] };
    const sw = { pose, dir:dirOf(-5,0), headY:1, power:0.85, assist:0, side:0 };
    g.phase = 'rally'; g.lastHitter = 1-player;
    pl.tx = pl.x; pl.tz = pl.z;
    const center = racketCenter(player,pl,pose.dir);
    g.shuttle.p = [center[0]+sideMiss,center[1],center[2]-side*0.14];
    g.shuttle.v = [0,0,side*40];
    g.rememberPositions();
    if (!delayed) g.swing(player,sw);
    g.step(1/fps);
    if (delayed) g.swing(player,{ ...sw, age:1/fps });
    return g.drainEvents().find(e => e.type === 'hit');
  }
  for (const player of [0,1]) {
    for (const fps of [30,60,144]) {
      const live = crossing(player,fps,0,false), delayed = crossing(player,fps,0,true);
      check(live && delayed && Math.abs(live.pos[2]-delayed.pos[2]) < 0.001 &&
        live.backdated > 0 && !crossing(player,fps,0.50,false),
        `玩家 ${player+1}，${fps} FPS：40 m/s 穿拍可擊中，晚到時擊球點相差 < 1 mm，旁移 50 cm（超出無輔助的左右範圍 45 cm）揮空`);
    }
    const g = new Game(), pl = g.players[player], side = player === 0 ? 1 : -1;
    g.phase = 'rally'; g.lastHitter = 1-player;
    const pose = { dir:[side,0,0], normal:[0,0,side] };
    g.shuttle.p = racketCenter(player,pl,pose.dir);
    const sw = { pose,dir:dirOf(5,0),power:0.6,assist:0 };
    check(g.canHit(player,sw) !== null && g.canHit(player,{...sw,pose:{...pose,dir:[-side,0,0]}}) === null,
      '球在伸向側邊的弦面中心，反向伸拍就碰不到');
    g.shuttle.p[2] += 0.30;
    check(g.canHit(player,sw) === null, '球在拍心前方 30 cm（超出無輔助的前後範圍 25 cm），還碰不到');
    g.shuttle.p = racketCenter(player,pl,pose.dir);
    g.shuttle.p[1] -= 1;
    check(g.whiffReason(player,sw) === 'racketHigh', '低球從拍頭下方經過，提示往下接');
    g.shuttle.p[1] += 2;
    check(g.whiffReason(player,sw) === 'racketLow', '高球從拍頭上方經過，提示往上接');
  }
  const shot = (elevation,power,height) => runTrial({elevation,power,height,offset:0})?.hit.shot;
  check(shot(-4,.85,2.2)==='smash' && shot(-1,.85,2.2)==='drive' &&
    shot(-4,.85,1.35)!=='smash' && shot(5,.10,2.2)==='drop',
    '同樣強度：高點明顯下壓是殺球、近平揮是平抽、低點下壓不算殺球；輕送網前是吊球');
}

console.log('[拍面] 姿態變動時的掃掠');
{
  function sweep(player, fps, useTrace, miss) {
    const g = new Game(), pl = g.players[player], r = new RacketInput(player);
    const q = angle => [Math.cos(angle*DEG/2), Math.sin(angle*DEG/2),0,0];
    const trace = poseTrace([{stamp:1020, q:q(65)}, {stamp:1040, q:q(90)}],
      1000,q(40),x => r.racketAxes(x));
    g.phase = 'rally'; g.lastHitter = 1-player;
    pl.tx = pl.x; pl.tz = pl.z;
    g.shuttle.p = racketCenter(player,pl,trace(.02).dir);
    g.shuttle.p[2] += miss;
    g.shuttle.v = [0,0,0];
    g.rememberPositions();
    for (let t = 0; t < .05-1e-8; t += 1/fps) g.step(Math.min(.05-t,1/fps));
    g.swing(player,{pose:trace(0),trace:useTrace ? trace : null,age:.05,assist:0,
      power:.75,side:0,dir:dirOf(-6,0),headY:trace(0).dir[1]});
    return g.drainEvents().find(e=>e.type==='hit');
  }
  for (const player of [0,1]) for (const fps of [30,60,144]) {
    const hit = sweep(player,fps,true,0);
    check(hit && hit.backdated > .02 && !sweep(player,fps,false,0) && !sweep(player,fps,true,.4),
      `P${player+1} / ${fps} FPS：峰值後拍面掃到球才算，偏 40 cm 仍揮空`);
  }
}
console.log('[真人揮拍] 低來球、峰值偏晚及板端事件延遲');
{
  function returnLowBall(player, fps, peak, age, horizontal = 0, assist = 0.6) {
    const g = new Game({ rng: mulberry32(17) }), pl = g.players[player];
    const side = player === 0 ? 1 : -1;
    const pose = { dir: [0,1,0], normal: [0,0,-side] };
    const center = racketCenter(player, pl, pose.dir);
    g.phase = 'rally';
    g.lastHitter = 1 - player;
    pl.tx = pl.x; pl.tz = pl.z;
    g.shuttle.p = [center[0] + horizontal, center[1] - 0.5, center[2]];
    g.shuttle.v = [0, 0, side * 18];
    g.rememberPositions();
    const advance = duration => {
      for (let left = duration; left > 1e-8; left -= 1/fps) g.step(Math.min(left, 1/fps));
    };
    advance(peak + age);
    g.swing(player, { pose, dir: dirOf(12,0), power: 0.65, side: 0, assist, age });
    advance(0.18);
    return g.drainEvents().some(e => e.type === 'hit' && e.player === player);
  }
  for (const player of [0,1]) {
    for (const fps of [30,60,144]) {
      for (const age of [0,0.035]) {
        check(returnLowBall(player, fps, 0.07, age),
          `低球回擊 P${player+1} / ${fps} FPS / 事件延遲 ${age*1000} ms：低 50 cm、峰值晚 70 ms 仍接到`);
        check(!returnLowBall(player, fps, 0.22, age) &&
          !returnLowBall(player, fps, 0.07, age, 1.2) &&
          !returnLowBall(player, fps, 0.07, age, 0, 0),
          '超出回看時間、橫向距離過遠、關閉輔助時均揮空');
      }
    }
  }
}

console.log('[物理擊球] 沒有輔助時會失誤；輔助只修正容許範圍內的誤差');
{
  const steep = { dir: dirOf(-30, 0), power: 0.9, headY: 0.9 };
  let r = physReturn({ ...steep, assist: 0 });
  check(r.hit && !r.over, `後場往下 30 度猛壓、無輔助：掛網 / 不過網`);
  r = physReturn({ ...steep, assist: 1 });
  check(r.hit && r.inb && r.hit.shot === 'smash',
    `同一拍、輔助高：修成剛好過網的${SHOT_NAMES[r.hit?.shot]}（仰角 ${r.hit?.launch.raw.el.toFixed(0)} -> ${r.hit?.launch.final.el.toFixed(0)} 度）`);
  const long = { dir: dirOf(20, 0), power: 1, headY: 0.9 };
  r = physReturn({ ...long, assist: 0 });
  check(r.hit && r.over && !r.inb, `全力往前上方、無輔助：出底線 (落點 ${r.pr?.land[2].toFixed(1)} m)`);
  r = physReturn({ ...long, assist: 0.6 });
  check(r.hit && r.inb,
    `同一拍、輔助中：減速後落在界內 (落點 ${r.pr?.land[2].toFixed(1)} m，${r.hit?.launch.raw.speed.toFixed(0)} -> ${r.hit?.launch.final.speed.toFixed(0)} m/s)`);
  const wide = { dir: dirOf(25, 60), power: 0.7, headY: 0.9 };
  r = physReturn({ ...wide, assist: 0.15 });
  check(r.hit && r.over && !r.inb, `方向偏 60 度、輔助低：出邊線 (落點 x ${r.pr?.land[0].toFixed(1)} m)`);
  r = physReturn({ ...wide, assist: 1 });
  check(r.hit && r.inb, `同一拍、輔助高：轉回界內 (落點 x ${r.pr?.land[0].toFixed(1)} m)`);
}

console.log('[物理擊球] 拍頭高度要對得上球的高度');
{
  let r = physReturn({ dir: dirOf(30, 0), power: 0.6, headY: -0.8, assist: 0.3, buffer: 0 });
  check(r.hit === null, '球在頭頂 (2.0~2.4 m) 卻把拍子朝下揮、輔助低：揮空');
  r = physReturn({ dir: dirOf(30, 0), power: 0.6, headY: -0.8, assist: 1 });
  check(r.hit !== null, '同樣的揮法、輔助高：不檢查高度，打得到');
  r = physReturn({ dir: dirOf(45, 0), power: 0.6, headY: -0.5, assist: 0.6 }, 0.6, 1.0);
  check(r.hit?.shot === 'lift' && r.inb, `等球掉到膝蓋高度再低手往上撈：${r.hit?.shot}，界內=${r.inb}`);
}

console.log('[物理擊球] 引拍先碰到球、緊接著才是真正的揮拍：以後者為準');
{
  const weak = { dir: dirOf(5, 0), power: 0.05, headY: 0.9, assist: 0.6 };
  const real = { dir: dirOf(30, 0), power: 0.7, headY: 0.9, assist: 0.6 };
  const { g, hit } = physReturn(weak);
  const count = g.hitCount;
  for (let i = 0; i < 18; i++) g.step(1 / 120);          // 0.15 秒後
  g.drainEvents();
  g.swing(1, real);
  const re = g.drainEvents().find((e) => e.type === 'hit');
  check(hit && re && re.rehit && re.speed > hit.speed * 2 && g.hitCount === count,
    `第一下 ${kmh(hit.speed)} km/h -> 重新擊球 ${kmh(re?.speed)} km/h，擊球數不變`);
  check(hit && re && re.pos.every((v,i) => v === hit.pos[i]), '引拍修正從原觸球點出發');
  for (let i = 0; i < 60; i++) g.step(1 / 120);          // 再過 0.5 秒（共 0.65 秒，超過 0.5 秒的時間窗）就不能再改
  g.drainEvents();
  g.swing(1, { ...real, power: 1 });
  check(!g.drainEvents().some((e) => e.type === 'hit'), '超過時間窗：不能再打第二次');
}

/* 玩家 0 發高遠球；條件成立的那一刻玩家 1 揮拍，回傳之後 0.6 秒內發生的事件 */
function swingWhen(pred, sw, seed = 7) {
  const g = new Game({ rng: mulberry32(seed) });
  g.swing(0, { power: 0.8, up: 1, side: 0 });
  for (let i = 0; i < 3000 && g.phase === 'rally'; i++) {
    g.step(1 / 120);
    if (pred(g)) {
      g.drainEvents();
      const y = g.shuttle.p[1];
      g.swing(1, sw);
      for (let k = 0; k < 72; k++) g.step(1 / 120);
      const ev = g.drainEvents();
      return { y, hit: ev.find((e) => e.type === 'hit' && e.player === 1), whiff: ev.find((e) => e.type === 'whiff') };
    }
  }
  return { y: NaN };
}

console.log('[接球] 不是有揮就打得到：要看時機和拍頭高度');
{
  const over = { dir: dirOf(20, 0), power: 0.6, headY: 0.9, assist: 0.6 };   // 舉高拍子（拍頭約 2.25 m）
  const mine = (g) => g.shuttle.p[2] < -0.5 && g.shuttle.v[1] < 0;           // 球過網、正在往下掉
  let r = swingWhen((g) => mine(g) && g.shuttle.p[1] < 5.5, over);
  check(!r.hit && r.whiff?.why === 'early', `球還在 ${r.y.toFixed(1)} m 高就揮：揮空（${r.whiff?.why}）`);
  r = swingWhen((g) => mine(g) && g.shuttle.p[1] < 2.9, over);
  check(!!r.hit, `球掉到 ${r.y.toFixed(1)} m、拍子在 2.25 m：打到（${r.hit?.shot}）`);
  r = swingWhen((g) => mine(g) && g.shuttle.p[1] < 3.6, over);
  check(!!r.hit && !r.whiff, `稍微早一點（球在 ${r.y.toFixed(1)} m）：容許時間內球掉進範圍，還是打到`);
  r = swingWhen((g) => mine(g) && g.shuttle.p[1] < 1.0, over);
  check(!r.hit && r.whiff?.why === 'late', `球已經掉到 ${r.y.toFixed(1)} m 才舉高揮：揮空（${r.whiff?.why}）`);
  r = swingWhen((g) => mine(g) && g.shuttle.p[1] < 1.0, { ...over, dir: dirOf(45, 0), headY: -0.5 });
  check(!!r.hit, `同樣的時機改成放低拍子往上撈：打到（${r.hit?.shot}）`);
  r = swingWhen((g) => mine(g) && g.shuttle.p[1] < 5.5, { ...over, assist: 1 });
  const strict = swingWhen((g) => mine(g) && g.shuttle.p[1] < 3.6, { ...over, assist: 0 });
  check(!r.hit && !strict.hit, '太早揮：輔助開到最高也打不到；輔助關掉時連「稍微早」都不行');

  // 沒打在甜蜜點，球速會變慢
  const sweet = swingWhen((g) => mine(g) && g.shuttle.p[1] < 2.3, over);
  const edge = swingWhen((g) => mine(g) && g.shuttle.p[1] < 1.5, over);
  check(sweet.hit && edge.hit && edge.hit.speed < sweet.hit.speed * 0.9 && edge.hit.quality < sweet.hit.quality,
    `甜蜜點 ${kmh(sweet.hit?.speed)} km/h（品質 ${sweet.hit?.quality.toFixed(2)}），打在邊緣 ${kmh(edge.hit?.speed)} km/h（品質 ${edge.hit?.quality.toFixed(2)}）`);
}

console.log('[接球] 板子晚送出的事件（弱的揮拍會先保留 0.12 秒）用 age 推回真正揮拍的時刻');
{
  const over = { dir: dirOf(20, 0), power: 0.2, headY: 0.9, assist: 0.6 };
  const mine = (g) => g.shuttle.p[2] < -0.5 && g.shuttle.v[1] < 0;
  const now = swingWhen((g) => mine(g) && g.shuttle.p[1] < 1.2, over);
  const dated = swingWhen((g) => mine(g) && g.shuttle.p[1] < 1.2, { ...over, age: 0.15 });
  check(!now.hit && now.whiff?.why === 'late', '球已經掉到 1.2 m 才收到事件、沒有 age：以為現在才揮，揮空');
  check(!!dated.hit && dated.hit.backdated > 0.1 && dated.hit.pos[1] > 1.8,
    `同一刻收到、但 age = 0.15 秒：推回去那時球在 ${dated.hit?.pos[1].toFixed(2)} m，打到（${dated.hit?.shot}）`);
  const tooOld = swingWhen((g) => mine(g) && g.shuttle.p[1] < 5.5, { ...over, age: 0.15 });
  check(!tooOld.hit, '推回去那一刻球也不在球拍上：一樣是揮空');
}

console.log('[落地] 只補判落地以前的真實拍面接觸');
for (const player of [0,1]) for (const fps of [30,60,144]) {
  const low = (age, offset) => {
    const g = new Game(), pl = g.players[player], s = player ? -1 : 1;
    const pose = {dir:[0,-1,0], normal:[0,0,-s]};
    g.racketPoses = [pose,pose];
    g.phase = 'rally'; g.lastHitter = 1-player;
    pl.tx = pl.x; pl.tz = pl.z;
    g.shuttle.p = racketCenter(player, pl, pose.dir);
    g.shuttle.p[0] += offset;
    g.shuttle.v = [0,-5,s*3];
    g.rememberPositions();
    const advance = t => { for (; t > 1e-8; t -= 1/fps) g.step(Math.min(t,1/fps)); };
    advance(.18);
    g.swing(player,{pose,dir:dirOf(40,0),power:.65,side:0,assist:0,age});
    advance(.19);
    const events = g.drainEvents();
    return [events.filter(e=>e.type==='hit').length,events.filter(e=>e.type==='point').length].join();
  };
  check(low(.18,0)==='1,0' && low(.02,0)==='0,1' && low(.18,.6)==='0,1',
    `P${player+1} / ${fps} FPS：延遲 180 ms 可救落地前的球，落地後出手與偏框仍只判一分`);
}

console.log('[跑動接球] 以揮拍當時的球與球員位置判定');
{
  const sw = { dir: dirOf(18, 0), power: 0.6, headY: 0.85, side: 0, assist: 0 };
  const serve = new Game();
  serve.drainEvents();
  serve.swing(0, { ...sw, twistOnly: true });
  check(serve.phase === 'serve' && serve.players[0].pending === null &&
    !serve.drainEvents().length, '調整拍柄方向不顯示揮空，發球仍留在手上');
  for (const player of [0,1]) {
    const match = new Game(), side = player ? -1 : 1, pl = match.players[player];
    match.phase = 'rally'; match.lastHitter = 1-player;
    match.shuttle.p = [0,6,3*side]; match.shuttle.v = [0,0,0];
    match.racketPoses = [];
    const pose = {dir:[1,0,0],normal:[0,1,0]};
    match.racketPoses[player] = pose;
    const ball = [0,1.35+RACKET.armY,3*side];
    match.planIntercept(player,{path:[{x:0,y:ball[1],z:ball[2],vy:-1,t:1.5}],land:ball,t:2});
    for (let j=0;j<20;j++) match.step(.01);
    const oldTarget = pl.tx, oldX = pl.x;
    pose.dir = [-1,0,0];
    match.step(.01);
    check(pl.tx > oldTarget+1.9 && Math.abs(pl.x-oldX)<0.1,'換邊持拍會更新跑位目標，角色仍按速度移動');
    for (let j=0;j<40;j++) match.step(.01);
    match.shuttle.p=[...ball];
    match.drainEvents();
    match.swing(player,{...sw,pose,assist:0});
    check(match.drainEvents().some(e=>e.type==='hit' && e.player===player),'調整方向後球穿過新拍心，無輔助也可回擊');
  }
  function moving(startX, targetX) {
    const g = new Game();
    g.phase = 'rally'; g.lastHitter = 1;
    g.shuttle.p = [0, 2.2, 3.6]; g.shuttle.v = [0, 0, 0];
    Object.assign(g.players[0], { x: startX, tx: targetX, z: 3.6, tz: 3.6 });
    g.rememberPositions();
    for (let j = 0; j < 12; j++) g.step(1 / 60);
    g.swing(0, { ...sw, age: 0.195 });
    return g.drainEvents();
  }
  const away = moving(0.55, 2).find(e => e.type === 'hit');
  check(away && Math.abs(away.backdated - 0.195) < 1e-7, '195 ms 前還碰得到、現在已跑遠：還原到畫格間的出手時刻，算擊中');
  const toward = moving(1.4, 0);
  check(!toward.some(e => e.type === 'hit') && toward.some(e => e.type === 'whiff'),
    '出手及其後 40 ms 都搆不到、現在才跑到：揮空');
  const g = new Game();
  g.phase = 'rally'; g.lastHitter = 1;
  g.shuttle.p = [0.68, 2.56, g.players[0].z];
  check(g.canHit(0,sw) === null, '水平與高度各用掉 80% 的可及距離：合併後在橢球外');
  g.shuttle.p[0] = 0;
  check(g.canHit(0,sw) !== null, '相同高度移到角色正上方：可以碰到球');
  g.swing(0, { ...sw, twistOnly: true });
  check(g.lastHitter === 1 && !g.players[0].pending, '回合中只轉拍柄，即使球在範圍內也不出球');
}

console.log('[物理擊球] 模擬真人（方向、力道都有誤差）對電腦，各輔助等級的結果');
{
  const gauss = (rng) => (rng() + rng() + rng() + rng() - 2) * 1.73;     // 約 N(0,1)
  const rates = {};
  for (const assist of [1, 0.6, 0.3, 0]) {
    const rng = mulberry32(1234);
    let hits = 0, good = 0, net = 0, out = 0, rallies = 0, points = 0, won = 0;
    const g = new Game({ rng: mulberry32(99), pointsToWin: 1e9 });
    g.ai = [false, true];
    g.aiSkill = 0.6;
    let plan = null;
    for (let step = 0; step < 60 * 60 * 40 && points < 400; step++) {
      g.step(1 / 60);
      const sh = g.shuttle;
      if (g.phase === 'serve' && g.server === 0 && g.phaseT > 0.5) g.swing(0, { power: 0.8, up: 1, side: 0 });
      if (g.phase === 'rally' && g.canHit(0) !== null) {
        // 真人不會在球一進範圍就揮：等球掉到自己想打的高度
        if (!plan) plan = { y: sh.p[1] > 2.3 ? 2.0 + rng() * 0.4 : Math.max(0.5, sh.p[1] - 0.2 - rng() * 0.5) };
        if (sh.p[1] <= plan.y || sh.v[1] > 0) {
          const h = sh.p[1], r = rng();
          let el, pw;
          if (h > 1.9) {
            if (r < 0.4) { el = -8; pw = 0.85; }          // 殺球
            else if (r < 0.8) { el = 30; pw = 0.65; }     // 高遠球
            else { el = -3; pw = 0.12; }                  // 吊球
          } else if (h > 1.25) { el = 10; pw = 0.5; }     // 平抽
          else if (r < 0.75) { el = 45; pw = 0.6; }       // 挑球
          else { el = 40; pw = 0.08; }                    // 放小球
          g.swing(0, {
            dir: dirOf(el + gauss(rng) * 9, gauss(rng) * 14 + (rng() < 0.5 ? -12 : 12)),
            power: Math.max(0, Math.min(1, pw + gauss(rng) * 0.12)),
            headY: Math.max(-1, Math.min(1, (h - 1.35) + gauss(rng) * 0.3)), assist,
          });
          plan = null;
        }
      } else if (g.phase !== 'rally') plan = null;
      for (const e of g.drainEvents()) {
        if (e.type === 'hit' && e.player === 0 && e.shot !== 'serve') {
          hits++;
          const pr = predict(sh.p, sh.v);
          const over = pr.netY !== null && pr.netY > COURT.netH;
          if (!over) net++;
          else if (Math.abs(pr.land[0]) <= COURT.halfWid && Math.abs(pr.land[2]) <= COURT.halfLen) good++;
          else out++;
        }
        if (e.type === 'point') { points++; rallies += g.hitCount; if (e.scorer === 0) won++; }
      }
    }
    rates[assist] = good / hits;
    const pct = (n, d) => `${((100 * n) / d).toFixed(0)}%`;
    console.log(`  輔助 ${assist}: 擊球 ${hits} 次，界內 ${pct(good, hits)}，掛網/不過網 ${pct(net, hits)}，出界 ${pct(out, hits)}；` +
      `平均每分 ${(rallies / points).toFixed(1)} 拍，真人得分率 ${pct(won, points)}`);
  }
  check(rates[1] > 0.9, `輔助高：界內率 ${(rates[1] * 100).toFixed(0)}% > 90%`);
  check(rates[1] >= rates[0.6] && rates[0.6] >= rates[0.3] && rates[0.3] >= rates[0], '輔助越低，失誤越多');
  check(rates[0.6] > 0.7 && rates[0] < 0.8, `輔助中 ${(rates[0.6] * 100).toFixed(0)}% 仍打得起來，無輔助 ${(rates[0] * 100).toFixed(0)}% 明顯比較難`);
}

console.log('[物理擊球] 出球方向：預設用峰值量到的方向；換算到接觸時刻時，拍頭速度跟著球拍一起轉');
{
  // 12/21 實測：高手揮拍的峰值在拍子揮過頭頂之後，峰值拍頭方向中位數 −64°，接觸點比峰值早 20～45 ms。
  const shaftAt = sec => (20 - sec * 1400) * DEG;            // 峰值時拍桿仰角 20°，每秒轉 1400°
  const poseOf = e => ({ dir: [0, Math.sin(e), -Math.cos(e)], normal: [0, -Math.cos(e), -Math.sin(e)] });
  const trace = sec => poseOf(shaftAt(sec));
  const base = { dir: dirOf(-70, 0), power: .9, side: 0, assist: .6, stroke: 0, headY: Math.sin(20 * DEG) };
  const elOf = sw => Math.asin(sw.dir[2]) / DEG;
  // 預設（lagShare 0）：接觸時刻是從拍心模型推的，誤差大，直接用峰值方向
  const plain = contactDirection({ ...base, trace, peakTime: 1 }, 1 - .04);
  check(HIT.lagShare === 0 && plain.lag === 0 && plain.sw.dir === base.dir, '預設：用峰值量到的方向');
  const savedShare = HIT.lagShare;
  HIT.lagShare = 1;                                           // 以下測換算本身
  const early = contactDirection({ ...base, trace, peakTime: 1 }, 1 - .04);
  const late = contactDirection({ ...base, trace, peakTime: 1 }, 1 + .02);
  const none = contactDirection({ ...base, peakTime: 1 }, 1 - .04);
  check(Math.abs(early.lag - 56) < .5 && Math.abs(elOf(early.sw) + 14) < .5,
    `早峰值 40 ms 接觸：拍桿高 ${early.lag.toFixed(0)}°，出球仰角 −70° → ${elOf(early.sw).toFixed(0)}°`);
  check(late.lag < -20 && elOf(late.sw) < -70, `峰值後才碰到（收拍時）：更往下 ${elOf(late.sw).toFixed(0)}°`);
  check(none.lag === 0 && none.sw.dir === base.dir, '沒有連續姿態：維持峰值方向');
  check(Math.hypot(...early.sw.dir) > .999 && Math.hypot(...early.sw.dir) < 1.001, '調整後仍是單位向量');

  // 12/23 高球：峰值時拍桿朝後上方（135°，越過頭頂往前轉），拍頭速度沿拍面法線、仰角 45°。
  // 早 40 ms 接觸時拍子還在更後面（191°），拍頭速度幾乎朝上：出球要更高，不是更低。
  const backAt = sec => (135 - sec * 1400) * DEG;
  const backTrace = sec => poseOf(backAt(sec));
  const over = { ...base, dir: dirOf(45, 0), headY: Math.sin(45 * DEG), trace: backTrace, peakTime: 1 };
  const withVel = contactDirection({ ...over, headVel: [0, 1, 0] }, 1 - .04);
  const shaftOnly = contactDirection(over, 1 - .04);
  check(withVel.lag > 25 && elOf(withVel.sw) > 70,
    `拍桿朝後：早接觸 → 拍頭速度仰角 45° → ${elOf(withVel.sw).toFixed(0)}°（跟著球拍轉）`);
  check(shaftOnly.lag < 0, `只看拍桿仰角差（舊算法）正負號相反：${shaftOnly.lag.toFixed(0)}°`);

  // 中後場（離網 4.4 m）頭頂 2.3 m 的高手揮拍，中輔助：用接觸時拍桿要過網，只看峰值會掛網
  function overheadFromBack(useTrace) {
    const g = new Game({ rng: mulberry32(5) }), pl = g.players[0];
    pl.z = pl.tz = 4.6; pl.x = pl.tx = 0;
    g.phase = 'rally'; g.lastHitter = 1; g.time = 1;
    const contactPose = trace(-.04);
    // 球放在剛性拍心（2.3 m）：比真人拍心低 armY，仍在中輔助的上下範圍內
    g.shuttle.p = rigidCenter(0, pl, contactPose.dir);
    g.shuttle.v = [0, -3, 1];
    const sw = { ...base, pose: trace(0), trace: useTrace ? trace : null, peakTime: 1.04 };
    const snap = { t: 1, p: [...g.shuttle.p], v: [...g.shuttle.v], players: g.players.map(({ x, z }) => ({ x, z })) };
    const hit = g.tryHit(0, useTrace ? sw : { ...sw, pose: contactPose }, null, snap) &&
      g.drainEvents().find(e => e.type === 'hit');
    let point = null;
    for (let k = 0; k < 600 && !point; k++) { g.step(1 / 120); point = g.drainEvents().find(e => e.type === 'point'); }
    return { hit, point };
  }
  const steep = HIT.steepEl; HIT.steepEl = -90;               // 這裡比的是兩種角度的算法，先關掉「壓太陡」的輔助
  const withTrace = overheadFromBack(true), peakOnly = overheadFromBack(false);
  HIT.steepEl = steep;
  check(withTrace.hit && withTrace.point?.scorer === 0,
    `用接觸時拍桿：${SHOT_NAMES[withTrace.hit?.shot]} 仰角 ${withTrace.hit?.launch.final.el.toFixed(0)}°，${withTrace.point?.reason}`);
  check(peakOnly.hit && peakOnly.point?.scorer === 1,
    `只看峰值方向：仰角 ${peakOnly.hit?.launch.final.el.toFixed(0)}°，${peakOnly.point?.reason}`);
  HIT.lagShare = savedShare;
}

console.log('[手臂可以彎] 拍頭朝下時手能抬高、拍頭朝上時手能放低');
{
  const off = (dirY, dy, a = .3) => Math.hypot(...reachArm([0, dy, 0], a, dirY));
  check(off(-.65, .57) <= 1 && off(-.65, .57, 0) > 1, '拍頭朝下、胸前球比拍心高 57 cm（混合球第四組第 29 顆）：打得到；無輔助照舊揮空');
  check(off(.86, -.5) <= 1, '拍子豎著、短發球比拍心低 50 cm：打得到');
  check(off(-.8, 1.2) > 1 && off(.9, -1.4) > 1, '低手揮頭頂的球、高手揮膝蓋的球：還是揮空');
  check(Math.abs(off(.8, .4) - 1) < 1e-9 && off(-.8, -.4) > .8, '手已經伸直的方向：範圍不變（往下最多差 8 公分，見 armDrop）');
  // 12/23 02:01 低手由下往上撈，球比拍心高 0.7～1.0 m，7 拍都被判「拍子太低」
  const scoop = (dirY, dy, raised = 0, a = .3) => Math.hypot(...reachArm([0, dy, 0], a, dirY, raised));
  check(scoop(-.45, .9) <= 1 && scoop(0, .9) <= 1 && scoop(-.45, 1.1) > 1, '拍子放低再往上撈：球比拍心高 90 cm 打得到，高 110 cm 揮空');
  check(scoop(-.45, .9, 1) > 1 && scoop(.5, .9) > 1 && scoop(-.45, .9, 0, 0) > 1, '等球時舉高的、拍頭已經朝上的、無輔助：不放寬');
}

console.log('[舉高再平揮] 等球時拍子舉高，手在頭旁邊，平著揮也搆得到還沒掉下來的球');
{
  const off = (dirY, dy, raised, a = .3) => Math.hypot(...reachArm([0, dy, 0], a, dirY, raised));
  check(off(.4, .65, 1) <= 1 && off(.4, .65, 0) > 1, '球比拍心高 65 cm：舉高等球再平揮打得到，拍子本來就放低的揮空');
  check(off(.4, .65, 1, 0) > 1, '無輔助：不放寬');
  // 反過來：等球時拍子就放低，手也在低處，平著揮往下搆得到（12/22 有 6 下只差 0.45～0.71 m）
  check(off(.1, -.65, 0) <= 1 && off(.1, -.65, 1) > 1, '球比拍心低 65 cm：等球時拍子就放低的打得到，舉高等球的揮空');
  check(off(.1, -.65, 0, 0) > 1 && off(.1, -1, 0) > 1, '無輔助、或球再低一點：還是揮空');
  check(off(-.7, 1.2, 1) > 1 && off(0, 1, 1) > 1, '舉高之後往下撈、或球還在很高的地方：還是揮空');
  // 等球時的高度在揮拍中不更新：平揮的時候拍子已經放平，仍然記得揮之前是舉高的
  const g = new Game(), step = (dirY, gyro, n) => {
    for (let k = 0; k < n; k++) { g.racketPoses = [{ dir: [0, dirY, Math.sqrt(1 - dirY ** 2)], normal: [0, 0, -1], gyro }, null]; g.step(1 / 60); }
  };
  step(.8, 30, 40); const up = g.raised(0);
  step(.1, 1200, 6); const swinging = g.raised(0);
  step(-.5, 30, 60); const down = g.raised(0);
  check(up === 1 && swinging === 1 && down === 0, `拍子舉高 ${up}、揮拍中 ${swinging}、放低之後 ${down}`);
}

console.log('[跟著球] 預定的擊球時刻過了還沒揮，角色繼續跟著球；提示換成現在該用的揮法');
{
  const ready = { dir: [0, .8, .6], normal: [0, .6, -.8], gyro: 20 };
  function waitOut(feed, trackLead) {
    const saved = PLAYER.trackLead; PLAYER.trackLead = trackLead;
    const g = new Game({ rng: mulberry32(3) }); g.ai = [false, true]; g.feed = feed; g.reset();
    let far = 0, plan = null; const cues = [];
    for (let k = 0; k < 60 * 8; k++) {
      g.racketPoses = [ready, null]; g.step(1 / 60);
      const pl = g.players[0], ball = g.shuttle.p;
      if (g.phase !== 'rally' || g.landedAt !== null) { if (plan) break; continue; }
      plan ??= pl.intercept.time;
      const cue = g.strokeCue(0), text = cue && `${cue.now ? '現在' : '準備'}${{ high: '高手', mid: '平揮', low: '低手' }[cue.stroke]}`;
      if (text && cues.at(-1) !== text) cues.push(text);
      if (g.time > plan && ball[1] > .8) { const c = racketCenter(0, pl, ready.dir); far = Math.max(far, Math.hypot(ball[0] - c[0], ball[2] - c[2])); }
    }
    PLAYER.trackLead = saved;
    return { far, cues };
  }
  const now = waitOut('body', PLAYER.trackLead), before = waitOut('body', 0);
  check(now.far < .3 && before.far > .6, `胸口球等到 0.8 m 高：球離拍子最遠 ${now.far.toFixed(2)} m（以前停在原地，${before.far.toFixed(2)} m）`);
  check(now.cues.join() === '準備高手,現在高手,現在平揮,現在低手', `提示依序：${now.cues.join(' → ')}`);
  const low = waitOut('low', PLAYER.trackLead);
  check(low.cues.join() === '準備低手,現在低手', `網前低球：${low.cues.join(' → ')}`);
  const g = new Game(); g.phase = 'rally'; g.lastHitter = 0; g.players[0].intercept = { time: .1, pos: [0, 2, 3] };
  check(g.strokeCue(0) === null, '剛打出去的人不用提示');
}

console.log('[跑位] 真人的角色跑得比較快，但預定的擊球時刻不變');
{
  const pose = { dir: [0, .8, .6], normal: [0, .6, -.8], gyro: 20 };
  const run = (human) => { const g = new Game(), pl = g.players[0]; g.ai = [!human, true]; g.racketPoses = [human ? pose : null, null]; pl.x = pl.tx = 0; pl.z = 3; pl.tz = 6; g.server = 1; g.phase = 'point'; g.step(.05); return (pl.z - 3) / .05; };
  check(Math.abs(run(true) - PLAYER.humanSpeed) < 1e-6 && Math.abs(run(false) - PLAYER.speed) < 1e-6, `真人 ${run(true).toFixed(1)} m/s、電腦 ${run(false).toFixed(1)} m/s`);
  const planAt = (speed) => {
    const saved = PLAYER.humanSpeed; PLAYER.humanSpeed = speed;
    const g = new Game(), pl = g.players[0]; g.ai = [false, true]; g.racketPoses = [pose, null]; pl.x = 0; pl.z = 3.6; g.phase = 'rally'; g.lastHitter = 1; g.hitCount = 2;
    g.shuttle = { p: [0, 1.5, -4], v: [2.5, 7, 14] }; g.planIntercept(0, predict(g.shuttle.p, g.shuttle.v)); PLAYER.humanSpeed = saved; return pl.intercept.time;
  };
  check(planAt(PLAYER.speed) === planAt(PLAYER.humanSpeed), `預定時刻都是 ${planAt(PLAYER.humanSpeed).toFixed(2)} 秒，提示不會變早`);
}

console.log('[拍面決定方向] 拍子側著掃過球時，球往拍面朝的方向飛');
{
  const deg = (r) => Math.asin(r.up) / DEG;
  // 玩家 0 面向 -z。拍面法線與拍頭速度都在往前的鉛直面內：拍面仰角 a、揮動仰角 v
  const swing = (a, v, more = {}) => ({ dir: [Math.cos(v*DEG), 0, Math.sin(v*DEG)], face: [0, Math.sin(a*DEG), -Math.cos(a*DEG)],
    headVel: [Math.sin((v-a)*DEG), Math.cos((v-a)*DEG), 0], effectivePeak: 1100, ...more });
  const same = [[30,30],[26,30],[34,30],[-20,-25]].map(([a,v]) => [faceLaunch(swing(a,v)), v]);
  check(same.every(([r,v]) => Math.abs(deg(r)-v) < .01 && r.drive > .999), '拍面正對揮動方向（差 5° 以內）：跟以前一樣是揮動方向，力道不打折');
  const open = faceLaunch(swing(60, 0));
  check(Math.abs(deg(open)-54.3) < .5 && open.drive > .5 && open.drive < .55,
    `低手拍面朝上 60°、拍子水平往前掃：球往上 ${deg(open).toFixed(0)}°，力道剩 ${Math.round(open.drive*10)} 成`);
  // 高手維持揮動方向：12/22 對打 11:14:55，拍面離揮動方向 51° 的殺球，看拍面會變成往上 10° 的慢球
  const smash = faceLaunch(swing(30, -20, { headY: .9 }));
  check(Math.abs(deg(smash)+20) < .01 && smash.drive === 1, '高手往下壓：拍面沒完全轉正也照樣往下殺，力道不打折');
  const steps = Array.from({ length: 41 }, (_, i) => faceLaunch(swing(60, 0, { headY: -.05+i*.01 })));
  check(steps.every((r, i) => !i || (deg(r) <= deg(steps[i-1])+.01 && deg(steps[i-1])-deg(r) < 3 && r.drive >= steps[i-1].drive-1e-9)),
    '拍頭從手的高度抬到高手：兩種規則平滑過渡，沒有突然跳掉');
  const flat = faceLaunch(swing(5, 0));
  check(Math.abs(deg(flat)) < .01 && flat.drive > .999, '拍面朝前平推：平球，力道全部傳給球');
  check(faceLaunch({ dir: dirOf(10, 0) }).drive === 1 && Math.abs(deg(faceLaunch({ dir: dirOf(10, 0) }))-10) < .01, '沒有拍面資料（鍵盤、舊紀錄）：維持揮動方向');
  // 反手用另一面擊球：板子的法線朝後下方，結果跟正手一樣
  const back = swing(60, 0), n = back.face.map((x) => -x), hv = back.headVel.map((x) => -x);
  check(Math.abs(deg(faceLaunch({ ...back, face: n, headVel: hv }))-deg(open)) < .01, '反手用拍子背面打：一樣往拍面朝的方向');
  // 幾乎側著掃、還稍微往下：是來球自己撞上朝上的拍面，不能反過來往地上打（12/22 09:39 第 9 顆）
  const chop = { dir: [.82, 0, -.57], face: [.3, .34, -.89], headVel: [0, -.11, -.99], effectivePeak: 1100 };
  check(deg(faceLaunch(chop, [0,-4,6])) > 15, `側著往下切、拍面朝上：球往上 ${deg(faceLaunch(chop, [0,-4,6])).toFixed(0)}°`);

  // 12/22 混合球第三組，7 顆掛網的低球：[第幾顆, 有效角速度, 揮動方向, headVel, 拍面法線]
  const real = [[6, 907, [.99,-.15,.07], [0,.18,-.98], [.46,.84,-.29]], [26, 1090, [.94,-.35,.03], [0,.09,-1], [.42,.87,-.25]],
    [36, 1100, [.99,-.1,-.13], [0,.41,-.91], [.73,.4,-.56]], [39, 1307, [.98,-.17,-.04], [0,.34,-.94], [.36,.8,-.47]],
    [40, 1095, [.96,-.23,.17], [0,.5,-.87], [.44,.73,-.52]], [45, 1179, [.99,.13,.11], [0,.78,-.63], [.58,.49,-.65]],
    [48, 1217, [.99,-.12,-.06], [0,.44,-.9], [.65,.54,-.54]]];
  const el = real.map(([,peak,dir,headVel,face]) => deg(faceLaunch({ dir, headVel, face, effectivePeak: peak }, [0,-4,6])));
  check(real.every((r) => r[2][2] < .18) && el.every((x) => x >= 15), `真人 7 顆掛網的低球：揮動方向 −7～10°，拍面算進去是 ${el.map((x) => x.toFixed(0)).join('、')}°`);
}

console.log('[跑位] 學習「揮拍時拍心比等球時偏多少」，只補左右');
{
  // 12/22 實測：等球時拍子朝上，揮到峰值時拍頭偏右，球都從拍心左邊 0.7～1.3 m 經過。
  const ready = { dir: [0, 1, 0], normal: [0, 0, -1] };
  const right = { dir: [0.8, 0.2, -Math.sqrt(1 - 0.68)], normal: [0, 0, -1] };
  const g = new Game(), pl = g.players[0];
  g.phase = 'rally'; g.lastHitter = 1;
  const wait = () => { pl.intercept = { time: g.time + 2, pos: [0, 1.6, 3] }; for (let k = 0; k < 30; k++) { g.time += 1 / 60; g.stanceOffset(0, ready); } };
  const expected = racketCenter(0, { x: 0, z: 0 }, right.dir)[0] - racketCenter(0, { x: 0, z: 0 }, ready.dir)[0];
  wait();
  g.learnStance(0, { pose: ready, dir: [1, 0, 0], power: .2, age: .05 });
  check(g.stanceBias[0] === 0, '輕的引拍不學');
  for (let k = 0; k < 8; k++) { wait(); g.learnStance(0, { pose: right, dir: [1, 0, 0], power: .8, age: .05 }); }
  check(expected > HIT.stanceMax && Math.abs(g.stanceBias[0] - HIT.stanceMax) < 1e-9,
    `揮拍時拍心偏右 ${expected.toFixed(2)} m：八拍後只補到上限 ${g.stanceBias[0].toFixed(2)} m，人不會站到離球很遠的地方`);
  const slight = { dir: [0.12, Math.sqrt(1 - 0.12 ** 2), 0], normal: [0, 0, -1] }, g3 = new Game();
  g3.phase = 'rally'; g3.lastHitter = 1;
  for (let k = 0; k < 12; k++) {
    g3.players[0].intercept = { time: g3.time + 2, pos: [0, 1.6, 3] };
    for (let n = 0; n < 30; n++) { g3.time += 1 / 60; g3.stanceOffset(0, ready); }
    g3.learnStance(0, { pose: slight, dir: [1, 0, 0], power: .8, age: .05 });
  }
  check(Math.abs(g3.stanceBias[0] - 0.12) < .01, `偏差小於上限時照實學到（${g3.stanceBias[0].toFixed(2)} m）`);
  const off = g.stanceOffset(0, ready), live = racketCenter(0, { x: 0, z: 0 }, ready.dir);
  check(Math.abs(off[0] - live[0] - g.stanceBias[0]) < 1e-9 && off[2] === live[2], '跑位只往左右補，前後不動');
  const target = g.interceptStance(0, 0, 3, off);
  check(Math.abs(target.x + off[0]) < 1e-9 && target.x < -0.5, `角色往左站 ${(-target.x).toFixed(2)} m，讓球來到揮拍時的拍心`);
  const g2 = new Game(); g2.ai[0] = true; g2.phase = 'rally'; g2.lastHitter = 1;
  g2.players[0].intercept = { time: 5, pos: [0, 1.6, 3] };
  for (let k = 0; k < 30; k++) { g2.time += 1 / 60; g2.stanceOffset(0, ready); }
  g2.learnStance(0, { pose: right, dir: [1, 0, 0], power: .9, age: .05 });
  check(g2.stanceBias[0] === 0, '電腦不學');
}

const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
/* 拍桿朝 dir、拍面盡量朝 look 的姿態（場景座標，玩家 0 面向 −z） */
const holdPose = (dir, look = [0, 0, -1], gyro = 0) => { const d = unit(dir), k = look.reduce((s, v, j) => s + v * d[j], 0); return { dir: d, normal: unit(look.map((v, j) => v - k * d[j])), gyro }; };

console.log('[接殺] 殺球打在拍子上會自己彈回去，不必揮拍');
{
  /* 發球機殺一顆球過來，拍子擺成 pose（pose 可以是函式：依時間變）。回傳第一顆的結果 */
  function defend(pose, { seed = 1, side = null, assist = .3, swing = null, tries = 40 } = {}) {
    for (let k = 0; k < tries; k++) {
      const g = new Game({ rng: mulberry32(seed + k * 101) }); g.ai = [false, true]; g.feed = 'smash'; g.reset(); g.humanAssist = assist;
      let cue = null, hit = null, whiff = null, held = null, sent = false;
      while (g.phase === 'serve') { cue = g.strokeCue(0) ?? cue; g.racketPoses = [typeof pose === 'function' ? pose(-1) : pose, null]; g.step(1 / 60); }
      if (side && cue.side !== side) continue;
      g.drainEvents(); const t0 = g.time;
      for (let n = 0; n < 300; n++) {
        g.racketPoses = [typeof pose === 'function' ? pose(g.time - t0) : pose, null]; g.step(1 / 60);
        if (swing && !sent && held && g.time - held >= .06) { sent = true; swing(g, held); }
        for (const e of g.drainEvents()) {
          if (e.type === 'hold') held = e.t; else if (e.type === 'whiff') whiff = e;
          else if (e.type === 'hit') hit = { ...e, pr: predict(e.pos, g.shuttle.v) };
          else if (e.type === 'point') return { cue, hit, whiff, held, point: e, n: g.hitCount };
        }
      }
    }
    return null;
  }
  const many = (pose, o) => Array.from({ length: 30 }, (_, k) => defend(pose, { ...o, seed: 1000 * k + 7 }));
  const rate = (R) => R.filter((r) => r.hit?.shot === 'block').length / R.length;
  const inside = (R) => R.filter((r) => r.hit && r.point.scorer === 0).length / R.length;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const L = holdPose([-.85, .1, -.35]), Rt = holdPose([.85, .1, -.35]);
  const ll = many(L, { side: 'left' }), rr = many(Rt, { side: 'right' });
  check(rate(ll) > .9 && rate(rr) > .9, `拍子橫著放低在球來的那一側：左 ${pct(rate(ll))}、右 ${pct(rate(rr))} 擋到`);
  check(inside(ll) > .85 && inside(rr) > .85, `擋回去進場：左 ${pct(inside(ll))}、右 ${pct(inside(rr))}`);
  const depth = [...ll, ...rr].filter((r) => r.hit).map((r) => -r.hit.pr.land[2]).sort((a, b) => a - b);
  check(depth[depth.length >> 1] < 4, `擋回去是短球（落點離網中位數 ${depth[depth.length >> 1].toFixed(1)} m），沒有平白變成強力回擊`);
  const lr = many(Rt, { side: 'left' }), rl = many(L, { side: 'right' }), up = many(holdPose([.2, .95, -.1]), {}), point = many(holdPose([0, .05, -1], [0, 1, 0]), {});
  const missed = (R, whys) => { const M = R.filter((r) => !r.hit); return M.length > 5 && M.every((r) => whys.includes(r.point.miss?.why)); };
  // 12/22 14:04：左邊的殺球 8 顆有 3 顆沒接到，都是拍子還在右邊、角色卻站著等反手，差 0.6～0.8 m
  check([lr, rl].every((R) => rate(R) > .9 && inside(R) > .85), `拍子在另一側：角色自己站過去，球在左、拍子在右 ${pct(rate(lr))}，球在右、拍子在左 ${pct(rate(rl))} 擋到`);
  const slide = (T) => (t) => { const u = (t - T) / .3; return u <= 0 ? Rt : u >= 1 ? L : holdPose(Rt.dir.map((v, k) => v + u * (L.dir[k] - v)), [0, 0, -1], 400); };
  const over = [-.2, 0, .1, .2].map((T) => many(slide(T), { side: 'left' }));
  check(over.every((R) => rate(R) > .8), `球殺過來的前後才把拍子從右邊移到左邊（花 0.3 秒）：早 0.2 秒、同時、晚 0.1、晚 0.2 秒開始移，${over.map((R) => pct(rate(R))).join('、')} 擋到`);
  check(rate(up) < .45 && missed(up, ['high', 'left', 'right']) && up.some((r) => r.point.miss?.why === 'high'), `拍子舉高：只擋到 ${pct(rate(up))}，提示「拍子太高」`);
  check(rate(point) === 0 && missed(point, ['face']), '拍頭指向螢幕、拍面朝上：擋不到，提示「拍面沒朝螢幕」');
  check(many(L, { side: 'left' }).every((r) => !r.whiff && !r.held), '拍子拿穩時直接彈回去，不必等揮拍資料');

  // 拍子在動：先停在拍面。後來有算數的揮拍就照揮拍打，沒有就擋回去
  const moving = holdPose([-.85, .1, -.35], [0, 0, -1], 700);
  const wait = many(moving, { side: 'left' }).filter((r) => r.held);
  check(wait.length > 20 && wait.every((r) => r.hit?.shot === 'block' && r.hit.held), `拍子在動、沒有揮拍：先停在拍面，再擋回去（${wait.length} 顆）`);
  const push = many(moving, { side: 'left', swing: (g, t) => { const age = g.time - t; g.swing(0, { dir: dirOf(25, 0), power: .4, side: 0, assist: .3, timing: {}, stroke: 2, headY: .1, effectivePeak: 900, accG: 4, age, pose: moving }); } }).filter((r) => r.held);
  check(push.length > 20 && push.filter((r) => r.hit && r.hit.shot !== 'block').length > .9 * push.length, `拍子在動、揮拍也算數：照揮拍打出去（${push.length} 顆）`);

  const g = new Game(); Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 2 }); g.players[1].lastHit = { shot: 'clear' }; g.shuttle.v = [0, -4, 3];
  check(!g.blockable(0), '一般的高球、平球不能用擋的，還是要揮拍');
  g.players[1].lastHit = { shot: 'smash' }; g.ai = [true, true]; check(!g.blockable(0), '電腦不用這條規則');
  g.ai = [false, true]; check(g.blockable(0), '殺球可以擋');

  // 出球：正面擋回去往網前落；沒輔助時照拍面角度走
  const p = [0, .9, 3.4], v = [0, -6, 14];
  const open = blockLaunch(p, v, unit([0, .35, -1]), 1, .3), down = blockLaunch(p, v, unit([0, -.6, -1]), 1, 0);
  check(open.pr.netY > COURT.netH && open.pr.land[2] < 0 && open.pr.land[2] > -COURT.halfLen, `拍面微微朝上：過網 ${open.pr.netY.toFixed(2)} m，落在離網 ${(-open.pr.land[2]).toFixed(1)} m`);
  check(!(down.pr.netY > COURT.netH) || down.pr.netHit, '拍面朝下又沒有輔助：掛網或沒過網');
  const flip = blockLaunch(p, v, unit([0, -.35, 1]), 1, .3);
  check(flip.v.every((x, k) => Math.abs(x - open.v[k]) < 1e-9), '反手用另一面擋：結果一樣');
}

console.log('[接殺] 殺球一預告，角色就先站過去');
{
  const Rt = holdPose([.85, .1, -.35]), L = holdPose([-.85, .1, -.35]), R = [];
  for (const [name, pose] of [['右', Rt], ['左', L]]) for (let k = 0; k < 30; k++) {
    const g = new Game({ rng: mulberry32(k * 101 + 9) }); g.ai = [false, true]; g.feed = 'smash'; g.reset(); g.humanAssist = .3;
    let side = null, x0 = null, n = 0;
    while (g.phase === 'serve') { const c = g.strokeCue(0); if (c && side === null) { side = c.side; x0 = g.players[0].x; } n += c && side !== c.side; g.racketPoses = [pose, null]; g.step(1 / 60); }
    const pl = g.players[0], z = racketCenter(0, pl, pose.dir)[2], pt = predict(g.shuttle.p, g.shuttle.v).path.find((p) => p.z >= z), stand = pt.x - (racketCenter(0, pl, pose.dir)[0] - pl.x);
    R.push({ name, side, n, moved: pl.x - x0, left: Math.abs(stand - pl.x) });
  }
  const wrong = R.filter((r) => (r.name === '右') !== (r.side === 'right')), worst = Math.max(...wrong.map((r) => r.left));
  check(R.every((r) => r.side && !r.n), `每顆都有預告，預告期間左右不會變（${R.length} 顆）`);
  check(wrong.length > 15 && worst < 1.3, `拍子在另一側時，打出來那一刻離該站的位置最多 ${worst.toFixed(2)} m（0.3 秒跑得到 ${(.3 * PLAYER.humanSpeed).toFixed(1)} m）`);
}

console.log('[往左擺拍] 只是把拍子移到左邊準備反手，不算揮拍');
{
  // [往前, 往右, 往上]、速度沿藍色面法線的比例。前四個是 12/22 14:01～14:03 被算成打到球的擺拍，後面是同一段時間真正的揮拍
  const cos = (d) => Math.cos(d * Math.PI / 180), sin = (d) => Math.sin(d * Math.PI / 180), at = (deg, up = 0) => { const h = Math.sqrt(1 - up * up); return [h * cos(deg), h * sin(deg), up]; };
  check([[-57, .9], [-90, .8], [-120, .5], [-145, .3]].every(([d, l]) => movesAside(at(d, -.3), l)), '往左 57～145°、藍色面在前：是擺拍');
  check([[-90, -.5], [-130, -.4]].every(([d, l]) => movesAside(at(d), l)), '拍面一直朝螢幕往左掃（後半段背面在前）：也是');
  check([[0, -.95], [40, -1], [80, -.9]].every(([d, l]) => !movesAside(at(d, .3), l)), '反手推球（往前到往右、背面在前）：不是');
  check([[-40, .95], [0, .97], [30, .9]].every(([d, l]) => !movesAside(at(d), l)) && !movesAside(at(-90, -.95), .9) && !movesAside(at(-90), -.9), '正手、直直往下壓、背面在前往左掃：都不是');

  // 遊戲規則：球在左邊才擋；接殺時連續幾下都擋；連續第 3 下（prepare = false）照舊算揮拍
  const rally = (shot, left) => { const g = new Game({ rng: mulberry32(1) }); g.ai = [false, true]; Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 3 }); g.shuttle.v = [0, -2, 4]; g.players[1].lastHit = { shot }; g.players[0].leftBall = left; return g; };
  const sw = { prepare: true, aside: true, age: .04, effectivePeak: 800, accG: 3, stroke: 0, power: .4 }, third = { ...sw, prepare: false }, real = { ...third, aside: false };
  check(rally('clear', true).boardRejection(0, sw) === 'prepare' && rally('clear', false).boardRejection(0, sw) === null, '球在左邊：擺拍不算；球在右邊、中間：照舊算揮拍');
  check(rally('clear', true).boardRejection(0, third) === null && rally('smash', true).boardRejection(0, third) === 'prepare' && rally('smash', true).boardRejection(0, real) === null, '連續第 3 下算揮拍（可能是校正指歪）；接殺時擺拍一律不算，真的揮拍照算');

  // 左邊球：拍子從右邊掃到左邊時經過球，以前球會停在拍面、直接打出去
  const right = holdPose([.5, .3, -.6]), left = holdPose([-.8, .1, -.4]), mix = (u) => holdPose(right.dir.map((v, k) => v + u * (left.dir[k] - v)), [0, 0, -1], 700);
  function holds(rule) {
    const keep = RACKET.asideDeg; RACKET.asideDeg = rule; let n = 0, asides = 0, runs = 0;
    for (const seed of [5, 6, 7, 8]) for (let t1 = .4; t1 < 1.3; t1 += .05) {
      const g = new Game({ rng: mulberry32(seed) }); g.ai = [false, true]; g.feed = 'left'; g.reset(); g.humanAssist = .3; let t0 = null, seen = false;
      for (let k = 0; k < 60 * 6; k++) {
        const t = t0 === null ? -1 : g.time - t0, u = (t - t1) / .15;
        g.racketPoses = [u <= 0 ? right : u >= 1 ? left : mix(u), null]; g.step(1 / 60);
        if (g.phase !== 'rally' || g.landedAt !== null) { if (t0 !== null) break; continue; }
        t0 ??= g.time; asides += +!!g.players[0].aside; seen ||= g.drainEvents().some((e) => e.type === 'hold');
      }
      n += seen; runs++;
    }
    RACKET.asideDeg = keep; return { n, asides, runs };
  }
  const off = holds(999), on = holds(50);
  check(off.n >= 5 && on.n === 0 && on.asides > 0, `拍子往左移的時候經過球：以前 ${off.runs} 次裡 ${off.n} 次球停在拍面，現在 ${on.n} 次`);

  // 先擺拍、0.3 秒後才往前推：只算推的那一下
  function push(rejectPrepare, forward = true) {
    const g = new Game({ rng: mulberry32(6) }); g.ai = [false, true]; g.feed = 'left'; g.reset(); g.humanAssist = .3;
    const still = { ...left, gyro: 20 }, moving = { ...left, gyro: 700 }, hits = []; let first = null, sent = false;
    const swing = (dir, power, extra) => g.swing(0, { dir, power, side: 0, assist: .3, timing: {}, stroke: 0, headY: .1, effectivePeak: 900, accG: 4, age: .03, pose: moving, headVel: [0, .9, 0], face: moving.normal, ...extra });
    for (let k = 0; k < 60 * 6 && !hits.length; k++) {
      g.racketPoses = [still, null]; g.step(1 / 60);
      const c = racketCenter(0, g.players[0], left.dir), b = g.shuttle.p, near = g.phase === 'rally' && Math.hypot(b[0] - c[0], b[2] - c[2]) < .35;
      if (near && b[1] - c[1] < .45 && first === null) { first = g.time; swing(at(-90), .3, { aside: true, prepare: rejectPrepare }); }
      if (forward && first !== null && !sent && g.time - first >= .1) { sent = true; swing(at(20, .4), .45, {}); }
      hits.push(...g.drainEvents().filter((e) => e.type === 'hit' && e.player === 0));
    }
    return { hits, first, t: g.time };
  }
  const now = push(true), alone = [push(true, false), push(false, false)];
  check(now.hits.length === 1 && now.hits[0].power === .45 && alone[0].hits.length === 0 && alone[1].hits.length === 1,
    `先擺拍再往前推：打到球的是推的那一下（擺拍之後 ${(now.t - now.first).toFixed(2)} 秒）；只擺拍不推，球不會被打出去（規則關掉就會）`);
}

console.log('[停在拍面] 畫面上球已經停在拍面、也有聲音，就一定打得出去');
{
  /* 球掉過拍心。act(g, t)：每一格呼叫一次，t 是球停住之後幾秒（還沒停住是負的） */
  function fall(act = () => {}, { dir = [.4, .1, -.9], gyro = 600, shot = 'clear', x = 0, v = [0, -5, 4], left = false, back = .5 } = {}) {
    const g = new Game({ rng: mulberry32(3) }), pl = g.players[0], pose = holdPose(dir, [0, 0, -1], gyro);
    g.ai = [false, true]; Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 3, humanAssist: .3 }); g.players[1].lastHit = { shot };
    pl.x = pl.tx = x; pl.z = pl.tz = PLAYER.baseZ; pl.leftBall = left;
    const p0 = racketCenter(0, pl, pose.dir), v0 = [...v];
    for (let t = 0; t < back; t += 1 / 960) { const k = .215 * Math.hypot(...v0) / 960; for (let j = 0; j < 3; j++) { v0[j] += k * v0[j] + (j === 1 ? 9.81 / 960 : 0); p0[j] -= v0[j] / 960; } }   // 往回推 back 秒
    g.shuttle.p = p0; g.shuttle.v = v0;
    g.racketPoses = [pose, null]; g.hist = []; g.rememberPositions();
    const r = { g, whiffs: 0 };
    for (let k = 0; k < 150 && !r.end; k++) {
      g.racketPoses = [pose, null]; act(g, r.stop ? g.time - r.stop.t : -1, pose);
      if (g.stopped) r.held = g.time - g.stopped.t;
      const p = r.stop?.p; g.step(1 / 60);
      for (const e of g.drainEvents()) {
        if (e.type === 'hold') r.stop ??= { t: e.t, p: e.pos };
        else if (e.type === 'whiff') r.whiffs += !e.quiet;
        else if (e.type === 'hit') { r.hit = e; r.wait = e.t - r.stop?.t; r.jump = p && Math.hypot(...p.map((n, j) => n - g.shuttle.p[j])); r.v = [...g.shuttle.v]; r.end = 'hit'; }
        else if (e.type === 'point') { r.end = e.reason; r.scorer = e.scorer; }
      }
    }
    return r;
  }
  /* 停住之後 when 秒送一次揮拍；before = true 是停住之前 0.08 秒 */
  const once = (when, sw, before = false) => { let sent = false; return (g, t, pose) => { if (sent || (before ? g.time < .43 : t < when)) return; sent = true; const p = { power: .5, side: 0, assist: .3, timing: {}, stroke: 0, headY: .1, effectivePeak: 1100, accG: 4, age: .03, dir: dirOf(25, 0), pose, ...sw }; if (!g.boardRejection(0, p)) g.swing(0, p); }; };

  const none = fall();
  check(none.hit?.touch && none.hit.held && Math.abs(none.wait - HIT.touchSec) < .03 && none.whiffs === 0, `拍子碰到球、板子卻沒送揮拍事件：等 ${none.wait?.toFixed(2)} 秒後照碰到的那一下打出去（以前球會穿過去）`);
  check(none.jump < .6 && none.v[2] < 0 && none.hit.power < .3, `球從停住的地方飛出去，很輕（${Math.round(none.hit.speed * 3.6)} km/h）`);
  const real = [.1, .17, .25].map((t) => fall(once(t, { age: t })));
  check(real.every((r) => r.hit && !r.hit.touch && r.hit.power === .5 && r.jump < .6), `真正的揮拍晚到 ${real.map((r) => r.wait.toFixed(2)).join('、')} 秒：照那一拍打，球從停住的地方飛出去，不會跳`);
  const high = fall(undefined, { dir: [.1, .85, -.5], v: [0, -2, 2] });
  check(high.hit?.touch && Math.abs(high.wait - HIT.touchSec) < .03 && high.hit.pos[1] > 2, `高的地方碰到（${high.hit?.pos[1].toFixed(1)} m，球還沒落地）：一樣等 ${high.wait?.toFixed(2)} 秒就打出去`);
  // 當成擺拍、太輕：停住之前收到的也算
  const turned = dirOf(20, 35), drop = (sw, o) => fall(once(0, { dir: turned, ...sw }, true), o);
  const prep = drop({ prepare: true, aside: true, power: .4 }, { left: true }), soft = drop({ effectivePeak: 450, accG: 1.2, power: .1 });
  check([prep, soft].every((r) => r.hit?.touch && Math.atan2(r.v[0], -r.v[2]) > .1) && Math.abs(none.v[0]) < .01 && prep.hit.power === .4 && soft.hit.power === .1, '被當成擺拍、太輕的那一下，接著就碰到球：照它的方向和力道打出去');
  const two = fall((g, t, pose) => { if (g.time > .43 && !g.k) { g.k = 1; for (const [power, peak] of [[.4, 900], [.05, 300]]) g.boardRejection(0, { prepare: true, aside: true, power, effectivePeak: peak, accG: 1, age: .03, dir: turned, pose, assist: .3 }); } }, { left: true });
  check(two.hit?.power === .4, '連著兩下都不算：用比較用力的那一下');
  const onBall = fall(once(.05, { prepare: true, aside: true }), { left: true });
  check(onBall.hit && !onBall.hit.touch && onBall.wait < .1, `球已經停在拍面上，這一下就不會再當成擺拍（${onBall.wait?.toFixed(2)} 秒打出去）`);
  // 時間窗差一點：這一拍用零輔助的時間窗判定，逼出揮空
  const strict = (o) => fall(once(.13, { age: .001, assist: 0, ...o }));
  const late = strict({}), light = strict({ power: .05 });
  check(late.hit?.touch && late.whiffs === 0 && late.wait < .2, `用力揮、時機差一點，但球就停在拍面上：不說揮空，直接打出去（${late.wait?.toFixed(2)} 秒）`);
  check(light.hit?.touch && light.hit.power === .05 && light.wait > HIT.touchSec - .03, '很輕的引拍判揮空：不搶先打掉，等到時間到');

  check(fall(undefined, { gyro: 100 }).end !== 'hit' && !fall(undefined, { gyro: 100 }).stop, '拍子沒在動：球不會停住，也不會自己打出去');
  const out = fall(undefined, { x: 1.6, v: [4, -5, 1] });
  check(out.stop && out.end === '出界' && out.scorer === 0 && out.held < .2, `本來就會出界的球：碰到也不算打，${out.held.toFixed(2)} 秒就放開，讓它落地得分`);
  const low = fall((g, t, pose) => { pose.gyro = t >= 0 || g.shuttle.p[1] < .6 ? 600 : 50; }, { dir: [.3, -.9, -.3], v: [0, -9, 3] });
  check(low.hit?.touch && low.hit.pos[1] < .6, `快落地才碰到（離地 ${low.hit?.pos[1].toFixed(2)} m）：等的時候球已經落地，還是打得出去`);
  const smash = fall(undefined, { dir: [.85, .1, -.35], shot: 'smash', v: [0, -4, 9], back: .15 });
  check(smash.hit?.shot === 'block' && smash.wait < HIT.touchSec - .1, '殺球照舊：等不到揮拍就擋回去');
}

console.log('[左邊的低球] 角色先站到球的右邊等反手；拍子一直在右邊才繞過去用正手');
{
  const right = { ...holdPose([.5, .3, -.6]), gyro: 20 }, left = { ...holdPose([-.8, .1, -.4]), gyro: 20 };
  function drill(feed, poseAt, seed = 5) {
    const g = new Game({ rng: mulberry32(seed) }); g.ai = [false, true]; g.feed = feed; g.reset(); g.humanAssist = .3;
    const cues = []; let t0 = null, best = Infinity, run = 0, last = null, wait = null;
    for (let k = 0; k < 60 * 8; k++) {
      g.racketPoses = [poseAt(t0 === null ? -1 : g.time - t0), null]; g.step(1 / 60);
      const pl = g.players[0];
      if (g.phase !== 'rally' || g.landedAt !== null) { if (t0 !== null) break; continue; }
      t0 ??= g.time; if (last !== null) run += Math.abs(pl.x - last); last = pl.x;
      const cue = g.strokeCue(0); if (cue) { const text = `${cue.now ? '現在' : '準備'}${cue.back ? '反手' : ''}${{ high: '高手', mid: '平揮', low: '低手' }[cue.stroke]}`; if (cues.at(-1) !== text) cues.push(text); if (cue.now) wait ??= g.shuttle.p[1]; }
      const c = racketCenter(0, pl, g.racketPoses[0].dir), b = g.shuttle.p;
      if (b[1] < 1.4 && b[1] > .6) best = Math.min(best, Math.hypot(b[0] - c[0], b[2] - c[2]));
    }
    return { cues, best, run, y: wait };
  }
  const seeds = [5, 6, 7, 8, 9, 10], avg = (L) => L.reduce((a, b) => a + b, 0) / L.length;
  const follow = seeds.map((s) => drill('left', (t) => t > .45 ? left : right, s)), stay = seeds.map((s) => drill('left', () => right, s));
  check([...follow, ...stay].every((r) => r.cues.join() === '準備反手低手,現在低手'), `提示依序：${follow[0].cues.join(' → ')}，拍子移動中不會跳來跳去`);
  check(follow.every((r) => r.best < .25), `發球後 0.45 秒把拍子移到左邊：球離拍子最近 ${Math.max(...follow.map((r) => r.best)).toFixed(2)} m 以內`);
  check(avg(follow.map((r) => r.run)) < avg(stay.map((r) => r.run)) - .4, `角色少跑 ${(avg(stay.map((r) => r.run)) - avg(follow.map((r) => r.run))).toFixed(1)} m（反手 ${avg(follow.map((r) => r.run)).toFixed(1)}、正手 ${avg(stay.map((r) => r.run)).toFixed(1)}）`);
  check(stay.every((r) => r.best < .4), `拍子一直在右邊（想用正手）：角色會繞過去，也碰得到（${Math.max(...stay.map((r) => r.best)).toFixed(2)} m 以內）`);
  const far = seeds.map((s) => drill('right', () => right, s)), chest = seeds.map((s) => drill('body', () => right, s));
  check([...far, ...chest].every((r) => !r.cues.some((c) => c.includes('反手'))), '右邊、中間的球不叫你用反手');

  // 網前短球：以前球還在 2 m 高就喊「準備舉高」，照著打 26 下只有 4 下打到
  const short = seeds.map((s) => drill('short', () => right, s));
  check(short.every((r) => r.cues[0].includes('低手') && !r.cues.some((c) => c.includes('高手')) && r.y < 1.9 && r.y > 1.6), `網前短球一開始就說低手，球掉到 ${short[0].y.toFixed(1)} m 才喊「現在」（揮到的時候約 1.4 m）`);
  // 太早撈：說「等球掉下來」，不是「手舉高一點」
  const g = new Game({ rng: mulberry32(5) }); g.ai = [false, true]; g.feed = 'short'; g.reset(); g.humanAssist = .3;
  const scoop = { ...holdPose([.5, -.6, -.6]), gyro: 900 }; let why = null;
  for (let k = 0; k < 60 * 8 && !why; k++) {
    g.racketPoses = [right, null]; g.step(1 / 60); const pl = g.players[0], c = racketCenter(0, pl, scoop.dir), b = g.shuttle.p;
    if (g.phase === 'rally' && g.shuttle.v[1] < 0 && b[1] > 1.9 && b[1] < 2.2 && Math.hypot(b[0] - c[0], b[2] - c[2]) < .3) why = g.whiffReason(0, { dir: dirOf(40, 0), pose: scoop, assist: .3, power: .6, age: 0 });
  }
  check(why === 'wait' || why === null, `短球還在 2 m 高就往上撈：提示「等球掉下來再揮」（${why}）`);
}

console.log('[跨一步] 同一顆球，高手、平手、低手都碰得到；打多高、什麼時候揮還是玩家的事');
{
  const poses = { 高手: holdPose([.1, .85, -.5], [0, 0, -1], 900), 平手: holdPose([.5, 0, -.87], [0, 0, -1], 900), 低手: holdPose([.3, -.5, -.8], [0, 0, -1], 900) };
  const place = (pose, d, step = 1, assist = .3) => {
    const keep = RACKET.step; RACKET.step = step;
    const g = new Game({ rng: mulberry32(3) }); g.ai = [false, true]; Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 3 }); g.humanAssist = assist;
    const c = racketCenter(0, g.players[0], pose.dir); g.shuttle.p = c.map((v, k) => v + d[k]); g.shuttle.v = [0, -4, 3]; g.racketPoses = [pose, null];
    const hit = g.canHit(0, { pose, dir: dirOf(20, 0), power: .6, assist, side: 0 }) !== null, shift = g.reachShift(0, pose, assist);
    RACKET.step = keep; return { hit, shift };
  };
  for (const [name, pose] of Object.entries(poses)) {
    check(place(pose, [0, 0, .9]).hit && place(pose, [.8, 0, 0]).hit && place(pose, [-.8, 0, 0]).hit && !place(pose, [0, 0, .9], 0).hit && !place(pose, [.8, 0, 0], 0).hit,
      `${name}：球在拍心後面 0.9 m、左右 0.8 m，跨一步都碰得到（以前揮空）`);
    check(!place(pose, [0, 1.1, 0]).hit && !place(pose, [0, -1.1, 0]).hit && !place(pose, [0, 0, 1.3]).hit, `${name}：高度差 1.1 m、離 1.3 m 還是揮空`);
  }
  check(!place(poses.平手, [0, 0, .5], 1, 0).hit, '輔助關掉：不幫忙跨步');
  // 輕輕挑：峰值只有 600 dps，整下只有一瞬間超過 400；沒有這條規則時早 0.1 秒就揮空
  const slow = (peak, gyro, soft = HIT.activeSoft) => {
    const keep = HIT.activeSoft; HIT.activeSoft = soft; const g = new Game({ rng: mulberry32(3) }); g.ai = [false, true]; Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 3 });
    const pose = { ...poses.低手, gyro }; g.shuttle.p = racketCenter(0, g.players[0], pose.dir); g.shuttle.v = [0, -4, 3];
    const ok = g.canHit(0, { pose, peak, effectivePeak: peak, dir: dirOf(40, 0), power: .15, assist: .3, side: 0 }) !== null; HIT.activeSoft = keep; return ok;
  };
  check(slow(600, 200) && !slow(600, 200, 400) && !slow(600, 100) && !slow(1700, 200) && slow(1700, 450), '輕的揮拍，拍子慢下來（200 dps）還算在揮；用力的揮拍門檻不變，停住的拍子一律不算');
  const near = place(poses.平手, [0, 0, .3]).shift[2], mid = place(poses.平手, [0, 0, .6]).shift[2], out = place(poses.平手, [0, 1.4, 0]).shift;
  check(Math.abs(near - .3) < 1e-9 && mid > .2 && mid < .6 && out.every((v) => v === 0), `畫面：手臂搆得到就貼著球，遠一點先跨一部分（0.6 m 的球先跨 ${mid.toFixed(2)} m），高度不對就不會靠過去`);

  // 擋殺球不能跟著放寬：人不動，只有手臂搆得到的才擋得回去
  const wall = (x) => {
    const g = new Game({ rng: mulberry32(3) }), still = holdPose([.5, .1, -.85], [0, 0, -1], 20); g.ai = [false, true]; Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 3 }); g.humanAssist = .3;
    g.players[1].lastHit = { shot: 'smash', t: 0 }; const pl = g.players[0], c = racketCenter(0, pl, still.dir); g.shuttle.p = [c[0] + x, c[1], c[2] - .6]; g.shuttle.v = [0, 0, 22]; g.racketPoses = [still, null]; g.rememberPositions(true);
    for (let k = 0; k < 8; k++) { pl.tx = pl.x; pl.tz = pl.z; pl.intercept = null; g.step(1 / 60); }
    return g.drainEvents().some((e) => e.type === 'hit' && e.shot === 'block');
  };
  check(wall(.4) && !wall(.8), '殺球離停著的拍子 0.4 m 擋得到、0.8 m 擋不到（揮拍才跨那一步）');
}

console.log('[壓太陡] 高手球拍頭往下 25～35°、過不了網：輔助收回來，剛好過網');
{
  /* 揮動仰角 el、力道 power、輔助 assist，在離網 z、高 y 的地方高手擊球；old = 關掉這條規則 */
  const smash = (el, { power = .65, assist = .3, z = 4.9, y = 2.4, headY = .75, keyboard = false, old = false } = {}) => {
    const keep = HIT.steepEl; if (old) HIT.steepEl = -90;
    const board = keyboard ? {} : { headVel: [0, 1, 0], face: [0, 0, -1], headY };
    const o = physicsHit([0, y, z], 1, { dir: dirOf(el, 0), ...board, power, effectivePeak: 1300, assist }, 1, [0, -3, 8]);
    HIT.steepEl = keep;
    return { el: o.final.el, speed: o.final.speed, shot: o.shot, over: o.pr.netY !== null && o.pr.netY > COURT.netH, net: o.pr.netY, inside: Math.abs(o.pr.land[2]) < COURT.halfLen };
  };
  const angles = [-15, -20, -25, -30, -35], now = angles.map((a) => smash(a)), before = angles.map((a) => smash(a, { old: true }));
  check(now.every((r) => r.over && r.inside && r.shot === 'smash' && r.net < COURT.netH + .35) && before.filter((r) => !r.over).length >= 3,
    `往下 ${angles.map((a) => -a).join(' / ')}°：以前掛網 ${before.filter((r) => !r.over).length} 顆，現在全部過網、還是殺球，只比網高 ${now.map((r) => ((r.net - COURT.netH) * 100).toFixed(0)).join(' / ')} cm`);
  const same = (a, o) => { const p = smash(a, o), q = smash(a, { ...o, old: true }); return p.el === q.el && p.speed === q.speed; };
  check([-5, -8, -11].every((a) => same(a)) && same(-20, { z: 1.2 }), '沒壓太陡的、網前往下撲本來就過得了網的：完全不變');
  check([-20, -30].every((a) => same(a, { assist: 0 }) && !smash(a, { assist: 0 }).over), '輔助關掉：照實際的角度掛網');
  check(same(-30, { headY: -.2 }) && same(-30, { keyboard: true }), '低手、鍵盤：不受影響');
}

console.log('[挑球] 由下往上：認真挑到後場，輕輕挑是網前球，不會飛到天上');
{
  /* 拍面仰角 face、揮動仰角 motion（度）、力道 power，在離網 z、高 y 的地方打 */
  const lift = ({ face = 66, motion = 30, power = .24, z = 4, y = 1.2, assist = .3, headY = -.4, old = false }) => {
    const keep = HIT.lobUp; if (old) HIT.lobUp = [9, 10];
    const g = new Game({ rng: mulberry32(3) }); g.ai = [false, true]; Object.assign(g, { phase: 'rally', lastHitter: 1, hitCount: 3 });
    const pose = holdPose([.3, headY, -.85], [0, Math.sin(face * DEG), -Math.cos(face * DEG)], 900), c = racketCenter(0, { x: 0, z: 0 }, pose.dir), pl = g.players[0];
    pl.x = pl.tx = -c[0]; pl.z = pl.tz = z - c[2]; g.shuttle.p = [0, y, z]; g.shuttle.v = [0, -4, 3]; const d = (face - motion) * DEG;
    const ok = g.tryHit(0, { pose, dir: dirOf(motion, 0), power, effectivePeak: 350 + power * 1550, assist, side: 0, headY, headVel: [0, Math.cos(d), Math.sin(d)], face: [0, Math.sin(face * DEG), -Math.cos(face * DEG)] }, null, { t: 0, p: [0, c[1], z], v: [0, -4, 3], players: g.players.map((p) => ({ x: p.x, z: p.z })) });
    HIT.lobUp = keep; if (!ok) return { hit: false };
    const e = g.drainEvents().find((e) => e.type === 'hit'), pr = predict(e.pos, [0, Math.sin(e.launch.final.el * DEG) * e.launch.final.speed, -Math.cos(e.launch.final.el * DEG) * e.launch.final.speed]);
    return { hit: true, el: e.launch.final.el, kmh: e.speed * 3.6, deep: pr.netHit || pr.netY === null || pr.land[2] > 0 ? 0 : -pr.land[2] };
  };
  const where = [['後場', 5.6], ['中場', 4], ['網前', 2]];
  // 這位玩家比賽裡低手往上的中位數：725 dps（力道 0.24）、拍面仰角 66°、往上揮 30°
  const now = where.map(([, z]) => lift({ z })), before = where.map(([, z]) => lift({ z, old: true }));
  check(now.every((r) => r.hit && r.deep > 4.3 && r.deep < 6.7) && now[1].el < 50 && before[0].deep < 2 && before[1].deep < 2 && before.every((r, k) => r.deep < now[k].deep - 1),
    `真人低手的中位數：${where.map(([n], k) => `${n} ${before[k].deep.toFixed(1)} → ${now[k].deep.toFixed(1)} m`).join('，')}（0 = 沒過網），仰角 ${before[1].el.toFixed(0)}° → ${now[1].el.toFixed(0)}°`);
  const soft = lift({ z: 2, power: .05 }), firm = lift({ z: 2, power: .4 }), hard = where.map(([, z]) => lift({ z, power: 1 }));
  check(soft.deep > .3 && soft.deep < firm.deep - .8, `網前輕輕挑落在 ${soft.deep.toFixed(1)} m、認真挑 ${firm.deep.toFixed(1)} m：揮得越快越深`);
  check(hard.every((r) => r.deep > 4.3 && r.deep < 6.7), `全力挑也不會出底線：${hard.map((r) => r.deep.toFixed(1)).join(' / ')} m`);
  const pure = lift({ assist: 0 }), flat = [lift({ face: 12, motion: 5, power: .5 }), lift({ face: 12, motion: 5, power: .5, old: true })];
  check(pure.el > 60 && Math.abs(flat[0].kmh - flat[1].kmh) < 1e-9, '輔助關掉：照拍面的物理角度飛；低手平推不算挑球，跟以前一樣');
  const over = [lift({ headY: .8, face: 40, motion: 30, power: .6, y: 2.2 }), lift({ headY: .8, face: 40, motion: 30, power: .6, y: 2.2, old: true })];
  check(over[0].hit && over[0].el === over[1].el && over[0].kmh === over[1].kmh, '高手往上打的高遠球完全不變');
}

console.log(failures ? `\n有 ${failures} 項失敗` : '\n全部通過');
process.exit(failures ? 1 : 0);
