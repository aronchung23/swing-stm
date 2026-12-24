/* 球拍校正與揮拍方向判定的測試： node pc/web/js/input.test.mjs */
import { RacketInput, CALIB, poseTrace, rebuildHit, slowAdjustment, estimateStroke, strokeLabel, racketLost, lostText, LOST_MS, LOST_RESTING_MS } from './input.js';
import { readFileSync } from 'node:fs';

let failures = 0;
function check(cond, msg) {
  console.log(`  ${cond ? 'ok:  ' : 'FAIL:'} ${msg}`);
  if (!cond) failures++;
}
const near = (a, b, tol = 0.02) => a.every((v, i) => Math.abs(v - b[i]) < tol);
const fmt = (a) => `(${a.map((v) => v.toFixed(2)).join(', ')})`;
const qLine = (q) => `Q,0,${q.map((v) => Math.round(v * 1e4)).join(',')},0,1000`;
const axisAngle = (ax, deg) => {
  const h = (deg * Math.PI) / 360, s = Math.sin(h);
  return [Math.cos(h), ax[0] * s, ax[1] * s, ax[2] * s];
};
const qMul = (a, b) => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
];

/* 握法約定（input.js 的 BOARD）：拍頭是感測器 -Y（USB 那條長邊的對面），拍面是 +Z。螢幕在韌體世界座標的方位角 psi。 */
for (const psiDeg of [0, 130]) {
  const psi = (psiDeg * Math.PI) / 180;
  console.log(`[校正] 螢幕方位 ${psiDeg} 度`);
  const qUp = axisAngle([1, 0, 0], -90);                // 板子 -Y（拍頭）朝上
  const qPoint = axisAngle([0, 0, 1], psiDeg + 90);     // 板子 -Y 指向螢幕、+Z 朝上
  const fwd = [Math.cos(psi), Math.sin(psi), 0];        // 朝螢幕
  const left = [-Math.sin(psi), Math.cos(psi), 0];      // 玩家的左邊

  for (const idx of [0, 1]) {
    const r = new RacketInput(idx);
    const msgs = [];
    r.onButton = (k, m) => msgs.push(m);
    r.handleLine(qLine(qUp), 0);
    r.handleLine('B,0,1', 0);
    check(r.calib === CALIB.NEED_POINT && near(r.rBody, [0, -1, 0]), `玩家 ${idx + 1} 步驟 1：球拍軸 = 板子 ${fmt(r.rBody)}`);
    r.handleLine('B,0,1', 0);
    check(r.calib === CALIB.NEED_POINT, `還直立著就按：拒絕（${msgs.at(-1)}）`);
    r.handleLine(qLine(qPoint), 0);
    r.handleLine('B,0,1', 0);
    check(r.calib === CALIB.NEED_POWER && near(r.nBody, [0, 0, 1]) && Math.abs(r.yaw0 - psi) < 0.01,
      `步驟 2：拍面法線 ${fmt(r.nBody)}，yaw 零點 ${((r.yaw0 * 180) / Math.PI).toFixed(1)} 度`);
    // 步驟 3：全力揮三下，取最大值的 95% 當這個人的 100% 力道；這三下不能送進遊戲
    let leaked = 0;
    r.onSwing = () => { leaked++; };
    r.handleLine('H,0,1600,0,1600,0,10000,0,0,0,3000', 0);
    check(r.powerTrials.length === 0, '沿拍軸轉動不列入全力校正');
    for (const pk of [800, 1000, 900]) r.handleLine(`H,0,${pk},${pk},0,0,10000,0,0,0,3000`, 0);
    check(r.calib === CALIB.DONE && r.peakFull === 950 && leaked === 0, `步驟 3：全力 = ${r.peakFull} dps（${msgs.at(-1)}）`);

    // 指向螢幕時，場景中的球拍應該指向球網（玩家 1 面向 -z，玩家 2 面向 +z）、拍面朝上
    const ax = r.racketAxes();
    check(near(ax.dir, [0, 0, idx === 0 ? -1 : 1]) && near(ax.normal, [0, 1, 0]),
      `指向螢幕：場景中球拍方向 ${fmt(ax.dir)}，法線 ${fmt(ax.normal)}`);
    // 直立時球拍朝上
    check(near(r.racketAxes(qUp).dir, [0, 1, 0]), '直立：場景中球拍朝上');
    // 板子往玩家右邊指：玩家 1 的右邊是 +x，玩家 2 的右邊是 -x
    const qRight = axisAngle([0, 0, 1], psiDeg);
    check(near(r.racketAxes(qRight).dir, [idx === 0 ? 1 : -1, 0, 0]), `指向右邊：${fmt(r.racketAxes(qRight).dir)}`);

    // ---- 揮拍方向（每次都先回到「完全相信校正的正前方、全力 950 dps」，單獨看一拍的方向） ----
    let sw = null;
    r.onSwing = (p) => { sw = p; };
    const hit = (q, w, peak = 1200, keepState = false) => {
      if (!keepState) { r.track.restart(); r.peakFull = 950; }
      const f = ['H', 0, peak, ...w.map((v) => Math.round(v * peak)), ...q.map((v) => Math.round(v * 1e4)), 3000];
      r.handleLine(f.join(','), 0);
      return sw;
    };
    const neg = (v) => v.map((x) => -x);
    const add = (u, v, k) => u.map((x, i) => x + k * v[i]);

    // dir = 拍頭速度方向 [往球網, 往自己右邊, 往上]
    let s = hit(qPoint, left);              // 球拍朝前，繞「左」軸轉 -> 拍頭往下
    check(s.dir[2] < -0.9 && !s.overhead && Math.abs(s.headY) < 0.05, `球拍朝前往下揮：dir=${fmt(s.dir)}`);
    s = hit(qPoint, neg(left));             // 反方向 -> 拍頭往上
    check(s.dir[2] > 0.9, `球拍朝前往上揮：dir=${fmt(s.dir)}`);
    s = hit(qUp, left);                     // 球拍直立，拍頭水平往前 = 過頭揮拍
    check(near(s.dir, [1, 0, 0]) && s.overhead && s.headY > 0.95 && s.power === 1,
      `過頭用力往前揮：dir=${fmt(s.dir)} headY=${s.headY.toFixed(2)} 力道 ${s.power.toFixed(2)}`);
    s = hit(qMul(axisAngle(left, -30), qUp), left);       // 球拍往後倒 30 度（還在頭後方）就出手
    check(Math.abs(s.dir[2] - 0.5) < 0.02 && s.dir[0] > 0.8, `球拍後倒 30 度往前揮：dir=${fmt(s.dir)} -> 仰角 30 度`);
    s = hit(qMul(axisAngle(left, 20), qUp), left);        // 球拍往前倒 20 度：往前下壓
    check(Math.abs(s.dir[2] + 0.34) < 0.02 && s.dir[0] > 0.9, `球拍前倒 20 度往前揮：dir=${fmt(s.dir)} -> 俯角 20 度`);
    s = hit(qPoint, [0, 0, 1]);             // 繞垂直軸逆時針（從上看）-> 拍頭往左
    check(near(s.dir, [Math.cos(Math.PI / 6), -0.5, 0]), `正正往左橫掃：往左前方 30 度出去 dir=${fmt(s.dir)}`);
    s = hit(qPoint, [0, 0, -1]);
    check(near(s.dir, [Math.cos(Math.PI / 6), 0.5, 0]), `正正往右橫掃：往右前方 30 度出去 dir=${fmt(s.dir)}`);
    check(Math.abs(hit(qPoint, left, 350).power) < 0.01 && Math.abs(hit(qPoint, left, 650).power - 0.5) < 0.01 &&
      hit(qPoint, left, 950).power === 1 && hit(qPoint, left, 2000).power === 1, '力道對應 350 dps -> 0，650 -> 0.5，全力 950 以上 -> 1');

    // 幾乎只繞著球拍軸自己轉（轉手腕）：拍頭沒在動，方向不可信 -> 用預設方向
    const previousSwing = r.lastSwing;
    s = hit(qUp, add([0, 0, 1], left, 0.2));
    check(r.lastSwing === previousSwing, '轉拍柄不覆蓋上一拍的結果');
    check(s.twistOnly && s.power === 0 && r.peakFull === 950, '1200 dps 以轉腕為主，標記為轉腕，不抬高全力上限');
    check(s.perp < 0.35 && s.dir[0] > 0.95 && Math.abs(s.dir[1]) < 0.01, `過頭轉手腕：perp=${s.perp.toFixed(2)} -> 預設往前 ${fmt(s.dir)}`);
    s = hit(qPoint, add(fwd, left, 0.2));
    check(s.perp < 0.35 && s.dir[2] > 0.4 && s.dir[0] > 0.8, `低手轉手腕：perp=${s.perp.toFixed(2)} -> 預設往前上方 ${fmt(s.dir)}`);

    // ---- 自動對準：用力揮拍的平均水平方向會被當成正前方 ----
    const degOf = (p) => Math.atan2(p.dir[1], p.dir[0]) * 180 / Math.PI;
    const yawed = (deg) => {                 // 整個人（球拍姿態和轉動）繞垂直軸轉 deg 度之後的過頭往前揮拍
      const c = Math.cos(deg * Math.PI / 180), k = Math.sin(deg * Math.PI / 180);
      return [qMul(axisAngle([0, 0, 1], deg), qUp), [c * left[0] - k * left[1], k * left[0] + c * left[1], left[2]]];
    };
    const swingAt = (deg, peak = 1200) => hit(...yawed(deg), peak, true);

    // 正前方錯了 70 度（人沒有正對螢幕）：一開始還不確定，偏向先打折；連續幾拍之後就對準了
    r.track.restart(); r.peakFull = 950;
    s = swingAt(70);
    const first = degOf(s);
    for (let k = 0; k < 14; k++) s = swingAt(70);
    const settled = degOf(s);
    check(Math.abs(first) > 15 && Math.abs(first) < 40 && Math.abs(settled) < 3,
      `方向偏 70 度：第一拍只算 ${first.toFixed(0)} 度，15 拍後 ${settled.toFixed(0)} 度`);
    // 對準之後，某一拍刻意打偏 30 度，仍然保有相對的偏向
    const off = degOf(swingAt(100));
    check(Math.abs(Math.abs(off) - 30) < 4, `對準後刻意偏 30 度：這一拍仍偏 ${off.toFixed(0)} 度`);

    // 實測最常見的情況：零點差了半圈，用力的揮拍量到的全是「正後方」
    r.track.restart(); r.peakFull = 950;
    s = swingAt(180);
    check(s.dir[0] > 0.95 && Math.abs(s.dir[1]) < 0.05, `零點差 180 度：第一拍就當成正前方 dir=${fmt(s.dir)}（不會往旁邊飛）`);
    for (let k = 0; k < 3; k++) s = swingAt(180);
    const fwdEst = r.aimBias * 180 / Math.PI;
    check(Math.abs(Math.abs(fwdEst) - 180) < 2, `4 拍後：正前方估計 ${fwdEst.toFixed(0)} 度`);
    // 引拍：很輕、方向相反。它自己被當成往前（只取偏左 / 偏右），而且不會把估計拉歪
    s = swingAt(0, 450);
    const afterBack = r.aimBias * 180 / Math.PI;
    check(s.dir[0] > 0.95 && Math.abs(Math.abs(afterBack) - 180) < 2,
      `輕的反向引拍：dir=${fmt(s.dir)}，正前方估計仍是 ${afterBack.toFixed(0)} 度`);
    const off2 = degOf(swingAt(160));
    check(Math.abs(Math.abs(off2) - 20) < 3, `之後刻意偏 20 度：這一拍偏 ${off2.toFixed(0)} 度`);
    const learned = r.aimBias;
    for (let i = 0; i < 40; i++) swingAt(0,350);
    check(Math.abs(Math.abs(r.aimBias - learned) * 180 / Math.PI % 360) < 3, '連續 40 次門檻附近的輕揮，仍保留先前學到的正前方');

    r.handleLine(qLine(qPoint), 0); r.handleLine('B,0,1', 0);
    check(r.aimBias === 0, '短按重新對準螢幕：漂移歸零');

    // ---- 力道上限自動調高：校正時揮得輕（950），比賽時揮到 1500 ----
    r.peakFull = 950;
    s = hit(qUp, left, 1500, true);
    check(r.peakFull === 1425 && s.power === 1, `揮到 1500 dps：上限 950 -> ${r.peakFull}`);
    const p950 = hit(qUp, left, 950, true).power, p500 = hit(qUp, left, 500, true).power;
    check(Math.abs(p950 - 0.56) < 0.01 && Math.abs(p500 - 0.14) < 0.01 && r.peakFull === 1425,
      `之後 950 dps 是 ${p950.toFixed(2)}、500 dps 是 ${p500.toFixed(2)}（不再全部都是 100%）`);
    hit(qUp, left, 2500, true);
    check(r.peakFull === 1900, `上限最多調到感測器的極限 ${r.peakFull} dps`);
    void fwd;
  }
}

