"""量省電：邊打球邊記下兩支球拍的 CPU 忙碌比例，再配上電表的讀數。

  1. 先開遊戲（start.bat），球拍連上（黃燈一直亮）
  2. 另外開一個視窗：.\\tools\\python.cmd tools\\measure_power.py
  3. 前 1 分鐘照常揮拍；之後把球拍平放在桌上，手放開，等到結束

板子每秒用 Wi-Fi 回報一次自己的 CPU 忙碌比例（100% 減睡眠時間），這支程式只聽，不送任何指令。
每一秒自動分成三種狀態：揮拍（那一秒最快超過 350 度/秒）、拿著（在取樣，沒有揮）、待機（取樣已停）。

電流板子自己量不到，要接電表，做法照 ST 的手冊（UM2153 第 8.7 節，接法圖在 docs/量電流接法.png）：
  JP5 拔掉、電表串進去 = 只量 CPU 晶片；JP4 拔掉、電表串進去 = 量整塊板子（含 Wi-Fi）
  .\\tools\\python.cmd tools\\measure_power.py --meter
板子平放不要動。程式會自己切換「工作」和「待機」，照著提示把電表的數字打進來就好。

沒有電表時印出的「核心電流」是推算的：手冊的電流 × 量到的時間比例（ST 的耗電計算器也這樣算）。
"""
import argparse
import asyncio
import csv
import json
import statistics
import sys
import time
from datetime import datetime
from pathlib import Path

STATES = ("揮拍", "拿著", "待機")
SWING_DPS = 350
RUN_MA, SLEEP_MA = 10.2, 2.96       # STM32L475 資料表 DS10969 表 27、表 33：80 MHz、25 度、周邊全關的典型值
ROOT = Path(__file__).resolve().parent.parent


def core_ma(busy):
    """推算 CPU 核心的平均電流：忙碌的時間用全速電流，其他時間用睡眠電流。busy 是百分比。"""
    return (busy * RUN_MA + (100 - busy) * SLEEP_MA) / 100


class Recorder:
    """把遊戲轉來的每一行整理成一秒一列。"""
    def __init__(self):
        self.rows = []
        self.fastest = {}

    def feed(self, text, now):
        seat, _, line = text.partition("|")
        f = line.split(",")
        if seat not in ("0", "1", "2", "3", "4"):
            return None
        if f[0] == "Q" and len(f) >= 8:
            self.fastest[seat] = max(self.fastest.get(seat, 0), int(f[6]))
        elif f[0] == "I" and len(f) >= 10 and int(f[2]) >= 24:      # 韌體 24 起才有忙碌比例
            state = "待機" if int(f[9]) & 1 else "揮拍" if self.fastest.pop(seat, 0) >= SWING_DPS else "拿著"
            self.fastest[seat] = 0
            row = (round(now, 1), f[1], int(f[2]), state, int(f[4]), int(f[7]) / 10)
            self.rows.append(row)
            return row
        return None

    def summary(self):
        out = []
        for uid in sorted({r[1] for r in self.rows}):
            for state in STATES:
                busy = [r[5] for r in self.rows if r[1] == uid and r[3] == state]
                if busy:
                    out.append((uid, state, len(busy), statistics.mean(busy), min(busy), max(busy)))
        return out


async def listen(url, seconds, rec):
    import aiohttp
    async with aiohttp.ClientSession() as http, http.ws_connect(url) as ws:
        start = time.monotonic()
        while (left := seconds - (time.monotonic() - start)) > 0:
            try:
                msg = await ws.receive(timeout=left)
            except asyncio.TimeoutError:
                break
            if msg.type != aiohttp.WSMsgType.TEXT:
                print("遊戲關掉了，先用已經量到的。")
                break
            for text in msg.data.splitlines():
                row = rec.feed(text, time.monotonic() - start)
                if row:
                    print(f"{row[0]:6.0f} 秒  {row[1]}  {row[3]}  取樣 {row[4]:3d} Hz  CPU 忙碌 {row[5]:4.1f}%", flush=True)


