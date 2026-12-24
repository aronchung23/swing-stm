"""藍牙和 Wi-Fi 用同一把尺量：板子把同一筆姿態（Q）同時從 USB 和無線送出，比兩邊到達電腦的時間差。

  python tools/link_compare.py wifi --port COM5       板子燒 Wi-Fi 版（tools\\flash.ps1）
  python tools/link_compare.py ble  --port COM5       板子燒藍牙版（tools\\flash.ps1 -Ble）
  python tools/link_compare.py summary                把量過的每一輪做成對照表

量之前先關掉 bridge.py（它會占用序列埠和 UDP 8767），板子插著 USB，兩種無線放同一個位置。
一輪約 50 秒：連線 + 等 3 秒穩定 + 量 40 秒。結果存在 docs/link-rounds（或 --out），一輪一個 CSV。

量到的是「無線比 USB 慢多少」。USB 自己約 1～2 ms，所以真正的單程延遲再加 1～2 ms；兩種無線加的一樣，可以直接比。
Wi-Fi 封包有板子的時間，用時間配對；藍牙通知只有 20 位元組、沒有時間，改用內容（四元數、角速度、加速度）依順序配對。
"""
import argparse
import asyncio
import csv
import json
import math
import socket
import struct
import sys
import threading
import time
from datetime import datetime
from difflib import SequenceMatcher
from pathlib import Path

UDP_PORT = 8767
BLE_TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"     # 板子 -> 電腦 (notify)，跟 bridge.py 一樣
SETTLE = 3.0            # 藍牙連上 1 秒後才會談好連線間隔，兩種都丟掉前 3 秒
ROOT = Path(__file__).resolve().parent.parent


# ---------------- 收資料 ----------------
class Usb(threading.Thread):
    """序列埠的每一行都記下到達時間。"""
    def __init__(self, port):
        super().__init__(daemon=True)
        import serial
        self.ser = serial.Serial(port, 460800, timeout=.05, write_timeout=.5)
        self.ser.reset_input_buffer()
        self.lines, self.running = [], True
        self.start()

    def run(self):
        tail = b""
        while self.running:
            data = self.ser.read(self.ser.in_waiting or 1)
            now = time.perf_counter() * 1000
            if data:
                *whole, tail = (tail + data).split(b"\n")
                self.lines += [(now, w.decode("ascii", "replace").strip()) for w in whole]

    def send(self, command):
        self.ser.write(command.encode("ascii"))

    def board(self):
        """心跳 I,<uid>,<韌體>,… 每秒一次。"""
        end = time.monotonic() + 4
        while time.monotonic() < end:
            for _, line in list(self.lines):
                f = line.split(",")
                if f[0] == "I" and len(f) >= 9:
                    return f[1], int(f[2])
            time.sleep(.05)
        raise SystemExit("USB 沒有收到心跳：確認埠號、板子有通電、bridge.py 已經關掉")

    def radio(self):
        """燒的是哪一版：m 指令會列出執行緒，Wi-Fi 版有 wifi，藍牙版有 ble。韌體 23 以前沒有 m，回傳 None。"""
        begin = len(self.lines)
        self.send("m")
        end = time.monotonic() + 1
        while time.monotonic() < end:
            names = {line.split(",")[1] for _, line in self.lines[begin:] if line.startswith("M,") and "," in line[2:]}
            if "end" in names:
                return "wifi" if "wifi" in names else "ble" if "ble" in names else None
            time.sleep(.02)
        return None

    def close(self):
        self.running = False
        self.join(1)
        self.ser.close()


def hotspot_help(uid):
    """手機熱點上，電腦收不到球拍的廣播，要電腦先開口。用遊戲的 wifi_reach.py；沒有這個檔就跳過。"""
    sys.path.insert(0, str(ROOT / "pc"))
    sys.dont_write_bytecode = True                  # 不在專案資料夾留下快取檔
    try:
        from wifi_reach import Reach
        helper = Reach(UDP_PORT, lambda: (uid,), lambda u: u == uid)
    except (ImportError, TypeError):
        return lambda *_: None
    helper.start()
    return helper.hear


