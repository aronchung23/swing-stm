/* 用 node 跑的遊戲邏輯測試： node pc/web/js/sim.test.mjs */
import { Game, COURT, PLAYER, predict, FEEDS, feedTotal, outBy, pointText } from './sim.js';
import { playGames } from './sim.games.mjs';

let failures = 0;
function check(cond, msg) {
  console.log(`  ${cond ? 'ok:  ' : 'FAIL:'} ${msg}`);
  if (!cond) failures++;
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

console.log('[物理] 羽球阻力');
{
  const r = predict([0, 2.5, 5], [0, 12, -30]);
  check(r.t > 1.0 && r.t < 4.0, `高遠球滯空 ${r.t.toFixed(2)} 秒`);
  check(r.netY !== null && r.netY > COURT.netH, `過網高度 ${r.netY?.toFixed(2)} m`);
  const drop = predict([0, 30, 0], [0, 0, 0], 10);
  const vEnd = drop.path[drop.path.length - 1].vy;
  check(Math.abs(vEnd + 6.75) < 0.3, `終端速度 ${(-vEnd).toFixed(2)} m/s（真實羽球約 6.8）`);
}

console.log('[規則] 發球與各種球路都落在界內');
for (const [name, sw, expect] of [
  ['高遠球', { power: 0.8, up: 1, side: 0 }, 'clear'],
  ['殺球', { power: 0.9, up: -1, side: 0.3 }, 'smash'],
  ['吊球', { power: 0.2, up: -1, side: -0.3 }, 'drop'],
  ['平抽球', { power: 0.6, up: 0, side: 0 }, 'drive'],
]) {
  const g = new Game({ rng: mulberry32(7) });
  g.swing(0, { power: 0.8, up: 1, side: 0 });           // 玩家 0 發高遠球
  check(g.phase === 'rally', '發球後進入對打');
  let hit = null;
  for (let i = 0; i < 2000 && g.phase === 'rally' && !hit; i++) {
    g.step(1 / 120);
    const sh = g.shuttle, p1 = g.players[1];
    // 球在頭頂附近時讓玩家 1 回擊
    if (g.canHit(1) !== null && sh.v[1] < 0 && sh.p[1] < 2.4 && sh.p[1] > 2.0) {
      g.drainEvents();
      g.swing(1, sw);
      hit = g.drainEvents().find((e) => e.type === 'hit');
      void p1;
    }
  }
  check(hit && hit.shot === expect, `${name}: 判定為 ${hit?.shot}，初速 ${(hit?.speed * 3.6).toFixed(0)} km/h`);
  const pr = predict(g.shuttle.p, g.shuttle.v);
  const inb = Math.abs(pr.land[0]) <= COURT.halfWid && pr.land[2] > 0 && pr.land[2] <= COURT.halfLen;
  check(inb && pr.netY > COURT.netH,
    `${name}: 落點 (${pr.land[0].toFixed(2)}, ${pr.land[2].toFixed(2)})，過網高度 ${pr.netY?.toFixed(2)}`);
}

console.log('[規則] 不能連打兩次、球在對面時不能打');
{
  const g = new Game({ rng: mulberry32(3) });
  g.swing(0, { power: 0.8, up: 1, side: 0 });
  g.step(1 / 60);
  check(g.canHit(0) === null, '發球者不能馬上再打');
  check(g.canHit(1) === null, '球還沒過來，對手打不到');
}

console.log('[規則] 沒人接：發球方得分並繼續發球');
{
  const g = new Game({ rng: mulberry32(5) });
  g.swing(0, { power: 0.8, up: 1, side: 0 });
  g.players[1].tx = 3; g.players[1].tz = -1;            // 對手故意跑開
  for (let i = 0; i < 1200 && g.phase === 'rally'; i++) {
    g.players[1].tx = 3; g.players[1].tz = -1;
    g.step(1 / 120);
  }
  check(g.score[0] === 1 && g.score[1] === 0 && g.server === 0, `比分 ${g.score.join(':')}`);
}

console.log('[規則] 太早揮拍有緩衝，太晚就揮空');
{
  const g = new Game({ rng: mulberry32(9) });
  g.swing(0, { power: 0.8, up: 1, side: 0 });
  let early = false;
  for (let i = 0; i < 3000 && g.phase === 'rally'; i++) {
    g.step(1 / 240);
    // 球已經在頭頂、但還比能打到的高度高一點點時就揮
    const d = Math.hypot(g.shuttle.p[0] - g.players[1].x, g.shuttle.p[2] - g.players[1].z);
    const y = g.shuttle.p[1];
    if (!early && g.shuttle.p[2] < 0 && d < PLAYER.reach * 0.8 && g.shuttle.v[1] < 0 &&
        y > PLAYER.maxContactY && y < PLAYER.maxContactY + 0.5) {
      early = true;
      g.swing(1, { power: 0.5, up: 1, side: 0 });
      check(g.lastHitter === 0 && g.players[1].pending !== null, `提早揮 (球高 ${y.toFixed(2)} m)：先記下來`);
    }
  }
  check(early && g.hitCount === 2, `緩衝時間內球進入範圍 -> 打到 (擊球數 ${g.hitCount})`);
}

console.log('[整場] 電腦對電腦打 200 場');
{
  const { totalRally, points, maxRally, nan, reasons, wins, shots } = await playGames(200, 8);   // 8 個執行緒分頭打
  check(!nan, '沒有出現 NaN');
  check(wins[0] + wins[1] === 200, `200 場都打完 (勝場 ${wins.join(' : ')})`);
  check(wins[0] > 60 && wins[1] > 60, '兩邊勝率沒有明顯偏向某一側');
  const avg = totalRally / points;
  check(avg > 3 && avg < 12, `平均每分 ${avg.toFixed(1)} 拍，最長 ${maxRally} 拍`);
  console.log('  得分原因:', reasons);
  console.log('  球路統計:', shots);
}

console.log('[發球機練習] 一直送同一種球、電腦不回球、送完一組就結束');
for (const kind of Object.keys(FEEDS)) {
  for (const hitBack of [false, true]) {
    const g = new Game({ rng: mulberry32(11) });
    g.ai = [false, true]; g.feed = kind; g.reset(); g.drainEvents();   // 建構時那次 reset 的發球事件不算
    const total = feedTotal(kind);                                      // 混合球一組 50 顆，其他 10 顆
    let servers = new Set(), heights = [], arrive = [], landed = 0, inside = 0, net = Infinity, maxRally = 0;
    const tally = { in: 0, net: 0, out: 0, missed: 0 };
    for (let t = 0; t < 60 * 12 * total && g.phase !== 'gameover'; t++) {
      const it = g.players[0].intercept;
      if (hitBack && it && g.lastHitter === 1 && Math.abs(g.time - it.time) < 0.5 / 60)
        g.swing(0, { power: 0.7, up: (g.feedKind ?? kind) === 'high' ? 1 : 0.6, side: 0 });
      g.step(1 / 60);
      for (const e of g.drainEvents()) {
        if (e.type === 'serve') servers.add(e.server);
        if (e.type === 'hit' && e.feed) {
          const pr = predict(e.pos, g.shuttle.v);
          net = Math.min(net, pr.netY ?? -1);
          landed++; if (Math.abs(pr.land[0]) <= COURT.halfWid && pr.land[2] > 0 && pr.land[2] <= COURT.halfLen) inside++;
          heights.push({ kind: g.feedKind, y: g.players[0].intercept?.pos[1] });
          arrive.push({ t: g.players[0].intercept?.time - e.t, smash: e.shot === 'smash' });
        }
        if (e.type === 'point') {
          maxRally = Math.max(maxRally, g.hitCount);
          tally[e.hitter === 0 ? (e.reason === '得分' ? 'in' : e.reason === '出界' ? 'out' : 'net') : 'missed']++;
        }
      }
    }
    const tag = `${FEEDS[kind].name}${hitBack ? '（有回擊）' : '（不揮拍）'}`;
    check(g.phase === 'gameover' && g.feedCount === total, `${tag}：送滿 ${g.feedCount} 顆就結束`);
    check(servers.size === 1 && servers.has(1), `${tag}：每顆都是發球機發`);
    check(maxRally <= 2, `${tag}：發球機不回球（每分最多 ${maxRally} 拍）`);
    const n = tally.in + tally.net + tally.out + tally.missed;
    check(n === total, `${tag}：每顆都有結果 ${JSON.stringify(tally)}`);
    if (!hitBack) {
      check(inside === landed && net > COURT.netH, `${tag}：都過網（最低 ${net.toFixed(2)} m）落在界內`);
      check(tally.missed === total, `${tag}：沒揮拍就全部算沒打到`);
      // 擊球高度照「這一顆」的球種（混合球每顆不同）
      for (const k of ['high', 'mid', 'low', 'body', 'right', 'short', 'left']) {
        const ys = heights.filter((h) => h.kind === k).map((h) => h.y);
        if (!ys.length) continue;
        const lo = Math.min(...ys), hi = Math.max(...ys);
        // 弱點球不限制擊球高度，跟比賽一樣在 2.45 m 以下、跑得到的第一點接
        const want = { high: [2.2, 2.45], mid: [1.2, 1.7], low: [0.5, 1.0], body: [2.2, 2.45], right: [1.9, 2.45], short: [1.5, 2.1], left: [1.2, 2.1] }[k];
        check(lo >= want[0] && hi <= want[1], `${tag}：${FEEDS[k].name} ${ys.length} 顆，角色擊球高度 ${lo.toFixed(2)}～${hi.toFixed(2)} m`);
      }
      // 真人從看到發球到揮拍峰值最快約 0.44 s、中位數 0.60 s（12/22 實測），球太快到就一定慢。殺球例外：用擋的，出手前就預告
      const soon = Math.min(...arrive.filter((a) => !a.smash).map((a) => a.t));
      if (soon < Infinity) check(soon >= 0.6, `${tag}：發球後 ${soon.toFixed(2)} s 以後才到擊球點`);
    } else if (kind !== 'smash') {
      check(tally.missed < total, `${tag}：回擊得到（進場 ${tally.in} 顆）`);
    }
  }
}

// 混合球：每 3 顆是高、平、低各一（洗牌），一組 50 顆；這一顆的球種決定擊球高度上限
{
  console.log('[混合球發球機]');
  const g = new Game({ rng: mulberry32(5) });
  g.ai = [false, true]; g.feed = 'mix'; g.reset();
  const kinds = [g.feedKind, ...Array.from({ length: 8 }, () => (g.nextFeed(), g.feedKind))];   // 換發球時就抽好第一顆
  const counts = ['high', 'mid', 'low'].map((k) => kinds.filter((x) => x === k).length);
  check(counts.every((c) => c === 3), `9 顆裡高 / 平 / 低各 3 顆（${kinds.join(',')}）`);
  for (let k = 0; k < 3; k++) {
    const set = new Set(kinds.slice(k * 3, k * 3 + 3));
    check(set.size === 3, `第 ${k * 3 + 1}～${k * 3 + 3} 顆三種都有`);
  }
  check(FEEDS.mix.total === 50, '混合球一組 50 顆');
  g.feedKind = 'low';
  check(g.feeder === 1, '混合球時電腦是發球機');
}

{
  console.log('[校正沒做完時不發球]');
  for (const feed of ['mix', null]) {
    const g = new Game({ rng: mulberry32(9) });
    g.ai = [false, true]; g.feed = feed; g.reset(); g.server = 1; g.startServe(); g.drainEvents();
    g.waiting = [true, false];
    let served = false;
    for (let f = 0; f < 60 * 5; f++) { g.step(1 / 60); if (g.phase === 'rally') served = true; }
    check(!served && g.phase === 'serve', `${feed ? '發球機' : '電腦對手'}：真人還在校正，5 秒都不發球`);
    g.waiting = [false, false];
    let t = 0;
    while (g.phase === 'serve' && t < 5) { g.step(1 / 60); t += 1 / 60; }
    check(g.phase === 'rally' && t >= PLAYER.settleSec - 0.05 && t < PLAYER.settleSec + 0.9, `校正完 ${t.toFixed(2)} 秒後才發（至少等 ${PLAYER.settleSec} 秒）`);
  }
}

// 12/22 15:55 板子的 Wi-Fi 停了，發球機照發 10 顆殺球，全部算玩家沒打到
{
  console.log('[斷線] 沒有資料的那一球不算，接回來再發一次同樣的球');
  const begin = (feed) => { const g = new Game({ rng: mulberry32(5) }); g.ai = [false, true]; g.feed = feed; g.reset(); g.server = 1; g.startServe(); g.drainEvents(); return g; };
  const until = (g, phase) => { let t = 0; do { g.step(1 / 60); t += 1 / 60; } while (g.phase !== phase && t < 20); g.drainEvents(); return t; };
  const g = begin('mix');
  check(until(g, 'rally') >= PLAYER.settleSec - 0.05, '練習的第一顆：按下開始之後至少等 2.5 秒才發');
  until(g, 'point'); until(g, 'rally');
  const n = g.feedCount, kind = g.feedKind, ball = g.ballStart.ball;
  check(n === 2 && g.annul(0, 1.2) && g.phase === 'serve' && g.feedCount === 1 && g.feedKind === kind && g.nextBall === ball, `第 2 顆飛到一半斷線：退回第 1 顆打完的狀態，還是同一種球（${kind}）`);
  check(until(g, 'rally') >= PLAYER.settleSec - 0.05 && g.feedCount === 2 && g.feedKind === kind, '接回來再發，還是第 2 顆');
  const m = begin(null); m.score = [3, 4]; m.startServe(); until(m, 'rally'); until(m, 'point');
  for (let k = 0; k < 30; k++) m.step(1 / 60);          // 球落地後半秒
  check(m.score[1] === 5 && !m.annul(0, 0.2), '落地之後才斷線：那一分照算');
  check(m.annul(0, 1.2) && m.score.join() === '3,4' && m.server === 1 && m.phase === 'serve', '斷線之後才落地：分數退回 3 : 4，發球權不變');
  m.score = [3, 4]; m.server = 0; m.startServe(); m.swing(0, { power: 0.8, up: 1, side: 0 }); m.players[1].miss = 'leave'; until(m, 'point');
  if (m.score[0] === 4) check(!m.annul(0, 5), '自己得的分不會被取消');
  check(m.phase !== 'serve' || !m.annul(0, 5), '還沒發球：沒有球可以取消');
  const last = begin('smash'); last.feedCount = feedTotal('smash') - 1; last.startServe(); until(last, 'rally'); until(last, 'point');
  check(last.winner !== null && last.annul(0, 3) && last.winner === null, '最後一顆才斷線：練習不會就這樣結束');
}

// 12/22 兩場比賽電腦漏接 11 球，4 球是真的跑不到，7 球是擲骰子站著不揮，看起來像當機
{
  console.log('[電腦漏接] 不會站在球旁邊看球落地');
  const D = Math.PI / 180, play = (seed, el, az, v, skill = 0.6) => {
    const g = new Game({ rng: mulberry32(seed) }); g.ai = [false, true]; g.aiSkill = skill; g.drainEvents();
    Object.assign(g, { phase: 'rally', lastHitter: 0, hitCount: 3 });
    g.shuttle = { p: [0, 2.2, 3.4], v: [Math.cos(el * D) * Math.sin(az * D) * v, Math.sin(el * D) * v, -Math.cos(el * D) * Math.cos(az * D) * v] };
    g.rememberPositions(); g.planIntercept(1, predict(g.shuttle.p, g.shuttle.v));
    const ai = g.players[1], miss = ai.miss; let hit = null;
    for (let k = 0; k < 600; k++) { g.step(1 / 60); for (const e of g.drainEvents()) { if (e.type === 'hit') hit ??= e; if (e.type === 'point') return { miss, hit, point: e, lunged: ai.lunged }; } }
    return { miss, hit };
  };
  const runs = (el, az, v, n = 400) => Array.from({ length: n }, (_, k) => play(k + 1, el, az, v)), rate = (L) => L.filter((r) => r.miss).length / L.length;
  const easy = runs(43.7, 4, 18.9), quick = [...runs(5, 6, 32), ...runs(2, 8, 30)], corner = runs(-8, 16, 48), all = [...easy, ...quick, ...corner];
  check(all.every((r) => r.hit || r.point?.ai?.why === 'late'), `${all.length} 球裡沒碰到的都是真的跑不到，沒有「到位卻不揮」`);
  check(rate(easy) > 0.03 && rate(easy) < 0.09 && rate(corner) > 1.7 * rate(easy), `越趕越容易失誤：從容的高遠球 ${(100 * rate(easy)).toFixed(0)}%、來不及的角落殺球 ${(100 * rate(corner)).toFixed(0)}%`);
  const bad = all.filter((r) => r.miss && r.hit), lost = bad.filter((r) => r.point.scorer === 0 && (r.miss === 'net' ? r.point.reason !== '得分' : r.point.reason === '出界'));
  check(bad.length > 40 && lost.length >= 0.95 * bad.length, `失誤的 ${bad.length} 球都有揮，${lost.length} 球真的打掛網或打出界`);
  const tight = runs(-6, 8, 34, 60), late = [...corner, ...tight].filter((r) => !r.hit), sec = late.map((r) => r.point.ai.late);
  check(late.length > 400 && sec.every((x) => x > 0 && x < 0.6), `跑不到的 ${late.length} 球說得出慢多少：${Math.min(...sec).toFixed(2)}～${Math.max(...sec).toFixed(2)} 秒`);
  check(tight.every((r) => !r.hit && r.lunged), '只慢一點點的球：看得到電腦伸手去撈');
  // 飛太遠的球：以前電腦跑到底線後面 1 m 多，用時速 432 km 打回來
  const depth = (v) => -predict([0, 2.2, 3.4], [0, Math.sin(30 * D) * v, -Math.cos(30 * D) * v]).land[2] - COURT.halfLen;
  let lo = 10, hi = 60; for (let k = 0; k < 40; k++) { const v = (lo + hi) / 2; if (depth(v) < 1) lo = v; else hi = v; } const far = lo;
  lo = 10; hi = 60; for (let k = 0; k < 40; k++) { const v = (lo + hi) / 2; if (depth(v) < 0.2) lo = v; else hi = v; } const near = lo;
  const A = runs(30, 0, far, 60), B = runs(30, 0, near, 60);
  check(A.every((r) => !r.hit && r.point.scorer === 1 && r.point.reason === '出界' && r.point.ai.why === 'leave'), '落在底線外 1 m：看得出來出界，不接');
  check(B.filter((r) => r.hit).length > 50, `只差 20 cm 的球不敢放，照樣打（${B.filter((r) => r.hit).length} / 60）`);
  // 不接的球也要跑過去、站在旁邊讓開：以前走回中間站著，12/22 晚上 122 分有 25 分這樣結束，看起來像「電腦不打球」
  const watch = (el, az, v) => {
    const g = new Game({ rng: mulberry32(9) }); g.ai = [false, true]; g.aiSkill = 0.8; g.drainEvents();
    Object.assign(g, { phase: 'rally', lastHitter: 0, hitCount: 3 });
    g.shuttle = { p: [0, 2.2, 3.4], v: [Math.cos(el * D) * Math.sin(az * D) * v, Math.sin(el * D) * v, -Math.cos(el * D) * Math.cos(az * D) * v] };
    g.rememberPositions(); g.planIntercept(1, predict(g.shuttle.p, g.shuttle.v));
    const ai = g.players[1], said = []; let land = null;
    for (let k = 0; k < 600 && !land; k++) { g.step(1 / 60); for (const e of g.drainEvents()) { if (e.type === 'leave') said.push({ t: g.time, player: e.player }); if (e.type === 'point') land = { t: g.time, e }; } }
    const [x, , z] = land.e.pos;
    return { said, lead: land.t - said[0]?.t, off: Math.hypot(ai.x - x, ai.z - z), beside: Math.abs(ai.x - x), out: outBy(land.e.pos, 0).m, inside: Math.abs(ai.x) <= COURT.halfWid && Math.abs(ai.z) <= COURT.halfLen, moved: Math.hypot(ai.x, ai.z + PLAYER.baseZ), e: land.e };
  };
  for (const [name, el, az, v, where] of [['太長', 30, 0, far, '太長'], ['太右', 35, 38, 21, '太右'], ['太左', 35, -38, 21, '太左']]) {
    const r = watch(el, az, v), text = pointText(r.e, (i) => ['你', '電腦'][i]);
    check(r.e.ai?.why === 'leave' && r.inside && r.moved > 1 && r.beside > 0.6 && r.off - r.out < 1.2, `${name}的球：電腦跑到落點旁邊 ${r.off.toFixed(1)} m 的場內讓開（離中間 ${r.moved.toFixed(1)} m）`);
    check(r.said.length === 1 && r.said[0].player === 1 && r.lead > 0.2 && r.lead < 0.8, `  落地前 ${r.lead?.toFixed(2)} 秒說一次「讓球」`);
    check(new RegExp(`^電腦得分：你打出界 \\d\\.\\d m，${where}$`).test(text), `  橫幅：${text}`);
  }
  const say = (e) => pointText({ pos: [0, 0, 0], ...e }, (i) => ['玩家 1 ', '玩家 2 '][i]);
  check(say({ scorer: 0, hitter: 1, reason: '出界', pos: [2.6, 0, 3] }) === '玩家 1 得分：玩家 2 打出界 0.1 m，太左', '左右以打的人來看：對面的人打到我的右邊，是他的左邊');
  check(say({ scorer: 1, hitter: 0, reason: '掛網' }) === '玩家 2 得分：玩家 1 掛網' && say({ scorer: 0, hitter: 0, reason: '得分', ai: { why: 'late', late: 0.24 } }) === '玩家 1 得分：玩家 2 慢了 0.2 秒'
    && say({ scorer: 0, hitter: 0, reason: '得分' }) === '玩家 1 得分', '掛網、跑不到、直接得分的說法');
  const fastest = Math.max(...[...all, ...B].filter((r) => r.hit).map((r) => r.hit.speed * 3.6));
  check(fastest < 270, `電腦的球速最快 ${fastest.toFixed(0)} km/h（以前從底線撈球要 350～430 km/h）`);
}

// 發球站位：雙方都站自己的右（左）半場，正好在對角。12/22 以前接發球的人站在同一邊，發球飛對角，每一球都要多跑 2.4 m
{
  console.log('[發球站位]');
  const rows = [];
  for (const server of [0, 1]) for (const score of [0, 1]) {
    const g = new Game({ rng: mulberry32(3) }); g.server = server; g.score[server] = score; g.startServe();
    for (const pl of g.players) { pl.x = pl.tx; pl.z = pl.tz; }
    const [a, b] = g.players.map((pl) => pl.x), recv = g.players[1 - server];
    g.swing(server, { power: 0.3, up: 1, side: 0 });
    const land = predict(g.shuttle.p, g.shuttle.v).land;
    rows.push({ right: a > 0, even: score === 0, across: a === -b, off: Math.abs(land[0] - recv.x) });
  }
  check(rows.every((r) => r.right === r.even), '發球方得分是偶數站自己的右邊、奇數站左邊');
  check(rows.every((r) => r.across && r.off < 0.3), `接球的人站在發球的對角，球直接發到面前（左右最多差 ${Math.max(...rows.map((r) => r.off)).toFixed(2)} m）`);
}

// 對手的殺球、放短：起跑時就決定好，出手前先預告；預告的左右要跟球真的來的方向一樣
{
  console.log('[預告] 電腦要殺球、放短時先說');
  const pose = { dir: [0.35, 0.85, -0.39], normal: [0, 0.42, -0.91], gyro: 0 };
  const seen = { smash: [], drop: [] }, wrong = [];
  for (let seed = 1; seed <= 400; seed++) {
    const g = new Game({ rng: mulberry32(seed) }); g.ai = [false, true]; g.aiSkill = 0.6; g.humanAssist = 0.3;
    Object.assign(g, { phase: 'rally', lastHitter: 0, hitCount: 3 });
    Object.assign(g.players[0], { x: 0, z: PLAYER.baseZ, tx: 0, tz: PLAYER.baseZ }); g.racketPoses = [pose, null];
    // 玩家打一顆高遠球過去，看電腦怎麼回
    g.shuttle = { p: [0, 2.2, 3.4], v: [(seed % 7 - 3) * 0.8, 13, -13] }; g.rememberPositions(); g.planIntercept(1, predict(g.shuttle.p, g.shuttle.v));
    let warn = null;
    for (let k = 0; k < 300; k++) {
      const cue = g.strokeCue(0);
      if (cue && !cue.now && (cue.stroke === 'smash' || cue.stroke === 'drop')) warn ??= { ...cue, t: g.time };
      g.step(1 / 60);
      const hit = g.drainEvents().find((e) => e.type === 'hit' && e.player === 1);
      if (!hit) continue;
      const pr = predict(g.shuttle.p, g.shuttle.v), x = (pr.path.find((p) => p.z >= PLAYER.baseZ) ?? pr.path.at(-1)).x;
      if (seen[hit.shot]) seen[hit.shot].push({ warn, lead: warn && g.time - warn.t, x, now: g.strokeCue(0) });
      else if (warn) wrong.push(hit.shot);
      break;
    }
  }
  const { smash, drop } = seen, same = (L) => L.filter((r) => Math.abs(r.x) > 0.5);
  check(smash.length > 30 && smash.every((r) => r.warn?.stroke === 'smash' && r.lead > 0.4), `${smash.length} 顆殺球都先預告，最少提早 ${Math.min(...smash.map((r) => r.lead)).toFixed(2)} 秒`);
  check(drop.length > 30 && drop.every((r) => r.warn?.stroke === 'drop' && r.lead > 0.4), `${drop.length} 顆放短都先預告`);
  check(wrong.length <= 0.1 * (smash.length + drop.length), `預告了卻打別種球 ${wrong.length} 次（不到一成）`);
  check(same(smash).every((r) => r.warn.side === (r.x < 0 ? 'left' : 'right')), `殺球的左右沒說錯（${same(smash).length} 顆偏離中央 0.5 m 以上）`);
  check(smash.every((r) => r.now?.stroke === 'smash' && r.now.now && r.now.side === r.warn.side), '殺過來之後提示換成「擋」，左右不變');
  const g = new Game({ rng: mulberry32(1) }); g.ai = [true, true]; g.reset();
  let plans = 0, cues = 0;
  for (let k = 0; k < 60 * 60; k++) { g.step(1 / 60); plans += g.players.some((p) => p.shotPlan); cues += !!g.foeCue(0) || !!g.foeCue(1); }
  check(!plans && !cues, '電腦對電腦不預告，照舊在擊球那一刻決定');
}

// 連續對打時電腦常常不在位置上。12/22 14:10 那場，4 顆殺球有 1 顆、5 顆放短有 3 顆沒預告：預告看預定的高度，出手時看實際的高度
{
  console.log('[預告] 連續對打：殺球、放短一顆都不漏');
  // 真人的回球：仰角、方位（度）、球速（m/s），取自 12/22 的比賽
  const shots = [[43.7, 14.4, 18.9], [32.3, -9.4, 16.4], [24.7, 4.1, 42.8], [31.3, 6.8, 46.1], [11.7, 12.1, 38.6], [9.3, 1.2, 34.6], [33, 4.1, 49.6], [8.2, 1.9, 50.3], [35, -12, 30]];
  const ready = { dir: [0.35, 0.85, -0.39], normal: [0, 0.42, -0.91], gyro: 0 }, D = Math.PI / 180;
  const R = { smash: [], drop: [] }, wrong = [], lead = []; let all = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const rng = mulberry32(seed * 7 + 1), g = new Game({ rng: mulberry32(seed) }); g.ai = [false, true]; g.aiSkill = 0.6; g.humanAssist = 0.3; g.reset(); g.drainEvents();
    let cue = null, t0 = 0;
    for (let f = 0; f < 60 * 90 && g.phase !== 'gameover'; f++) {
      g.racketPoses = [ready, null];
      if (g.phase === 'serve' && g.server === 0 && g.phaseT > 1) g.swing(0, { power: 0.3 + rng() * 0.5, up: 1, side: 0 });
      const c = g.lastHitter === 0 && g.strokeCue(0); if (c && !c.now && (c.stroke === 'smash' || c.stroke === 'drop') && !cue) { cue = c; t0 = g.time; }
      g.step(1 / 60);
      const pl = g.players[0], sh = g.shuttle;
      if (g.phase === 'rally' && g.lastHitter === 1 && !g.netTouched && g.landedAt === null && pl.intercept && g.time >= pl.intercept.time && sh.p[2] > 0.2) {   // 真人回球
        const [el, az, v] = shots[Math.floor(rng() * shots.length)];
        sh.v = [Math.cos(el * D) * Math.sin(az * D) * v, Math.sin(el * D) * v, -Math.cos(el * D) * Math.cos(az * D) * v];
        Object.assign(g, { lastHitter: 0, netTouched: false, hold: null, hist: [] }); Object.assign(pl, { intercept: null, tx: 0, tz: PLAYER.baseZ }); g.hitCount++; g.rememberPositions(); g.planIntercept(1, predict(sh.p, sh.v)); cue = null;
      }
      for (const e of g.drainEvents()) {
        if (e.type === 'hit' && e.player === 1 && e.shot !== 'serve') {
          all++; if (R[e.shot]) R[e.shot].push(cue?.stroke === e.shot); else if (cue) wrong.push(e.shot);
          if (cue) lead.push(g.time - t0);
        }
        if (e.type === 'point' || e.type === 'hit') cue = null;
      }
    }
  }
  const said = (L) => L.filter(Boolean).length; lead.sort((a, b) => a - b);
  check(R.smash.length > 60 && said(R.smash) === R.smash.length && R.drop.length > 60 && said(R.drop) === R.drop.length, `電腦回球 ${all} 顆：殺球 ${said(R.smash)}/${R.smash.length}、放短 ${said(R.drop)}/${R.drop.length} 有預告`);
  check(lead[Math.floor(lead.length * 0.1)] > 0.4, `九成的預告提早 ${lead[Math.floor(lead.length * 0.1)].toFixed(2)} 秒以上（中位數 ${lead[lead.length >> 1].toFixed(2)} 秒）`);
  check(wrong.length <= 0.1 * lead.length, `預告了卻打別種球 ${wrong.length} 次（不到一成）`);
}

