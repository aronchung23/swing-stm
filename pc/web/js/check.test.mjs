/* 揮拍檢查（逐步驗證第 1 步）的判定邏輯測試： node pc/web/js/check.test.mjs */
import { SwingCheck, CHECK, CHECK_ITEMS, judgeSwing, describe, angleTo, elevation } from './check.js';

let failures = 0;
function check(cond, msg) {
  console.log(`  ${cond ? 'ok:  ' : 'FAIL:'} ${msg}`);
  if (!cond) failures++;
}
const item = (key) => CHECK_ITEMS.find((x) => x.key === key);
const DEG = Math.PI / 180;
const dirAt = (el, az = 0) => [Math.cos(el * DEG) * Math.cos(az * DEG), Math.cos(el * DEG) * Math.sin(az * DEG), Math.sin(el * DEG)];

console.log('[揮拍檢查] 方向的說法');
{
  check(describe([0, 0, 1]).startsWith('幾乎朝上'), `朝上：${describe([0, 0, 1])}`);
  check(describe([1, 0, 0]) === '仰角 +0°、朝前', `朝前：${describe([1, 0, 0])}`);
  check(describe([1, 1, 0]) === '仰角 +0°、偏右 45°', `偏右：${describe([1, 1, 0])}`);
  check(describe([-1, 0, 0.2]).includes('朝背後'), `朝後：${describe([-1, 0, 0.2])}`);
  check(Math.abs(angleTo([1, 0, 0], [0, 1, 0]) - 90) < 1e-9 && Math.abs(elevation(dirAt(-30)) + 30) < 1e-9, '角度計算');
}

console.log('[揮拍檢查] 每一種揮拍的方向規則');
{
  check(judgeSwing(item('overhead'), { el: -40, power: 0.8 }).ok && !judgeSwing(item('overhead'), { el: 12, power: 0.8 }).ok,
    `高手：往下 40° 對，往上 12° 錯（${judgeSwing(item('overhead'), { el: 12, power: 0.8 }).why}）`);
  check(judgeSwing(item('drive'), { el: 25, power: 0.6 }).ok && !judgeSwing(item('drive'), { el: -45, power: 0.6 }).ok,
    '平抽：±30° 內對，往下 45° 錯');
  check(judgeSwing(item('lift'), { el: 35, power: 0.6 }).ok && !judgeSwing(item('lift'), { el: 5, power: 0.6 }).ok,
    '低手：往上 35° 對，往上 5° 錯');
  check(judgeSwing(item('gentle'), { el: 0, power: 0.3 }).ok && !judgeSwing(item('gentle'), { el: 0, power: 0.7 }).ok,
    '輕揮：力道 30% 對，70% 錯');
  check(!judgeSwing(item('drive'), { el: 0, power: 0.6, twist: true }).ok, '只轉手腕（拍頭沒移動）不算');
}

console.log('[揮拍檢查] 姿態：對準維持 1 秒才算，沒準備好時不計時');
{
  const c = new SwingCheck([item('up')]);
  let t = 0;
  for (; t < 5; t += 0.05) c.update(t, [0, 0, 1], false);        // 板子還沒校正：不計時
  check(!c.finished && c.cur === null, '還沒校正時不開始');
  const start = t;
  for (; t < start + 0.5; t += 0.05) c.update(t, dirAt(80), true);  // 差 10°，對準
  c.update(t, dirAt(30), true);                                     // 晃到差 60°：要重新算
  for (t += 0.05; t < start + 1.2; t += 0.05) c.update(t, dirAt(85), true);
  check(!c.paused, '中途晃開後，對準時間重新計算');
  for (; t < start + 2.5 && !c.paused; t += 0.05) c.update(t, dirAt(85), true);
  check(c.paused && c.results[0].pass, `對準 1 秒就通過：${c.results[0].detail}`);
  for (; t < start + 2.5 + CHECK.pauseSec + 0.1; t += 0.05) c.update(t, dirAt(85), true);
  check(c.finished && c.passed, '結果顯示完才換下一項，全部做完算通過');

  const bad = new SwingCheck([item('front')]);
  for (t = 0; t <= CHECK.poseTimeout + 0.1; t += 0.05) bad.update(t, dirAt(0, 60), true);  // 一直偏右 60°
  const r = bad.results[0];
  check(r && !r.pass && r.detail.includes('偏右 60°'), `一直對不準就不通過，並說出量到的方向：${r?.detail}`);
}