class Wifi(threading.Thread):
    """收 UDP。板子（韌體 25 起）會先問「遊戲在這台電腦嗎」，回答了它才開始送。"""
    def __init__(self, uid):
        super().__init__(daemon=True)
        self.uid = uid.encode()
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
        try:
            self.sock.bind(("0.0.0.0", UDP_PORT))
        except OSError:
            raise SystemExit(f"UDP {UDP_PORT} 被占用：請先關掉 bridge.py")
        self.sock.settimeout(.2)
        self.hear = hotspot_help(uid)
        self.packets, self.running = [], True
        self.start()

    def run(self):
        while self.running:
            try:
                data, addr = self.sock.recvfrom(2048)
            except socket.timeout:
                continue
            except OSError:
                break
            now = time.perf_counter() * 1000
            if data[3:11] != self.uid:
                continue
            self.hear(self.uid.decode(), addr[0])
            if data[:2] == b"W?":
                self.sock.sendto(b"W!" + data[2:], addr)
            elif data[:2] == b"W2":
                self.packets.append((now, data))

    def close(self):
        self.running = False
        self.join(1)
        self.sock.close()


def measure_wifi(usb, uid, seconds):
    link = Wifi(uid)
    try:
        begin = time.monotonic()
        while not link.packets:
            if time.monotonic() - begin > 40:
                raise SystemExit("40 秒沒收到 Wi-Fi 封包：板子要先設定過這個網路；按一次板子的重設鍵再試")
            time.sleep(.02)
        found = time.monotonic() - begin
        print(f"收到第一包（{found:.1f} 秒），開始量 {seconds} 秒…", flush=True)
        time.sleep(SETTLE)
        start = time.perf_counter() * 1000
        usb.send("m")
        time.sleep(seconds)
        usb.send("m")
        stop = time.perf_counter() * 1000
        time.sleep(1)
    finally:
        link.close()
    return start, stop, found, link.packets


async def measure_ble(usb, uid, seconds):
    from bleak import BleakClient, BleakScanner
    name, notes = f"Racket-{uid}", []
    begin = time.monotonic()
    device = await BleakScanner.find_device_by_filter(lambda d, ad: name in (ad.local_name, d.name), timeout=20)
    if device is None:
        raise SystemExit(f"掃不到 {name}：確認燒的是藍牙版、電腦的藍牙有開")
    async with BleakClient(device, timeout=20) as client:
        await client.start_notify(BLE_TX_UUID, lambda _c, data: notes.append((time.perf_counter()*1000, bytes(data))))
        while not notes:
            if time.monotonic() - begin > 45:
                raise SystemExit("連上了但沒收到通知")
            await asyncio.sleep(.02)
        found = time.monotonic() - begin
        print(f"掃描、連線到第一筆資料 {found:.1f} 秒，開始量 {seconds} 秒…", flush=True)
        await asyncio.sleep(SETTLE)
        start = time.perf_counter() * 1000
        usb.send("m")
        await asyncio.sleep(seconds)
        usb.send("m")
        stop = time.perf_counter() * 1000
        await asyncio.sleep(1)
        if not client.is_connected:
            raise SystemExit("量到一半藍牙斷線了，這一輪不算")
    return start, stop, found, notes


# ---------------- 配對 ----------------
def usb_poses(lines):
    """[(到達時間, 板子時間, 六個數字)]"""
    poses = []
    for t, line in lines:
        f = line.split(",")
        if f[0] == "Q" and len(f) == 8:
            try:
                poses.append((t, int(f[1]), tuple(map(int, f[2:]))))
            except ValueError:
                pass
    return poses