// 發球機的殺球：出手前 1 秒預告，落點跟預告同一邊
{
  console.log('[接殺球發球機]');
  const g = new Game({ rng: mulberry32(8) }); g.ai = [false, true]; g.feed = 'smash'; g.reset(); g.drainEvents();
  const R = []; let warn = null;
  for (let k = 0; k < 60 * 60 && g.phase !== 'gameover'; k++) {
    const cue = g.strokeCue(0); if (cue && !cue.now) warn ??= { ...cue, t: g.time };
    g.step(1 / 60);
    for (const e of g.drainEvents()) if (e.type === 'hit' && e.feed) {
      const pr = predict(e.pos, g.shuttle.v); R.push({ shot: e.shot, kmh: e.speed * 3.6, y: e.pos[1], lead: warn && e.t - warn.t, side: warn?.side, x: (pr.path.find((p) => p.z >= g.players[0].z) ?? pr.path.at(-1)).x - g.players[0].x }); warn = null;
    }
  }
  check(R.length === 10 && R.every((r) => r.shot === 'smash' && r.kmh > 130 && r.kmh < 170 && r.y > 2.3), `10 顆都是從 ${Math.min(...R.map((r) => r.y)).toFixed(1)} m 高殺下來，${Math.min(...R.map((r) => r.kmh)).toFixed(0)}～${Math.max(...R.map((r) => r.kmh)).toFixed(0)} km/h`);
  check(R.every((r) => r.lead > 0.9 && r.lead < 1.1), '每顆出手前 1 秒預告');
  check(R.filter((r) => Math.abs(r.x) > 0.15).every((r) => r.side === (r.x < 0 ? 'left' : 'right')), `左右沒說錯（左 ${R.filter((r) => r.side === 'left').length} 顆、右 ${R.filter((r) => r.side === 'right').length} 顆）`);
}