console.log('[揮拍檢查] 揮拍：數到幾下、重複記、漏記、方向');
{
  const run = (key, swings, misses = 0) => {
    const c = new SwingCheck([item(key)]);
    let t = 0;
    c.update(t, [1, 0, 0], true);
    for (let k = 0; k < misses; k++) c.miss();
    for (const s of swings) { t += s.gap ?? 2; c.swing(t, s); }
    return c.results[0];
  };
  const down = (el) => ({ el, power: 0.8 });
  const ok5 = run('overhead', [down(-50), down(-40), down(-60), down(-30), down(-45)]);
  check(ok5?.pass && ok5.count === 5, `5 下都往下：${ok5?.detail}`);
  const one = run('overhead', [down(-50), down(10), down(-60), down(-30), down(-45)]);
  check(one?.pass, `5 下錯 1 下仍通過（人的動作本來就有誤差）：${one?.detail}`);
  const two = run('overhead', [down(-50), down(10), down(20), down(-30), down(-45)]);
  check(two && !two.pass, `錯 2 下就不通過：${two?.detail}`);
  const dbl = run('overhead', [down(-50), { ...down(-40), gap: 0.2 }, down(-60), down(-30), down(-45), down(-35)]);
  check(dbl && !dbl.pass && dbl.count === 5 && dbl.detail.includes('重複記 1 次'), `0.2 秒內又記一次＝重複，不算進次數：${dbl?.detail}`);
  const missed = run('overhead', [down(-50), down(-40), down(-60), down(-30), down(-45)], 1);
  check(missed && !missed.pass && missed.detail.includes('漏記 1 下'), `玩家按 M 回報漏記就不通過：${missed?.detail}`);
  const stuck = new SwingCheck([item('gentle')]);
  stuck.update(0, [1, 0, 0], true);
  for (let k = 0; k < 3; k++) stuck.miss();
  stuck.update(5, [1, 0, 0], true);
  check(stuck.results[0] && !stuck.results[0].pass && stuck.results[0].detail.includes('只偵測到 0/3'),
    `輕揮完全偵測不到：按 3 次 M 就結束，不會卡住（${stuck.results[0]?.detail}）`);
  const slow = new SwingCheck([item('drive')]);
  slow.update(0, [1, 0, 0], true);
  slow.swing(2, { el: 0, power: 0.6 });
  slow.update(CHECK.swingTimeout + 0.1, [1, 0, 0], true);
  check(slow.results[0] && !slow.results[0].pass && slow.results[0].detail.includes('時間到'), `時間到也會結束：${slow.results[0]?.detail}`);
  const gentle = run('gentle', [{ el: 0, power: 0.2 }, { el: 0, power: 0.35 }, { el: 0, power: 0.3 }]);
  check(gentle?.pass && gentle.detail.includes('力道正確 3/3'), `輕揮看力道：${gentle?.detail}`);
}

console.log('[揮拍檢查] 不揮拍：只轉手腕不算誤觸發，揮出去才算');
{
  const c = new SwingCheck([item('still')]);
  let t = 0;
  c.update(t, [1, 0, 0], true);
  c.swing(3, { el: 0, power: 0, twist: true });
  for (t = 0; t <= 10.1; t += 0.05) c.update(t, [1, 0, 0], true);
  check(c.results[0]?.pass, `只有轉手腕：${c.results[0]?.detail}`);
  const d = new SwingCheck([item('still')]);
  d.update(0, [1, 0, 0], true);
  d.swing(4, { el: 5, power: 0.4 });
  for (t = 0; t <= 10.1; t += 0.05) d.update(t, [1, 0, 0], true);
  check(d.results[0] && !d.results[0].pass && d.results[0].falseTriggers === 1, `被當成揮拍一次：${d.results[0]?.detail}`);
}

console.log('[揮拍檢查] 整套流程');
{
  const c = new SwingCheck();
  check(c.items.length === 9 && c.items.filter((x) => x.kind === 'swing').reduce((n, x) => n + x.n, 0) === 18,
    '4 個姿態、4 種揮拍共 18 下、10 秒不揮拍');
  const r = new SwingCheck();
  r.update(0, null, true);
  check(r.swing(1, { el: 0, power: 1 }) === null, '擺姿勢的時候揮拍不算');
}

console.log(failures ? `\n有 ${failures} 項失敗` : '\n全部通過');
process.exit(failures ? 1 : 0);