console.log('[重新對準] 校正完成後短按只更新 yaw');
{
  const r = new RacketInput(0);
  r.handleLine(qLine(axisAngle([1, 0, 0], -90)), 0); r.handleLine('B,0,1', 0);   // 拍頭（-Y）朝上
  r.handleLine(qLine(axisAngle([0, 0, 1], 90)), 0); r.handleLine('B,0,1', 0);    // 拍頭指向螢幕、拍面朝上
  r.handleLine('B,0,1', 0);                              // 步驟 3 按按鈕 = 跳過，用預設力道
  check(r.calib === CALIB.DONE && r.peakFull === 1000, `跳過力道量測：全力 = ${r.peakFull} dps`);
  const n0 = [...r.nBody];
  r.handleLine(qLine(axisAngle([0, 0, 1], 130)), 0);     // yaw 漂了 40 度
  check(Math.abs(r.racketAxes().dir[0]) > 0.5, '漂移後球拍沒有指向正前方');
  r.handleLine('B,0,1', 0);
  check(near(r.racketAxes().dir, [0, 0, -1]) && near(r.nBody, n0), '短按後重新指向球網，拍面設定不變');
  r.handleLine('B,0,2', 0);
  check(r.calib === CALIB.NEED_UP, '長按：重新開始校正');
}