def wifi_poses(packets):
    """依到達順序攤開。回傳 [(到達時間, 板子時間, 六個數字, 是不是備份補回來的)] 和 [(到達時間, 序號)]。"""
    poses, arrivals, last = [], [], None
    for t, data in packets:
        head, *lines = data.decode("ascii", "replace").splitlines()
        _, _, seq, _, _, copies = head.split(",")       # W2,<uid>,<序號>,<板子丟棄>,<板子時間>,<備份行數>
        seq, copies = int(seq), int(copies)
        step = 1 if last is None else (seq - last) & 0xffffffff
        if not 0 < step < 0x80000000:
            continue                                # 重複或遲到的舊封包
        last = seq
        arrivals.append((t, seq))
        fresh = len(lines) - copies
        for k, line in enumerate(lines):
            backup = k >= fresh
            if line.startswith("Q,") and (not backup or step > 1):
                f = list(map(int, line.split(",")[1:]))
                poses.append((t, f[0], tuple(f[1:]), backup))
    return poses, arrivals


def ble_poses(notes):
    return [(t, None, struct.unpack("<6h", data[1:]), False) for t, data in notes if data[:1] == b"Q" and len(data) == 13]


def pair_by_time(usb, radio):
    first = {}
    for t, stamp, _, backup in radio:
        first.setdefault(stamp, (t, backup))
    return [first.get(stamp) for _, stamp, _ in usb]


def pair_by_content(usb, radio):
    """無線收到的是 USB 那一串的子序列（藍牙不會亂序，只可能少幾筆），所以找兩串最長的共同片段來對齊。"""
    found = [None] * len(usb)
    same = SequenceMatcher(None, [p[2] for p in usb], [p[2] for p in radio], autojunk=False)
    for a, b, size in same.get_matching_blocks():
        for k in range(size):
            t, _, _, backup = radio[b+k]
            if -20 < t - usb[a+k][0] < 2000:
                found[a+k] = (t, backup)
    return found


# ---------------- 統計 ----------------
def pct(values, p):
    v = sorted(values)
    return v[max(0, math.ceil(p * len(v)) - 1)] if v else float("nan")


def stats(delays, total):
    return {"n": len(delays), "p50": pct(delays, .5), "p90": pct(delays, .9), "p95": pct(delays, .95),
            "p99": pct(delays, .99), "max": max(delays, default=float("nan")),
            "over20": 100 * sum(d > 20 for d in delays) / max(1, len(delays)),
            "over50": 100 * sum(d > 50 for d in delays) / max(1, len(delays)),
            "missing": 100 * (1 - len(delays) / max(1, total))}


def usb_jitter(poses):
    """USB 這把尺自己抖多少：到達時間對板子時間做直線擬合，看剩下的起伏（板子時間只有 1 ms 解析度）。"""
    n = len(poses)
    mx, my = sum(p[1] for p in poses) / n, sum(p[0] for p in poses) / n
    slope = sum((p[1]-mx) * (p[0]-my) for p in poses) / sum((p[1]-mx) ** 2 for p in poses)
    rest = [p[0] - my - slope * (p[1]-mx) for p in poses]
    base = pct(rest, .01)
    return pct(rest, .5) - base, pct(rest, .99) - base


def board_load(lines, start, stop):
    """m 指令回報的累計時間，頭尾各讀一次相減：CPU 忙碌 %、無線執行緒 %。"""
    rounds, current = [], {}
    for t, line in lines:
        f = line.split(",")
        if f[0] == "M" and start - 5 <= t <= stop + 900:
            if f[1] == "end" and len(f) == 4:
                current["now"], current["slept"] = int(f[2]), int(f[3])
                rounds.append(current)
                current = {}
            elif len(f) == 5:
                current[f[1]] = int(f[3])
    if len(rounds) < 2:
        return None, None
    a, b = rounds[0], rounds[-1]
    span = (b["now"] - a["now"]) & 0xffffffff
    used = lambda key: 100 * ((b[key] - a[key]) & 0xffffffff) / span
    radio = next((k for k in ("wifi", "ble") if k in a and k in b), None)
    return 100 - used("slept"), used(radio) if radio else None