console.log('== 電腦對真人殺球：留得住反應時間 ==');
{
  for (const skill of [0.4, 0.8, 1]) {
    let n = 0, fastest = 9, near = 0; const g = new Game({ rng: mulberry32(21) }); g.aiSkill = skill;
    for (let k = 0; k < 400; k++) {
      const z = -(0.7 + 5.5 * (k % 40) / 39);
      g.ai = [false, true]; g.reset(); g.drainEvents(); Object.assign(g, { phase: 'rally', lastHitter: 0, hitCount: 5 });
      if (g.planShot(2.4, z).kind === 'smash' && g.smashLimit(z) < 26) near++;
      if (g.smashLimit(z) < 26) continue;
      g.players[1].x = -0.44; g.players[1].z = z + 0.36; g.shuttle = { p: [0, 2.4, z], v: [0, -1, -3] };
      g.swing(1, { power: 0.41 + 0.59 * (k % 7) / 6, up: -1, side: 0 });
      const hit = g.drainEvents().find((e) => e.type === 'hit');
      if (hit?.shot !== 'smash') continue;
      const at = predict(hit.pos, g.shuttle.v).path.find((p) => p.z >= 3); n++;
      if (at) fastest = Math.min(fastest, at.t);
    }
    const least = 0.71 - 0.35 * skill;
    check(n > 50 && fastest > least - 0.03 && near === 0, `強度 ${skill}：${n} 顆殺球最快 ${fastest.toFixed(2)} 秒到（至少 ${least.toFixed(2)}），太靠近網不殺`);
  }
}