check(estimateStroke(.8,-.1,.8,600) === 1 && estimateStroke(-.6,.5,.85,500) === 2 &&
  estimateStroke(.1,.05,.7,430) === 3 && estimateStroke(.42,.4,.98,850) === 0 &&
  estimateStroke(.8,0,.2,320) === 0, '未錄製樣板可推估三種方向，轉腕或方向不明保留未知');
console.log('[DTW] 板子的辨識結果 (G) 配給緊接著的揮拍 (H)');
{
  const r = new RacketInput(0);
  r.rBody = [0, 1, 0]; r.nBody = [0, 0, 1]; r.peakFull = 1000; r.calib = CALIB.DONE;
  let sw = null, trained = 0;
  r.onSwing = (p) => { sw = p; };
  r.onTrain = () => { trained++; };
  const S = Math.round(Math.SQRT1_2 * 1e4);
  const H = `H,0,900,0,900,0,${S},${S},0,0,3000`;       // 球拍直立、往前揮
  r.handleLine('G,0,4,12,40,55,61,40,12,430', 0);
  r.handleLine(H, 0);
  check(sw.stroke === 4 && sw.strokeName === '反手' && sw.gesture.best === 12 && sw.gesture.us === 430,
    `G 類別 4 -> 這次揮拍是「${sw.strokeName}」，距離 ${sw.gesture.best}`);
  r.handleLine(H, 0);
  check(sw.stroke === 0 && sw.strokeName === '', '下一次揮拍前沒有收到 G：不沿用上一次的結果');
  r.handleLine('G,0,4,12,40,55,61,40,12,430,0,local=3', 0);
  r.handleLine(H, 0);
  check(sw.stroke === 3 && sw.gesture.cls === 4, '遊戲採用本機平抽，同時保留板端反手結果');
  r.handleLine('G,0,0,90,-1,90,-1,-1,-1,200', 0);
  r.handleLine(H, 0);
  check(sw.stroke === 0 && sw.gesture.d[1] === -1, '類別 0（不認得）、沒樣板的類別距離是 -1');
  check(!sw.estimate && strokeLabel(sw) === '未分類', '有樣板但被拒絕的動作不補猜');
  r.handleLine('G,0,0,-1,-1,-1,-1,-1,-1,5,0', 0);
  r.handleLine(H, 0);
  check(sw.estimate === 1 && sw.stroke === 0 && strokeLabel(sw) === '高手（推估）',
    '握拍校正後才可推估，和真實分類分開記錄');
  // 轉手腕（方向不可信）時，預設方向跟著板子辨識出的揮拍種類
  r.handleLine('G,0,2,10,50,60,10,50,70,300', 0);
  r.handleLine(`H,0,900,0,180,900,${S},${S},0,0,3000`, 0);   // 幾乎只繞球拍軸轉
  check(sw.perp < 0.35 && sw.stroke === 2 && sw.dir[2] > 0.4, `方向不可信 + 辨識為低手：預設往前上方 ${fmt(sw.dir)}`);
  check(sw.age === 0, '舊格式的 G（沒有 age 欄位）：age = 0');
  r.handleLine('G,0,0,-1,-1,-1,-1,-1,-1,5,166', 0);          // 弱的揮拍：板子保留了一下才送出
  r.handleLine(H, 0);
  check(Math.abs(sw.age - 0.166) < 1e-9, `G 的 age_ms = 166 -> 這次揮拍其實發生在 ${sw.age} 秒前`);
  r.handleLine('T,0,3,2,5,0,1,0,218,332', 0);
  check(trained === 1 && r.train.armed === 3 && r.train.counts.join() === '2,5,0,1' && r.train.saved === 0 && r.train.fixUs === 218,
    `T 樣板狀態：等待第 ${r.train.armed} 類，樣板數 ${r.train.counts.join('/')}`);
}

{
  const r = new RacketInput(0);
  const reports = [];
  r.onHitReport = g => reports.push(g?.cls ?? null);
  const pair = (port, gap) => {
    r.port = port;
    r.handleLine('G,100,1,20,40,20,40,70,80,200', 0);
    r.handleLine(`H,${100 + gap},900,900,0,0,10000,0,0,0,3000`, 0);
  };
  pair('COM5', 0);
  pair('COM5', 1);
  pair('BLE', 20);
  pair('BLE', 301);
  pair('BLE', -10);
  check(JSON.stringify(reports) === '[1,null,1,null,null]', '校正前可驗證同拍回報，排除時間錯置的 USB 或 BLE 分類');
}