def analyse(kind, lines, received, start, stop):
    """回傳 (摘要, 每筆姿態的列)。"""
    usb = usb_poses(lines)
    radio, arrivals = wifi_poses(received) if kind == "wifi" else (ble_poses(received), [])
    pairs = (pair_by_time if kind == "wifi" else pair_by_content)(usb, radio)
    rows = [(stamp, t, hit[0] if hit else None, bool(hit and hit[1]))
            for (t, stamp, _), hit in zip(usb, pairs) if start <= t < stop]
    if len(rows) < 100:
        raise SystemExit(f"這段時間 USB 只有 {len(rows)} 筆姿態，量不出來")
    delays = [r - u for _, u, r, _ in rows if r is not None]
    seen = sorted(r for *_, r, _ in rows if r is not None)
    gaps = [b - a for a, b in zip(seen, seen[1:]) if b > a]
    seconds = (stop - start) / 1000
    out = stats(delays, len(rows)) | {"poses_per_s": len(rows) / seconds, "gap50": pct(gaps, .5),
                                      "gap99": pct(gaps, .99), "gapmax": max(gaps, default=float("nan"))}
    out["usb_jitter50"], out["usb_jitter99"] = usb_jitter([p for p in usb if start <= p[0] < stop])
    out["cpu"], out["radio_cpu"] = board_load(lines, start, stop)
    beats = [line.split(",") for t, line in lines if start <= t < stop and line.startswith("I,")]
    if kind == "ble":
        out["interval_ms"] = sorted({int(f[7]) * 1.25 for f in beats if len(f) >= 9 and int(f[7])})
    else:
        seqs = [s for t, s in arrivals if start <= t < stop]
        span = (seqs[-1] - seqs[0]) % 2**32 + 1 if seqs else 0
        out["packets"], out["lost_raw"] = len(seqs), span - len(seqs)
        out["rescued"] = sum(b for *_, b in rows)
    return out, rows


def describe(kind, uid, fw, m):
    name = "Wi-Fi" if kind == "wifi" else "藍牙"
    print(f"\n{name}（{uid}，韌體 {fw}），{m['n']} 筆姿態，每秒 {m['poses_per_s']:.1f} 筆")
    print(f"  比 USB 慢：中位 {m['p50']:.1f}，P90 {m['p90']:.1f}，P95 {m['p95']:.1f}，P99 {m['p99']:.1f}，最大 {m['max']:.1f} ms；"
          f"超過 20 ms 的 {m['over20']:.1f}%，超過 50 ms 的 {m['over50']:.1f}%")
    print(f"  最後還是沒收到的姿態 {m['missing']:.2f}%；兩筆姿態到達的間隔：中位 {m['gap50']:.0f}，P99 {m['gap99']:.0f}，最大 {m['gapmax']:.0f} ms")
    if kind == "wifi":
        print(f"  封包 {m['packets']}，原始掉包 {m['lost_raw']}（{100*m['lost_raw']/max(1, m['packets']+m['lost_raw']):.2f}%），"
              f"從下一包的備份補回 {m['rescued']} 筆姿態")
    else:
        print(f"  連線間隔 {'、'.join(f'{x:g}' for x in m['interval_ms']) or '?'} ms")
    if m["cpu"] is not None:
        print(f"  CPU 忙碌 {m['cpu']:.1f}%" + (f"，其中無線執行緒 {m['radio_cpu']:.1f}%" if m["radio_cpu"] is not None else ""))
    print(f"  USB 自己的抖動：中位 {m['usb_jitter50']:.1f}，P99 {m['usb_jitter99']:.1f} ms（這把尺的誤差）")


# ---------------- 存檔與對照表 ----------------
def save(folder, kind, uid, fw, found, m, rows, note):
    folder.mkdir(parents=True, exist_ok=True)
    now = datetime.now()
    path = folder / f"{kind}-{now:%m%d-%H%M%S}.csv"
    meta = {"radio": kind, "uid": uid, "fw": fw, "when": f"{now:%Y-%m-%d %H:%M:%S}", "connect_s": round(found, 2), "note": note,
            **{k: round(v, 3) if isinstance(v, float) else v for k, v in m.items()}}
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write("# " + json.dumps(meta, ensure_ascii=False) + "\n")
        w = csv.writer(f)
        w.writerow(["board_ms", "usb_ms", "radio_ms", "delay_ms", "from_backup"])
        for stamp, u, r, backup in rows:
            w.writerow([stamp, f"{u:.3f}", "" if r is None else f"{r:.3f}", "" if r is None else f"{r-u:.3f}", int(backup)])
    print(f"  已存到 {path}")