// 雙人：對手也是真人，發球前一樣要等他準備好；球要發到他站的那一邊
{
  console.log('[雙人發球]');
  const D = 1 / 60, hold = (g, i, sec) => { for (let t = 0; t < sec - 1e-9; t += D) { for (const k of [0, 1]) g.prepareServe(k, true, true); g.step(D); } return g.players[i].serveReady; };
  const swing = { effectivePeak: 900, accG: 3, age: 0.05, stroke: 0 };
  for (const i of [0, 1]) {
    const g = new Game({ rng: mulberry32(4) }), who = `玩家 ${i + 1} 發球`; g.ai = [false, false]; g.server = i; g.startServe();
    check(hold(g, i, 0.5), `${who}：兩人都校正好，握穩就可以發`);
    g.waiting[1 - i] = true;
    check(!hold(g, i, 5) && g.boardRejection(i, swing) === 'foeNotReady', `${who}：對方還在校正，不能發（以前可以一直發、一直得分）`);
    g.waiting[1 - i] = false;
    check(!hold(g, i, PLAYER.settleSec - 0.2) && hold(g, i, 0.7) && g.boardRejection(i, swing) === null, `${who}：對方校正完 ${PLAYER.settleSec} 秒後才可以發`);
    g.settle(1 - i);
    check(!hold(g, i, PLAYER.settleSec - 0.2) && hold(g, i, 0.7), `${who}：對方斷線接回來，也等 ${PLAYER.settleSec} 秒`);
    g.settle(i);
    check(hold(g, i, 0.5), `${who}：是自己斷線接回來，握穩就可以發`);
  }
  // 上一分打完還在另一個半場、走到一半、剛好在中線：都要發到對角
  const off = [];
  for (const i of [0, 1]) for (const score of [0, 1]) for (const from of [-1.2, 0, 0.3]) {
    const g = new Game({ rng: mulberry32(4) }); g.ai = [false, false]; g.server = i; g.score[i] = score; g.startServe();
    g.players[i].x = Math.sign(g.players[i].tx) * from;
    g.swing(i, { power: 0.3, up: 1, side: 0 });
    off.push(Math.abs(predict(g.shuttle.p, g.shuttle.v).land[0] - g.players[1 - i].tx));
  }
  check(off.every((d) => d < 0.4), `還沒走到自己的半場就發球：球還是到對方面前（左右最多差 ${Math.max(...off).toFixed(2)} m）`);
}