{
  const r = new RacketInput(0);
  r.handleLine('I,733D681A,12,1,0,0,0,0,0,1', 0);
  check(r.info.resting && r.info.trained === 0, '省電心跳不會被誤認成斷線');
  r.handleLine('Q,100,10000,0,0,0,0,1000',100);
  r.handleLine('Q,120,7071,7071,0,0,0,1000',120);
  r.handleButton(1);
  check(r.calib === CALIB.NEED_UP, '按鍵前拍子仍在動，避免把錯誤姿態記進校正');
  r.handleLine('I,733D681A,12,1,209,0,0,0,0,242', 10);
  check(!r.info.resting && r.info.trained === 15 && r.info.rawWifi, '解碼四類樣板與 Wi-Fi 波形旗標');
  r.handleLine('I,733D681A,9,1,208,0,2,0,0', 20);
  check(!r.info.resting && r.info.trained === null, '舊韌體沒有樣板欄，不推論為零');
  r.handleLine('C,21,142,-207,5', 21);
  check(near(r.zero, [1.42, -2.07, .05]), '板子學到的陀螺儀零點記下來（dps）');
  r.calib = CALIB.NEED_POWER;
  const hit = (t, peak) => r.handleLine(`H,${t},${peak},${peak},0,0,10000,0,0,0,3000`,t);
  hit(100,500); hit(260,1300); hit(410,600);
  check(r.powerTrials.join() === '1300', '引拍、主拍和收拍只算一次力道校正');
  hit(1200,1200); hit(2200,1250);
  check(r.calib === CALIB.DONE && r.peakFull === 1235, '按三次分開的揮拍校正');
  let events = 0;
  r.onSwing = () => events++;
  hit(3000,1300); hit(3200,600);
  check(events === 1 && r.lastSwing.peak === 1300, '舊韌體回報的較弱收拍不覆蓋強拍');
  hit(3600,450);
  check(events === 2 && r.lastSwing.peak === 450, '稍後獨立輕揮仍有效');
  const q = axisAngle([1,0,0],90);
  r.rBody = [0,1,0];
  const trace = poseTrace([{ stamp:980,q:[-1,0,0,0] }],1000,q,x=>r.racketAxes(x));
  check(near(trace(-.01).dir,[-Math.SQRT1_2,Math.SQRT1_2,0]), '跨四元數正負號仍走短弧');
  check(!poseTrace([{ stamp:958,q }],1000,q,x=>x), '缺姿態封包時不跨缺口插值');
  r.handleLine('G,4100,0,-1,-1,-1,-1,-1,-1,4,35',4100);
  r.handleLine('H,4100,1200,1200,0,0,10000,0,0,0,3000,pcus=5000',4105);
  check(Math.abs(r.lastSwing.age - .040) < 1e-8, '回推峰值含橋接等待 5 ms');
}
{
  const r = new RacketInput(1);
  r.handleLine('I,78396912,9,1,208,0,2,0,0',0);
  r.calib = CALIB.NEED_POWER;
  const swing = (t,x,age = 0) => {
    r.handleLine(`G,${t},0,-1,-1,-1,-1,-1,-1,0,${age}`, t);
    r.handleLine(`H,${t},${Math.abs(x)},${x},0,0,10000,0,0,0,2000`,t);
  };
  swing(100,1145);
  swing(800,-710,120);
  swing(1300,1319);
  swing(2040,-736,140);
  check(r.powerTrials.join() === '1145,1319', '舊版球拍的兩次反向回位不列入力道校正');
  swing(2450,1525);
  const shots = [];
  r.onSwing = s => shots.push(s.peak);
  swing(3200,-725,150);
  swing(4500,1659);
  swing(5446,-491,150);
  swing(6000,-520);
  swing(7300,1350);
  swing(7900,-920);
  check(shots.join() === '1659,520,1350,920', '保留獨立輕拍及反手強拍，濾掉回位');
  swing(9300,1266);
  r.handleLine('H,10220,490,-343,0,350,10000,0,0,0,1500',10220);
  check(shots.at(-1) === 1266, '較慢的斜向回位不蓋過主拍');
  swing(11000,1266);
  r.handleLine('H,11800,710,-497,0,507,10000,0,0,0,1500',11800);
  check(shots.at(-1) === 710, '較快的斜向回擊仍可送出');
}
{
  const data = readFileSync(new URL('../../../docs/wake-v16-COM5.txt',import.meta.url),'utf8');
  const rest = 'I,733D681A,16,1,0,0,0,0,0,1';
  const r = new RacketInput(0);
  const shots = [], reports = [];
  r.handleLine(rest,0);
  r.calib = CALIB.DONE;
  r.onSwing = s => shots.push(s.peak);
  r.onHitReport = g => reports.push(g);
  for (const line of data.trim().split(/\r?\n/)) r.handleLine(line, +line.split(',')[1]);
  check(shots.join() === '1337,1547,1673' && reports.length === 7,
    '實測重播保留三個主峰，喚醒時四個弱峰只供診斷');
  const pose = (t,gyro=0) => r.handleLine(`Q,${t},10000,0,0,0,${gyro},1000`,t);
  const swing = (t,peak,g) => r.handleLine(`H,${t},${peak},${peak},0,0,10000,0,0,0,${g}`,t);
  r.handleLine(rest,99000);
  pose(99001);
  swing(99100,1050,1400);
  check(shots.at(-1) === 1050 && !r.waking, '喚醒後可直接強揮');
  r.handleLine(rest,100000);
  for (let i=0;i<16;i++) pose(100010+20*i);
  swing(100500,450,1200);
  check(shots.at(-1) === 450 && !r.waking, '握穩 250 ms 可提早輕揮');
  r.handleLine(rest,102000);
  pose(102001,200);
  pose(104550,200);
  swing(104600,480,1200);
  check(shots.at(-1) === 480 && !r.waking, '持續移動的喚醒保護最長 2.5 秒');
}
{
  const r = new RacketInput(0);
  r.handleLine('Q,120,10000,0,0,0,0,1000',120);
  r.handleLine('B,130,1',130);
  check(r.calib === CALIB.NEED_UP, '只有一筆姿態時不能校正');
  for (const t of [140,160]) r.handleLine(`Q,${t},10000,0,0,0,0,1000`,t);
  r.handleLine('B,350,1',350);
  check(r.calib === CALIB.NEED_UP, '姿態過舊時拒絕校正');
  r.calib = CALIB.NEED_POWER;
  let shots = 0;
  r.onSwing = () => shots++;
  const swing = (t,p) => r.handleLine(`H,${t},${p},${p},0,0,10000,0,0,0,2000`,t);
  swing(600,800); swing(1600,900); swing(2600,500); swing(2770,1300);
  check(r.peakFull === 1235 && !shots, '最後一拍的引拍與強拍合併，校正結束不會誤發球');
  r.handleLine('G,4050,0,-1,-1,-1,-1,-1,-1,2,50',4050);
  r.handleLine('H,4050,1200,1200,0,0,10000,0,0,0,3000,lagms=19,pcus=2000',4071);
  check(Math.abs(r.lastSwing.age-.071)<1e-8 && r.lastSwing.peakMs===4000, '補包與橋接延遲只修正擊球時間，保留原始峰值時間');
  const trace = r.lastSwing.trace;
  const before = trace(.02).dir;
  r.handleLine('Q,4020,9239,3827,0,0,1200,1100',4071);
  check(!near(trace(.02).dir,before), '等待碰球時仍可用新到的連續姿態更新拍面');
}
{
  const lines = readFileSync(new URL('../../../docs/events-v20.txt',import.meta.url),'utf8');
  const rs = [new RacketInput(0),new RacketInput(1)], accepted = [[],[]], ignored = [];
  for (const r of rs) {
    r.calib = CALIB.DONE;
    r.info = {fw:20};
    r.onSwing = s => accepted[r.idx].push(s.peak);
    r.onIgnored = (reason,peak) => ignored.push(peak);
  }
  for (const line of lines.trim().split(/\r?\n/)) rs[+line[0]].handleLine(line.slice(2),+line.split(',')[1]);
  check(accepted[0].join()==='1616,1796,1566,1397' && accepted[1].join()==='1370,1575,1811,1219'
    && ignored.join()==='392', 'v20 實測重播，兩支球拍各保留四次候選揮拍，排除反手前的慢速調整');
  const samples = Array.from({length:9},(_,i)=>({stamp:937+i*20,gyro:370}));
  const g = {cls:0,ageMs:235};
  check(slowAdjustment(samples,1000,400,1300,g) && !slowAdjustment(samples,1000,400,1300,{...g,cls:4}) &&
    !slowAdjustment(samples.slice(2),1000,400,1300,g) && !slowAdjustment(samples,1000,400,2100,g),
    '有反手分類、缺姿態或明顯加速度時保留輕拍');
}
{
  const pairs = readFileSync(new URL('../../../docs/classification-v22-COM6.txt',import.meta.url),'utf8').trim().split(/\r?\n/);
  const run = lines => {
    const r = new RacketInput(1), shots = [], ignored = [], raw = [];
    r.calib = CALIB.DONE;
    r.onHitReport = g => raw.push(g?.cls);
    r.onSwing = s => shots.push(s.stroke);
    r.onIgnored = why => ignored.push(why);
    for (const line of lines) r.handleLine(line,0);
    return [shots.join(),ignored.join(),raw.join()];
  };
  const [shots,ignored,raw] = run(pairs);
  check(raw==='1,0,2,3,4' && shots==='1,2,3,4' && ignored==='rebound',
    'COM6 四類實測重播，保留原始 5 筆診斷，分離高手後 138 ms 的未知反向峰');
  check(run(pairs.map(x=>x.replace('G,369080,0,','G,369080,4,')))[0]==='1,4,2,3,4' &&
    run(pairs.map(x=>x.replace('369080','369300')))[0]==='1,0,2,3,4',
    '相近時間的已辨識反手與稍後的新動作仍送出');
}
console.log('[揮拍封包掉了] H 和備份都沒到：用姿態封包重建這一拍');
{
  const lines = readFileSync(new URL('../../../docs/wake-v16-COM5.txt',import.meta.url),'utf8').trim().split(/\r?\n/);
  const stamps = lines.filter(l => l[0] === 'H').map(l => +l.split(',')[1]);
  const L = (t, extra) => `L,${t},0,0,0,0,0,0,0,0,0${extra}`;
  // lost：這些時間戳的 G、H 掉了，L 搭下一筆姿態的備份來。keep：哪些姿態有收到
  const replay = (lost, { extra = ms => `,lagms=${ms}`, keep = () => true } = {}) => {
    const r = new RacketInput(0), shots = [];
    r.calib = CALIB.DONE; r.info = { fw: 22 };
    r.onSwing = s => shots.push(s);
    let late = null;
    for (const line of lines) {
      const t = +line.split(',')[1], pose = line[0] === 'Q';
      if (!pose && lost.includes(t)) { late = t; continue; }
      if (pose && late !== null) { r.handleLine(L(late, extra(t-late)), t); late = null; }
      if (!pose || keep(t)) r.handleLine(line, t);
      if (line[0] === 'H') r.handleLine(L(t, ',lagms=4'), t);
    }
    return shots;
  };
  const real = replay([]), rebuilt = replay(stamps);
  check(real.length === 7 && !real.some(s => s.gesture.rebuilt), 'H 有到：接著來的 L 不會多算一拍');
  check(rebuilt.length === 7 && rebuilt.every(s => s.gesture.rebuilt), '7 拍的 H 全掉：7 拍都重建，沒有多也沒有少');
  const worst = f => Math.max(...real.map((a,i) => f(a, rebuilt[i])));
  const angle = (a,b) => Math.acos(Math.min(1, a.reduce((s,x,k) => s+x*b[k],0)/Math.hypot(...a)/Math.hypot(...b)))*180/Math.PI;
  const err = [worst((a,b) => 100*Math.abs(b.peak/a.peak-1)), worst((a,b) => Math.abs(b.peakMs-a.peakMs)),
    worst((a,b) => angle(a.dir,b.dir)), worst((a,b) => angle(a.pose.dir,b.pose.dir))];
  // 方向差最大的是力道只有 0.15、幾乎垂直往下的那拍：原始方向只差 1.6°，水平分量剛好在 0.3 的門檻兩側
  check(err[0] < 2 && err[1] <= 6 && err[2] < 5 && err[3] < 6,
    `最大誤差：力道 ${err[0].toFixed(1)}%、時刻 ${err[1]} ms、方向 ${err[2].toFixed(1)}°、拍子姿態 ${err[3].toFixed(1)}°`);
  const one = stamps[5], count = opts => replay([one], opts).length;
  check(count() === 7 && count({ extra: () => '' }) === 6, '沒有 lagms（USB、BLE，或橋接程式判定太舊）：不重建');
  check(count({ keep: t => t <= one-60 || t > one }) === 6, 'H 之前的姿態也掉了：不猜');
  check(count({ keep: t => t <= one || t > one+130 }) === 6, '下一筆姿態晚了 0.1 秒以上：不補一拍過期的');
  const poses = lines.filter(l => l[0] === 'Q').map(l => l.split(',').map(Number))
    .map(f => ({ stamp:f[1], q:f.slice(2,6).map(x => x/1e4), gyro:f[6], mg:f[7] })).filter(p => p.stamp < one+80);
  check(rebuildHit(poses, one, null) && !rebuildHit(poses, one+70, one), '上一拍還在減速的尾巴不會被當成新的一拍');
}
console.log('[板子漏送的揮拍] 擺拍很快、接著往前推：韌體不送 H，用連續姿態補這一拍');
{
  // 韌體送出一下之後，下一下要強 1.5 倍、或轉動方向相反才會再送。12/22 左邊球有兩顆就是這樣，拍子離球 0.1 m 還是算沒打到。
  // moves：每一下的峰值時刻 at（ms）、峰值 peak（dps）、轉軸；h：哪幾下板子有送 H；每收到一筆姿態就問一次要不要補
  const play = (moves, h, { urgent = false, late = null, end = moves.at(-1).at + 200 } = {}) => {
    const r = new RacketInput(0), out = { got: [], skip: [], asked: [], r };
    Object.assign(r, { calib: CALIB.DONE, info: { fw: 22 }, peakFull: 1500 });
    r.onSwing = (p) => out.got.push(p); r.onIgnored = (why) => out.skip.push(why);
    const speed = (t) => moves.map((m) => m.peak * Math.exp(-(((t - m.at) / 45) ** 2))), total = (t) => Math.hypot(...[0, 1, 2].map((k) => moves.reduce((s, m, i) => s + m.axis[k] * speed(t)[i], 0)));
    let q = axisAngle([0, 0, 1], 90);
    const packet = (m, t, at) => { r.handleLine(`G,${1000 + t},0,-1,-1,-1,-1,-1,-1,0,${t - m.at}`, 1000 + at + 4); r.handleLine(`H,${1000 + t},${m.peak},${m.axis.map((v) => Math.round(v * m.peak)).join(',')},${m.q.map((v) => Math.round(v * 1e4)).join(',')},3000,lagms=4`, 1000 + at + 4); };
    for (let t = 0; t <= end; t++) {
      moves.forEach((m, k) => { q = qMul(axisAngle(m.axis, speed(t)[k] / 1000), q); if (t === m.at) m.q = q; });
      if (t % 19 === 0) {                                // 角速度比姿態晚 17 ms（板端濾波）
        r.handleLine(`Q,${1000 + t},${q.map((v) => Math.round(v * 1e4)).join(',')},${Math.round(total(t - 17))},1000`, 1000 + t + 4);
        out.asked.push([t, r.missedSwing(1000 + t + 5, urgent)]);
      }
      for (const k of h) if (t === moves[k].at + 32) packet(moves[k], t, t);
      if (late !== null && t === moves[late].at + 90) packet(moves[late], moves[late].at + 32, t);   // 慢了 60 ms 才到
    }
    return out;
  };
  const PREP = { at: 300, peak: 910, axis: [0, 0, 1] }, PUSH = { at: 520, peak: 1200, axis: [0, 1, 0] };
  const real = play([PREP, PUSH], [0, 1]), fix = play([PREP, PUSH], [0]);
  check(real.got.length === 2 && real.asked.every(([, x]) => !x), '板子有送：一下都不補');
  const [a, b] = [real.got[1], fix.got[1]], angle = (x, y) => Math.acos(Math.min(1, x.reduce((s, v, k) => s + v * y[k], 0) / Math.hypot(...x) / Math.hypot(...y))) * 180 / Math.PI;
  check(fix.got.length === 2 && fix.asked.filter(([, x]) => x).length === 1 && b.gesture.rebuilt === 'missed', `擺拍 910、推 1200 dps，推的那一下沒有 H：補一拍，不多不少（峰值後 ${fix.asked.find(([, x]) => x)[0] - PUSH.at} ms）`);
  check(Math.abs(b.peak / a.peak - 1) < 0.05 && Math.abs(b.peakMs - a.peakMs) <= 12 && angle(a.dir, b.dir) < 5, `補的跟板子量的一樣：力道差 ${(100 * Math.abs(b.peak / a.peak - 1)).toFixed(1)}%、時刻差 ${Math.abs(b.peakMs - a.peakMs)} ms、方向差 ${angle(a.dir, b.dir).toFixed(1)}°`);
  const dup = play([PREP, PUSH], [0], { late: 1 });
  check(dup.got.length === 2 && dup.skip.includes('duplicate'), '補完之後 H 才到：同一拍不算兩次');
  check(play([PREP], [0]).got.length === 1, '只有擺拍：收拍的尾巴不會被當成另一拍');
  const soft = { ...PUSH, peak: 620 }, wait = play([{ ...PREP, peak: 860 }, soft], [0]), last = play([{ ...PREP, peak: 860 }, soft], [0], { urgent: true });
  check(wait.got.length === 1 && last.got.length === 2, '比較輕的推（620 dps）：先等板子，球快停不住了才補');
  check(play([PREP, { ...PUSH, peak: 450 }], [0], { urgent: true }).got.length === 1, '不到 500 dps 的小動作不補');
  fix.r.calib = CALIB.NEED_POINT;
  check(!fix.r.missedSwing(1e6, true), '還沒校正完不補');
}
console.log('[斷線] 多久沒有資料算斷線、畫面上說什麼');
{
  const r = new RacketInput(0), t = 10000;
  check(!racketLost(r, t), '沒接過板子（用鍵盤玩）：不算斷線');
  Object.assign(r, { uid: 'A', connected: true, lastSeen: t, info: { resting: false } });
  check(!racketLost(r, t + LOST_MS - 100) && racketLost(r, t + LOST_MS + 100), `${LOST_MS / 1000} 秒沒有任何資料就算斷線`);
  r.info.resting = true;
  check(!racketLost(r, t + LOST_RESTING_MS - 100) && racketLost(r, t + LOST_RESTING_MS + 100), `待機的板子一秒才送一次心跳：${LOST_RESTING_MS / 1000} 秒`);
  r.connected = false;
  check(racketLost(r, t), '伺服器說板子不在了：馬上算');
  r.keyboard = true;
  check(!racketLost(r, t + 1e5), '玩家選了改用鍵盤：不再暫停');
  const n = new RacketInput(0); n.lost = { usb: true, setup: true, rejoins: 0 };
  check(racketLost(n, t), '重新整理頁面時板子不在：伺服器說這一輪該有，就算斷線');
  const text = (lost, sec = 5, server = true) => lostText({ lost }, sec, server), on = { usb: true, setup: true, rejoins: 1 };
  check(text({ usb: false, setup: true, rejoins: 0, wireless: true }).includes('黃燈') && !text({ usb: false, setup: true, rejoins: 0, wireless: true }).includes('USB'), '沒接 USB 的球拍斷線：教看黃燈，不叫人檢查 USB 線');
  check(/遊戲程式/.test(text(null, 5, false)) && /USB 線/.test(text({ ...on, usb: false })) && /start_wifi/.test(text({ ...on, setup: false })), '遊戲程式關了、USB 鬆了、沒有網路設定：各說各的');
  check(/自動重連/.test(text(on)) && !/重設鍵/.test(text(on)) && /重設鍵/.test(text({ ...on, rejoins: 2 })) && /重設鍵/.test(text(on, 61)), '先自動重連；試兩次或超過一分鐘還不行，才請玩家按重設鍵');
}
console.log('[板子重新開機] 方向要重新對準，拍軸和力道沿用');
{
  const r = new RacketInput(0); let reboots = 0;
  Object.assign(r, { calib: CALIB.DONE, yaw0: 1.2, peakFull: 1500, info: { fw: 22 } }); r.onReboot = () => { reboots++; };
  const q = (ms) => r.handleLine(`Q,${ms},10000,0,0,0,0,1000`, ms);
  q(500000); q(499950); q(500020);
  check(r.calib === CALIB.DONE && !reboots, '封包晚到 50 ms：不是重新開機');
  q(1200); q(1220);
  check(r.calib === CALIB.NEED_POINT && reboots === 1 && r.peakFull === 1500 && r.history.length === 2, '板子的時鐘從 500 秒退回 1.2 秒：只要重新對準螢幕，力道不用重量');
  const fresh = new RacketInput(0); let asked = 0; fresh.onReboot = () => { asked++; };
  fresh.handleLine('Q,900000,10000,0,0,0,0,1000', 0); fresh.handleLine('Q,100,10000,0,0,0,0,1000', 10);
  check(fresh.calib === CALIB.NEED_UP && !asked, '本來就還沒校正：不用另外提醒');
}
console.log('[往左擺拍] 把拍子移到左邊準備反手：從板子的封包認出來，也不會拉偏「正前方」');
{
  // yaw0 = 0：螢幕在世界座標 +X，玩家的左邊是 +Y。每一拍給拍子姿態、轉動方向、角速度峰值
  const Z = [0, 0, 1], point = axisAngle(Z, 90), up = qMul(axisAngle(Z, -90), axisAngle([1, 0, 0], -90));
  const LEFT = [qMul(axisAngle([1, 0, 0], -90), point), Z];                                     // 拍頭往左移，藍色面在前
  const LEFT_BACK = [qMul(axisAngle([1, 0, 0], 90), point), Z];                                 // 一樣往左，背面在前
  const PUSH = [qMul(axisAngle([0, 1, 0], -90), axisAngle(Z, 180)), [0, 0, -1]];                // 拍子在左邊，背面在前往前推
  const FORE = [up, [0, 1, 0]];                                                                 // 舉高往前揮，藍色面在前
  const turn = ([q, w], deg) => { const c = Math.cos(deg * Math.PI / 180), k = Math.sin(deg * Math.PI / 180); return [qMul(axisAngle(Z, deg), q), [c * w[0] - k * w[1], k * w[0] + c * w[1], w[2]]]; };
  const racket = (full = 950) => {
    const r = new RacketInput(0); let t = 1000, got = null;
    Object.assign(r, { calib: CALIB.DONE, rBody: [0, -1, 0], nBody: [0, 0, 1], yaw0: 0, peakFull: full }); r.onSwing = (p) => { got = p; };
    r.go = ([q, w], peak = 600, gap = 1000) => { t += gap; got = null; r.handleLine(['H', t, peak, ...w.map((v) => Math.round(v * peak)), ...q.map((v) => Math.round(v * 1e4)), 3000].join(','), t); return got; };
    return r;
  };
  const deg = (v) => v * 180 / Math.PI, r = racket(), a = [r.go(LEFT), r.go(LEFT), r.go(LEFT)], f = r.go(FORE), b = r.go(LEFT);
  check(a[0].headVel[1] > .9 && a[0].dir[1] < 0 && a[0].prepare && a[1].prepare, `輕輕往左移（力道 ${a[0].power.toFixed(2)}）：是擺拍`);
  check(a[2].aside && !a[2].prepare && !f.aside && !f.prepare && b.prepare, '連續第 3 下照舊算揮拍；中間有一下正常揮拍就重新算');
  // 12/23 02:03 拍頭朝下由下往上撈，拍面偏左：球已經停在拍面上，卻被當成擺拍丟掉
  const dip = (deg) => [qMul(axisAngle([0, 1, 0], deg), LEFT[0]), LEFT[1]], low = racket().go(dip(35)), level = racket().go(dip(5));
  check(low.aside && low.headY < -.5 && !low.prepare && level.prepare, `拍頭朝下 35° 往左撈：算揮拍；朝下 5°：照舊是擺拍`);
  const hard = racket().go(LEFT, 900), back = racket().go(LEFT_BACK), push = racket().go(PUSH), fore = racket().go(FORE);
  check(!hard.aside && hard.power > .55, `用力往左揮（力道 ${hard.power.toFixed(2)}）：算揮拍`);
  check(back.headVel[1] < -.9 && !back.aside, '背面在前往左掃：算揮拍（可能是校正歪了的反手）');
  check(push.headVel[1] < -.9 && push.dir[0] > .9 && !push.aside && !fore.aside, '反手往前推、正手往前揮：算揮拍');
  // 12/22 左邊球練習：擺拍把「正前方」拉到 −26°，反手拉到 +39°，接下來的正手就全部偏掉
  const aim = (swing, n = 12) => { const x = racket(); for (let k = 0; k < n; k++) { x.asides = 0; x.go(swing, 650); } return deg(x.aimBias); };
  const drift = [Math.max(Math.abs(aim(LEFT)), Math.abs(aim(dip(35)))), aim(turn(PUSH, -40)), aim(turn(FORE, -40), 40)];
  check(Math.abs(drift[0]) < .01 && Math.abs(drift[1]) < .01 && drift[2] > 20, `「正前方」：12 下擺拍或往左撈後偏 ${Math.abs(drift[0]).toFixed(0)}°、12 下反手後偏 ${Math.abs(drift[1]).toFixed(0)}°；正手一直往右 40° 揮才會跟過去（${drift[2].toFixed(0)}°）`);
  // 強拍之後 0.3 秒內的弱峰是回彈，不算；但擺拍之後的那一下是真的推球
  const soon = (first) => { const x = racket(1300); x.go(first, 860); return x.go(PUSH, 520, 200); };
  check(soon(LEFT) !== null && soon(FORE) === null, '擺拍後 0.2 秒輕輕往前推：收得到；正手後 0.2 秒的弱峰照舊當成回彈');
}
console.log('[握法約定] 校正時握錯要擋下來（12/23 豎著握、藍色按鈕那端當拍頭，平球全掛網）');
{
  const r = new RacketInput(0);
  const msgs = [];
  r.onButton = (k, m) => msgs.push(m);
  const press = (q) => { r.handleLine(qLine(q), 0); r.handleLine('B,0,1', 0); };
  press(axisAngle([0, 1, 0], 90));                     // 板子 -X（藍色按鈕那端）朝上：12/23 早上的握法
  check(r.calib === CALIB.NEED_UP && /握法不對/.test(msgs.at(-1)), `藍色按鈕那端朝上：拒絕（${msgs.at(-1)}）`);
  press(axisAngle([1, 0, 0], 90));                     // +Y（USB 那條長邊）朝上：拿反了
  check(r.calib === CALIB.NEED_UP && /拿反/.test(msgs.at(-1)), `USB 那邊朝上：拒絕（${msgs.at(-1)}）`);
  // 實測的拍軸會偏一點（12/22 校正量到 (0.23, -0.97, -0.03)，約 14 度）：仍然接受
  press(axisAngle([1, 0, 0], -76));
  check(r.calib === CALIB.NEED_POINT && r.rBody[1] < -0.95, `拍頭朝上偏 14 度：接受 ${fmt(r.rBody)}`);
  press(qMul(axisAngle([0, 0, 1], 90), axisAngle([0, 1, 0], 180)));   // 指向螢幕但藍色按鈕那面朝下
  check(r.calib === CALIB.NEED_POINT && /藍色按鈕那面要朝上/.test(msgs.at(-1)), `拍面朝下：拒絕（${msgs.at(-1)}）`);
  press(axisAngle([0, 0, 1], 90));
  check(r.calib === CALIB.NEED_POWER, '拍頭指向螢幕、藍色按鈕朝上：接受');

  // 瀏覽器存的舊校正：拍軸不符合約定就不用，從步驟 1 重來（力道也重量，因為舊拍軸量的力道偏低）
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const old = new RacketInput(0);
  old.uid = 'TEST';
  store.set('racket-TEST', JSON.stringify({ r: [-0.954, 0.038, -0.297], n: [-0.3, -0.08, 0.95], peak: 1500, powerModel: 'transverse' }));
  old.load();
  check(old.calib === CALIB.NEED_UP && near(old.rBody, [0, -1, 0]) && old.peakFull === null, '舊的豎握校正：不用，重新校正');
  store.set('racket-TEST', JSON.stringify({ r: [0.06, -1, 0], n: [0, 0, 1], peak: 1500, powerModel: 'transverse' }));
  old.load();
  check(old.calib === CALIB.NEED_POINT && old.peakFull === 1500, '符合約定的校正：沿用，只要重新對準螢幕');
  delete globalThis.localStorage;
}