def summary(folder):
    head = "| 輪次 | 無線 | 筆數 | 中位 | P90 | P95 | P99 | 最大 | >20 ms | >50 ms | 沒收到 | CPU 忙碌 | 備註 |"
    print("單位 ms；都是「比 USB 慢多少」\n" + head + "\n" + "|---" * (head.count("|")-1) + "|")
    pool = {}
    for path in sorted(folder.glob("*.csv"), key=lambda p: p.stem.split("-", 1)[1]):
        with open(path, encoding="utf-8", newline="") as f:
            meta = json.loads(f.readline()[2:])
            delays = [float(r["delay_ms"]) if r["delay_ms"] else None for r in csv.DictReader(f)]
        kind = meta["radio"]
        note = (f"原始掉包 {100*meta['lost_raw']/max(1, meta['packets']+meta['lost_raw']):.2f}%" if kind == "wifi"
                else f"連線間隔 {'、'.join(f'{x:g}' for x in meta['interval_ms'])} ms") + f"，{meta['connect_s']:.1f} 秒連上"
        pool.setdefault((kind, meta["note"]), []).append((delays, meta["cpu"]))
        row(path.stem, kind, delays, meta["cpu"], note + (f"，{meta['note']}" if meta["note"] else ""))
    for (kind, note), rounds in pool.items():
        loads = [c for _, c in rounds if c is not None]
        row(f"**{len(rounds)} 輪合計**", kind, sum((d for d, _ in rounds), []), sum(loads)/len(loads) if loads else None, note)
    if not pool:
        print("還沒有資料")


def row(label, kind, delays, cpu, note):
    s = stats([d for d in delays if d is not None], len(delays))
    print(f"| {label} | {'Wi-Fi' if kind == 'wifi' else '藍牙'} | {s['n']} | {s['p50']:.1f} | {s['p90']:.1f} | {s['p95']:.1f} | "
          f"{s['p99']:.1f} | {s['max']:.1f} | {s['over20']:.1f}% | {s['over50']:.1f}% | {s['missing']:.2f}% | "
          f"{'' if cpu is None else f'{cpu:.1f}%'} | {note} |")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", choices=["wifi", "ble", "summary"])
    ap.add_argument("--port", default="COM5")
    ap.add_argument("--seconds", type=int, default=40)
    ap.add_argument("--note", default="", help="環境，例如「熱點」「家裡路由器」；對照表依它分開合計")
    ap.add_argument("--out", type=Path, default=ROOT / "docs" / "link-rounds")
    args = ap.parse_args()
    if args.mode == "summary":
        return summary(args.out)

    usb = Usb(args.port)
    try:
        uid, fw = usb.board()
        built = usb.radio()
        if built and built != args.mode:
            raise SystemExit(f"板子現在燒的是 {built} 版（韌體 {fw}），跟要量的 {args.mode} 對不上，請先燒對的版本")
        print(f"{args.port} 是 {uid}，韌體 {fw}")
        usb.send("F")                               # 量的時候不要自動休息
        try:
            measured = (measure_wifi(usb, uid, args.seconds) if args.mode == "wifi"
                        else asyncio.run(measure_ble(usb, uid, args.seconds)))
        finally:
            usb.send("f")
            time.sleep(.2)
    finally:
        usb.close()
    start, stop, found, received = measured
    m, rows = analyse(args.mode, usb.lines, received, start, stop)
    describe(args.mode, uid, fw, m)
    save(args.out, args.mode, uid, fw, found, m, rows, args.note)


if __name__ == "__main__":
    main()