// 12/23 晚上雙人對打：輕輕發的短球飛到網後 1.6 m 還有 1.9 m 高，對方站在網前往下打，18 個有 13 個在第二拍就結束。
// 兩個真人對打（game.duel）時，再輕也發高遠球；對電腦照舊（輕發是短球）
{
  console.log('[雙人] 輕輕發也是高遠球');
  const rows = [];
  for (const duel of [false, true]) for (const server of [0, 1]) for (const score of [0, 1]) for (const power of [0, 0.05, 0.3, 0.55, 0.56, 0.8, 1]) for (const side of [-1, 0, 1]) {
    const g = new Game({ rng: mulberry32(3) }); g.duel = duel; g.server = server; g.score[server] = score; g.startServe();
    for (const pl of g.players) { pl.x = pl.tx; pl.z = pl.tz; }
    g.swing(server, { power, up: 1, side });
    const pr = predict(g.shuttle.p, g.shuttle.v), s = server === 0 ? 1 : -1;
    rows.push({ duel, power, depth: -pr.land[2] * s, x: Math.abs(pr.land[0]), over: pr.netY !== null && pr.netY > COURT.netH, t: pr.t });
  }
  const inside = (r) => r.over && r.depth > 0 && r.depth <= COURT.halfLen && r.x <= COURT.halfWid;
  const deep = rows.filter((r) => r.duel), soft = rows.filter((r) => !r.duel && r.power <= 0.55), hard = rows.filter((r) => !r.duel && r.power > 0.55);
  check(rows.every(inside), `發球都過網、落在界內（${rows.length} 種）`);
  check(deep.every((r) => r.depth >= 5.3 && r.depth <= 6.4), `雙人：不管多輕都落在網後 ${Math.min(...deep.map((r) => r.depth)).toFixed(1)}～${Math.max(...deep.map((r) => r.depth)).toFixed(1)} m`);
  check(deep.every((r) => r.t >= 1.5), `雙人：發球最快 ${Math.min(...deep.map((r) => r.t)).toFixed(2)} 秒落地，接球的人走得到`);
  check(soft.every((r) => r.depth < 3.8) && hard.every((r) => r.depth >= 5.3), `對電腦照舊：輕發落在 ${Math.max(...soft.map((r) => r.depth)).toFixed(1)} m 以內，用力發才是高遠球`);
}