console.log('== 畫面往前推 ==');
{
  const r = new RacketInput(0), at = (deg) => { const h = deg * Math.PI / 360; return [Math.cos(h), 0, 0, Math.sin(h)]; };
  const send = (stamp, deg, now) => r.handleLine(`Q,${stamp},${at(deg).map((x) => Math.round(x * 1e4)).join(',')},1000,1000`, now);
  send(1000, 0, 0); send(1020, 20, 20);                       // 每毫秒 1°
  const deg = (a, b) => Math.acos(Math.min(1, a.dir.reduce((s, x, k) => s + x * b.dir[k], 0))) * 180 / Math.PI;
  const base = r.racketAxes(at(20));
  check(near([deg(r.liveAxes(25), base), deg(r.liveAxes(25, 10), base)], [5, 15], 0.3), '等速轉動：多推 10 ms 就多轉 10°');
  check(deg(r.liveAxes(60, 25), base) < 45.5, '最多推 45°');
  send(1040, 20, 40);
  check(deg(r.liveAxes(45, 25), base) < 0.1, '拍子停住：不會往前飄');
}

// 雙人對戰：真的 main.js、兩塊假板子、合成的揮拍（tools/swing_twin）。會換掉瀏覽器的全域物件，所以放在最後面
{
  const { openMatch, playMatch, mirrorMatch, samplePool } = await import('../../../tools/swing_twin/duo.mjs');
  const { extractSwings, calibrate } = await import('../../../tools/swing_twin/data.mjs'), { predict } = await import('./sim.js');
  const pool = samplePool(), secs = (m, s) => { for (let k = 0; k < s * 60; k++) m.step(); }, until = (m, f, s = 30) => { for (let k = 0; k < s * 60 && !f(); k++) m.step(); return f(); };
  // 比分 3:3、玩家 server+1 發球；still：兩人都不自己發球、不回球
  const open = async (server, still = false) => {
    const m = await openMatch({ seed: 6, pool, noise: false }), g = m.g = m.page.game;
    if (still) for (const h of m.men) { h.think = () => { h.sync = m.page.now - g.time * 1000; }; h.see = () => 'none'; }
    g.score = [3, 3]; g.server = server; g.startServe(); m.lost = () => (m.page.el('lost').shown ? m.page.el('lost').text : '');
    m.serve = () => { const h = m.men[g.server]; h.swing(pool.serve[0], m.page.now + 420, m.page.now, 'serve'); };
    return m;
  };
  const off = (m, who, tell = true) => { for (const i of who) m.men[i].up = false; if (tell) m.page.status(m.boards()); };
  const on = (m, who) => { for (const i of who) { m.men[i].back = { reboot: false }; m.men[i].recover(); } m.page.status(m.boards()); };

  console.log('[雙人對戰] 換邊：同樣兩個人、同樣的揮拍，坐的位置對調');
  for (const [link, seed] of [['usb', 2], ['usb', 3], ['wifi', 1], ['wifi', 3]]) {
    const r = await mirrorMatch({ pool, link, seed, points: 5 });
    check(!r.at && r.hits > 10 && !r.odd.length, `${link}：${r.hits} 拍、${r.frames} 格，球、跑位、分數、提示都一樣${r.at ? `（第 ${r.at.f} 格開始不同：${r.at.a} / ${r.at.b}）` : ''}`);
  }

  console.log('[雙人對戰] 斷線和重新開機');
  for (const i of [0, 1]) {
    const name = `玩家 ${i + 1}`, foe = 1 - i;
    let m = await open(foe, true);
    until(m, () => m.g.players[foe].serveReady); off(m, [i]); secs(m, 0.5);
    check(m.lost().includes(name), `${name}斷線：暫停`);
    m.serve(); secs(m, 1);
    check(m.g.phase === 'serve', `暫停中對方揮拍：不會把球發出去`);
    on(m, [i]); secs(m, 1); const early = m.g.players[foe].serveReady; secs(m, 2);
    check(!m.lost() && !early && m.g.players[foe].serveReady && m.g.score.join() === '3,3', `${name}接回來：對方等一下才能發，分數不變`);

    m = await open(foe, true); until(m, () => m.g.players[foe].serveReady); m.serve(); until(m, () => m.g.phase === 'rally');
    const h = m.men[i]; h.fail(0.8, true); secs(m, 1.5);
    check(m.page.rackets[i].calib === CALIB.NEED_POINT && m.g.phase === 'serve' && m.g.score.join() === '3,3', `${name}打到一半按到重設鍵（0.8 秒就回來，不算斷線）：這一球不算`);
    m.serve(); secs(m, 4);
    check(m.g.phase === 'serve' && m.page.el(`cue${foe}`).text.includes('對方還沒準備好'), '還沒重新對準之前，對方不能發球，畫面說在等誰');
    m.page.press(foe ? 'Enter' : 'Space'); secs(m, 0.1);
    check(m.g.phase === 'serve' && m.page.el(`popup${foe}`).shown, '用鍵盤發球也一樣要等');

    // 球在板子重新開機、沒有資料的那段時間落地：也不算
    m = await open(foe, true); until(m, () => m.g.players[foe].serveReady); m.serve(); until(m, () => m.g.phase === 'rally');
    const land = predict([...m.g.shuttle.p], [...m.g.shuttle.v]).t; secs(m, land - 0.4); m.men[i].fail(0.8, true); const got = until(m, () => m.g.phase === 'point', 2); secs(m, 1);
    check(got && m.g.phase === 'serve' && m.g.score.join() === '3,3', `重新開機的 0.8 秒裡${name}那邊的球落地：已經判的分數退回去`);

    // 兩支一起斷，之後球才落地：輸的是誰都不算
    m = await open(foe, true); until(m, () => m.g.players[foe].serveReady); m.serve(); until(m, () => m.g.phase === 'rally'); secs(m, 0.6);
    off(m, [0, 1], false); let fell = false; until(m, () => (fell ||= m.g.phase === 'point', !!m.lost()), 5); secs(m, 0.1);
    check(m.lost().includes('玩家 1、玩家 2') && m.g.score.join() === '3,3', `兩支一起斷、${name}沒接到（球${fell ? '在斷線之後落地' : '還在飛'}）：這一分不算，畫面說兩支都斷了`);
    m.page.press(i ? 'Enter' : 'Space'); on(m, [foe]); secs(m, 0.3);
    check(m.page.rackets[i].keyboard && !m.page.rackets[foe].keyboard && !m.lost(), `${name}按鍵改用鍵盤、另一支接回來：繼續比賽`);
  }
  const m = await open(0, true); m.page.rackets[1].calib = CALIB.NEED_POINT; m.men[1].resting = true; m.men[1].beat = m.page.now; secs(m, 4);
  check(m.g.players[0].serveReady, '玩家 2 用鍵盤、沒校正的板子放在桌上待機：不用等它');

  console.log('[雙人對戰] 紀錄分析：揮拍的結果配給打的那個人');
  const { rows } = await playMatch({ pool, seed: 2, points: 5, rows: true }), all = extractSwings(rows); calibrate(all);
  for (const p of [0, 1]) {
    const uid = ['0A0A0A0A', '1B1B1B1B'][p], mine = all.filter((s) => s.uid === uid), hits = rows.filter((r) => r.k === 'hit' && r.p === p).length;
    check(hits > 3 && Math.abs(mine.filter((s) => s.outcome?.k === 'hit').length - hits) <= 1 && mine.every((s) => s.calib), `玩家 ${p + 1}：${mine.length} 下揮拍，${hits} 下打到，都對得上、都有校正`);
  }
}

console.log(failures ? `\n有 ${failures} 項失敗` : '\n全部通過');
process.exit(failures ? 1 : 0);
