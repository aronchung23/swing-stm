/* 用唯讀 j 探針走取樣、DSP、板端傳送、bridge 與真正的遊戲 render。
 * 每個區間使用當地的單調時鐘，不合計不同時鐘的時間戳。 */
export function setupTiming(rackets, link) {
  const panel = document.getElementById('timing');
  const button = document.getElementById('runTiming');
  const raw = document.getElementById('timingRaw');
  const state = document.getElementById('timingState');
  const table = document.getElementById('timingTable');
  const stages = [['取樣至 DSP', 'sampleUs'], ['DSP 工作（含 DTW）', 'dspUs'], ['其中 DTW', 'dtwUs'],
    ['板端診斷包等候傳送', 'txUs'], ['橋接收到至送出', 'bridgeUs'], ['網頁收到至提交畫面', 'renderUs'],
    ['橋接至球拍往返（含板上處理）','rttUs']];
  const count = 100;
  let boards = [], attempts = 0, timer = null, deadline = 0;
  panel.hidden = false;
  function display() {
    const cell = (rows, key) => {
      const vals = rows.map(r => r[key]).filter(Number.isFinite).sort((a,b) => a-b);
      if (!vals.length) return '—';
      return [0.5,0.99].map(p => (vals[Math.ceil(p*vals.length)-1]/1000).toFixed(3)).join(' / ');
    };
    table.innerHTML = '<table><tr><th>毫秒 · P50 / P99</th>' + boards.map(b =>
      `<th>玩家 ${b.i+1} · ${b.port === 'Wi-Fi' ? 'USB → Wi-Fi' : b.port === 'BLE' ? 'BLE' : 'USB'}（${b.rows.length}/${attempts}）</th>`).join('') +
      '</tr>' + stages.map(([label,key]) => `<tr><th>${label}</th>${boards.map(b => '<td>'+cell(b.rows,key)+'</td>').join('')}</tr>`).join('') + '</table>';
  }
  function stop(message) {
    clearInterval(timer); timer = null;
    for (const b of boards) if (raw.checked && b.port !== 'BLE') link.send(b.i,'R');
    state.textContent = message;
    button.disabled = raw.disabled = false;
    display();
  }
  button.onclick = () => {
    if (rackets.some(r => r.connected && r.port === 'Wi-Fi' && !r.wifi?.control)) { state.textContent = '請接上 USB 並使用雙板 Wi-Fi 啟動檔，才能送出探針。'; return; }
    if (raw.checked && rackets.some(r => r.connected && r.wifi && !r.info?.rawWifi)) { state.textContent = 'Wi-Fi 波形請用 --raw 啟動，或取消勾選。'; return; }
    boards = rackets.flatMap((r,i) => r.connected && r.uid && r.info?.fw >= 6 ?
      [{ i, uid:r.uid, port:r.port, rows:[], pending:[] }] : []);
    if (!boards.length) { table.textContent = ''; state.textContent = '等候任一塊 v6 球拍連線'; return; }
    attempts = 0;
    button.disabled = raw.disabled = true;
    state.textContent = '量測中，請保持此分頁在前景並只開一個量測視窗。';
    for (const b of boards) if (raw.checked && b.port !== 'BLE') link.send(b.i,'r');
    display();
    timer = setInterval(() => {
      if (!link.connected || boards.some(b => {
        const r = rackets[b.i]; return !r.connected || r.uid !== b.uid || r.port !== b.port;
      })) { stop('連線已變更，本輪提前結束'); return; }
      if (document.hidden) { stop('分頁已切到背景，本輪提前結束'); return; }
      if (attempts === count) {
        if (boards.every(b => b.rows.length === count) || performance.now() >= deadline)
          stop('量測完成。分母為發送次數，統計只包含有回報的樣本。');
        return;
      }
      attempts++;
      for (const b of boards) link.send(b.i,'probe');
      deadline = performance.now()+2000;
      if (attempts%10 === 0) display();
    },100);
  };
  return {
    receive(i, row) {
      const b = boards.find(b => b.i === i);
      if (timer && b && row.rttUs !== null && b.rows.length+b.pending.length < attempts) b.pending.push(row);
    },
    rendered(now) {
      if (!timer) return;
      for (const b of boards) for (const row of b.pending.splice(0))
        b.rows.push({ ...row, renderUs: (now-row.received)*1000 });
    },
  };
}