// 12/23 晚上：7 球飛出底線 1.3～3.6 m，接球的人揮了、揮空，畫面沒有任何反應。揮空事件要帶 out，畫面才能說「出界球」
{
  console.log('[出界球] 揮空的球本來就會出界：事件帶 out');
  const whiff = (v) => {
    const g = new Game({ rng: mulberry32(5) });
    const land = predict([0, 2.2, 1], v).land;
    g.swing(0, { power: 0.8, up: 1, side: 0 });                    // 玩家 0 發球，進入對打
    Object.assign(g.shuttle, { p: [0, 2.2, 1], v: [...v] });       // 換成要測的那一球，往玩家 1 飛
    g.drainEvents();
    g.swing(1, { power: 0.8, dir: [1, 0, 0], side: 0, up: 0 });    // 球還很遠就揮：一定揮空
    let ev = null;
    for (let k = 0; k < 240 && !ev && g.phase === 'rally'; k++) { g.step(1 / 120); ev = g.drainEvents().find((e) => e.type === 'whiff') ?? null; }
    return { ev, land };
  };
  const long = whiff([0, 9, -34]), fine = whiff([0, 9, -8]), wide = whiff([-9, 9, -15]);
  check(long.land[2] < -COURT.halfLen && long.ev?.out === true, `飛出底線（落點離網 ${(-long.land[2]).toFixed(1)} m）：揮空帶 out`);
  check(Math.abs(wide.land[0]) > COURT.halfWid && wide.ev?.out === true, `飛出邊線（落點離中線 ${Math.abs(wide.land[0]).toFixed(1)} m）：揮空帶 out`);
  check(Math.abs(fine.land[2]) <= COURT.halfLen && fine.ev && !('out' in fine.ev), `界內球（落點離網 ${(-fine.land[2]).toFixed(1)} m）：揮空不帶 out`);
  // 揮空要等約 0.16 秒才確定，球可能先落地（landingGrace 還在等）。12/23 那 7 球有 1 球是這樣，也要說
  const landed = (v) => {
    const pose = { dir: [0, 1, 0], normal: [0, 0, 1], gyro: 0 }, p = [1, 2.6, -3];
    const g = new Game({ rng: mulberry32(5) });
    g.swing(0, { power: 0.8, up: 1, side: 0 });
    g.racketPoses = [pose, pose];                                  // 有球拍姿態，落地後才會等晚到的揮拍
    Object.assign(g.shuttle, { p: [...p], v: [...v] });
    const pl = g.players[1]; pl.x = pl.tx = -2.4; pl.z = pl.tz = -3;   // 站得離球很遠：一定揮空
    g.rememberPositions(true); g.drainEvents();
    const at = g.time + predict(p, v).t - 0.05;                    // 落地前 0.05 秒揮
    let ev = null, sent = false, first = null;
    for (let k = 0; k < 480 && !ev && g.phase === 'rally'; k++) {
      if (!sent && g.time >= at) { sent = true; g.swing(1, { dir: [0.3, 0, 0.95], power: 0.6, headY: 0.9, assist: 0.3, pose: { ...pose, gyro: 900 }, age: 0.04, timing: { stamp: 1 }, effectivePeak: 1200, peak: 1200 }); }
      g.step(1 / 120); first ??= g.landedAt;
      ev = g.drainEvents().find((e) => e.type === 'whiff') ?? null;
    }
    return { ev, first };
  };
  const over = landed([0.3, 1.5, -11]), inside = landed([0.3, 1.5, -5]);
  check(over.first !== null && over.ev?.t >= over.first && over.ev.out === true, '球先落在界外、揮空晚一點才確定：也帶 out');
  check(inside.first !== null && inside.ev?.t >= inside.first && !('out' in inside.ev), '球先落在界內：不帶 out');
}

console.log(failures ? `\n有 ${failures} 項失敗` : '\n全部通過');
process.exit(failures ? 1 : 0);