async def meter(url, seat, rec, say=print, question=None, seconds=10, limit=60):
    """電表模式：程式切換板子的狀態，人只要抄電表。回傳 [(狀態, 平均忙碌 %, 讀數 mA 或 None)]。"""
    import aiohttp
    question = question or ask
    boards, out = {}, []
    async with aiohttp.ClientSession() as http, http.ws_connect(url) as ws:
        start = time.monotonic()

        async def read():
            async for msg in ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    break
                for text in msg.data.splitlines():
                    row = rec.feed(text, time.monotonic() - start)
                    if row:
                        boards[text[0]] = row
                    elif text.startswith('{"type": "status"'):
                        for b in json.loads(text)["boards"]:
                            if b.get("open") and str(b.get("port", "")).startswith("COM"):
                                wired.add(str(b["idx"]))

        wired = set()
        reader = asyncio.create_task(read())
        try:
            await asyncio.sleep(3)
            if seat is None:
                seat = min(wired & set(boards) or set(boards), default=None)
            if seat not in boards:
                say("找不到要量的板子。先開 start.bat，看黃燈是不是一直亮。")
                return out
            say(f"量第 {int(seat) + 1} 支（{boards[seat][1]}），平放在桌上不要碰。")
            for state, command in (("拿著", "F"), ("待機", "f")):
                await ws.send_str(f"{seat}|{command}")
                say("\n讓板子保持工作…" if command == "F" else "\n讓板子進待機，大約要 20 秒…")
                until = time.monotonic() + limit
                since = len(rec.rows)
                while time.monotonic() < until:                 # 連續 seconds 秒都是這個狀態才算穩定（剛切換的那一秒不算）
                    await asyncio.sleep(0.2)
                    mine = [r for r in rec.rows[since:] if r[1] == boards[seat][1]]
                    if len(mine) > seconds and all((r[3] == "待機") == (state == "待機") for r in mine[-seconds - 1:]):
                        break
                else:
                    say("一分鐘內沒有進到這個狀態，跳過。板子有沒有放平、有沒有被碰到？")
                    continue
                busy = statistics.mean(r[5] for r in mine[-seconds:])
                say(f"CPU 忙碌 {busy:.1f}%，推算核心電流 {core_ma(busy):.2f} mA")
                value = await asyncio.to_thread(question, f"現在電表顯示幾 mA？（{'工作中' if command == 'F' else '待機'}，沒有就按 Enter）")
                out.append((state, busy, value))
        finally:
            if seat is not None and not ws.closed:
                await ws.send_str(f"{seat}|f")                   # 一定要恢復自動待機
            reader.cancel()
    return out


def ask(question):
    if not sys.stdin.isatty():
        return None
    try:
        return float(input(question).strip())
    except (ValueError, EOFError):
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seconds", type=int, default=150)
    ap.add_argument("--url", default="ws://localhost:8765/ws")
    ap.add_argument("--out", default=str(ROOT / "docs"))
    ap.add_argument("--meter", action="store_true", help="接了電表：程式自己切換工作和待機，照提示抄數字")
    ap.add_argument("--seat", choices=("0", "1"), help="電表模式量哪一支：0 是第一支、1 是第二支。不寫就挑接電腦的那支")
    args = ap.parse_args()
    rec = Recorder()
    if args.meter:
        return run_meter(args, rec)
    print(f"開始，共 {args.seconds} 秒。前 60 秒照常揮拍，之後平放在桌上不要碰。Ctrl+C 可以提早結束。")
    try:
        asyncio.run(listen(args.url, args.seconds, rec))
    except KeyboardInterrupt:
        pass
    except OSError:
        return "連不到遊戲。先開 start.bat，網頁跳出來之後再量。"
    if not rec.rows:
        return "沒有收到球拍的資料。看黃燈是不是一直亮；要用 Wi-Fi 版韌體 24 以上。"
    print("\n球拍      狀態  秒數  CPU 忙碌（平均／最低／最高）  推算核心電流")
    for uid, state, n, mean, low, high in rec.summary():
        print(f"{uid}  {state}  {n:4d}  {mean:5.1f}%  {low:4.1f}%  {high:4.1f}%  {core_ma(mean):5.2f} mA")
    print("核心電流是推算的，不是量的。要量真的電流：加 --meter，接法看 docs/量電流接法.png")
    print(f"\n存好了：{save(args.out, rec, {})}")
    return 0


def run_meter(args, rec):
    try:
        where = input("電表接在哪裡？1 = JP5，2 = JP4，還沒接就按 Enter：").strip()
    except EOFError:
        where = ""
    where = {"1": "JP5（只有 CPU）", "2": "JP4（整塊板子）"}.get(where, "")
    try:
        got = asyncio.run(meter(args.url, args.seat, rec))
    except KeyboardInterrupt:
        return "停止了。板子已經恢復自動待機。"
    except OSError:
        return "連不到遊戲。先開 start.bat，網頁跳出來之後再量。"
    if not got:
        return 1
    print("\n狀態    CPU 忙碌   推算核心電流   電表")
    for state, busy, value in got:
        print(f"{'工作中' if state == '拿著' else '待機　'}  {busy:6.1f}%   {core_ma(busy):8.2f} mA   {'沒量' if value is None else f'{value:g} mA'}")
    amps = {state: value for state, _, value in got if value}
    if len(amps) == 2:
        print(f"待機比工作少 {amps['拿著'] - amps['待機']:.2f} mA（{100 * (1 - amps['待機'] / amps['拿著']):.1f}%）")
    print(f"\n存好了：{save(args.out, rec, amps, where)}")
    return 0


def save(folder, rec, amps, where=""):
    path = Path(folder) / f"power-cpu-{datetime.now():%m%d-%H%M}.csv"
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["秒", "球拍", "韌體", "狀態", "取樣 Hz", "CPU 忙碌 %"])
        w.writerows(rec.rows)
        for state, value in amps.items():
            w.writerow([f"電表 {where}".strip(), "", "", state, "", f"{value} mA"])
    return path


if __name__ == "__main__":
    sys.exit(main())
