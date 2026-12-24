/* node pc/web/js/page.test.mjs：在真的 main.js 上測「兩支球拍都可能自己連上來，單人時哪一支是玩家 1」。 */
import { openPage } from '../../../tools/swing_twin/page.mjs';
import { CALIB } from './input.js';

let failures = 0;
const check = (ok, text) => { console.log(`  ${ok ? 'ok:  ' : 'FAIL:'} ${text}`); if (!ok) failures++; };
const A = '0A0A0A0A', B = '1B1B1B1B', saved = { r: [0, -1, 0], n: [0, 0, 1], peak: 1900, powerModel: 'transverse' };

async function open(mode, uids) {
  const page = await openPage({ params: `mode=${mode}&assist=0.3`, store: { [`racket-${A}`]: saved, [`racket-${B}`]: saved } });
  const t = { page, live: [true, true], tick: 5000 };
  t.boards = (list) => { t.uids = list; page.status(list.flatMap((uid, idx) => (uid ? [{ idx, uid, port: 'Wi-Fi', open: true, wifiLost: 0, wifiRecovered: 0, boardDrops: 0 }] : []))); };
  // 放平、拍頭朝前，每 20 ms 一筆姿態
  t.run = (sec) => { for (let k = 0; k < sec * 50; k++) {
    t.tick += 20;
    t.uids.forEach((uid, i) => { if (uid && t.live[i]) page.deliver(`${i}|Q,${t.tick},10000,0,0,0,0,1000`); });
    page.frame(20);
  } };
  t.press = (i) => { page.deliver(`${i}|B,${t.tick},1`); t.run(0.1); };
  t.player = () => page.rackets[0].uid;
  t.boards(uids); t.run(0.3);
  return t;
}

let t = await open('1p', [null, B]);
check(t.player() === B && t.page.el('calib0').shown, '只有一支、卻坐在玩家 2：它就是玩家 1，校正畫面會出來');
t.press(1);
check(t.page.rackets[0].calib === CALIB.DONE, '按一下就對準好');

t = await open('1p', [A, null]);
const said = () => t.page.el('calib0').innerHTML, beat = (zeroed) => { t.page.deliver(`0|I,${A},26,${zeroed},208,0,0,0,0,0`); t.run(0.1); };
beat(0);
check(said().includes('平放在桌上 2 秒') && !said().includes('步驟'), '插電之後還沒靜止過：先請玩家平放，讓板子學到陀螺儀零點');
t.page.deliver(`0|C,${t.tick},142,-207,5`); beat(1);
check(said().includes('步驟 2') && !said().includes('平放在桌上 2 秒'), '學到了：接著對準螢幕');

t = await open('1p', [A, B]);
check(t.player() === A, '兩支都在：先當作第一支');
t.press(1);
check(t.player() === B && t.page.rackets[0].calib === CALIB.DONE, '按第二支的按鈕：換成它，這一下也算對準');
const head = t.page.game.racketPoses[0]?.dir;
check(head && head[2] < -0.95, `指著螢幕的拍子，在球場上也朝前（${head?.map((x) => x.toFixed(2))}）`);
t.press(0);
check(t.player() === B, '第二支正在用：第一支被按到也不會搶走');
t.live[1] = false; t.run(1.5);
check(t.page.el('lost').shown, '第二支沒電：暫停');
t.press(0);
check(t.player() === A && !t.page.el('lost').shown, '拿起第一支按一下：接著打');
t.live[1] = true; t.run(0.3);
check(t.player() === A, '第二支回來也不會自己搶回去');

t = await open('2p', [A, B]);
t.press(1);
check(t.player() === A && t.page.rackets[1].uid === B, '雙人：各打各的，按按鈕不會對調');
t = await open('2p', [null, B]);
check(t.page.rackets[1].uid === B, '雙人只到一支：位子不動');

console.log(failures ? `\n有 ${failures} 項失敗` : '\n全部通過');
process.exit(failures ? 1 : 0);
