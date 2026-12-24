"""
monitor.py - 讀取球拍板子的序列埠輸出，統計各種封包並檢查資料是否合理。

用法：
    python tools/monitor.py                 # 自動找所有 ST-Link COM port，聽 5 秒
    python tools/monitor.py -t 10 --raw     # 聽 10 秒並開啟原始資料串流
    python tools/monitor.py -p COM5 --dump  # 只聽 COM5 並印出每一行
"""
import argparse
import math
from concurrent.futures import ThreadPoolExecutor
import time
from collections import Counter

import serial
from serial.tools import list_ports

BAUD = 460800
STLINK_VID = 0x0483


def find_ports():
    return sorted(p.device for p in list_ports.comports() if p.vid == STLINK_VID)


class Board:
    def __init__(self, port, raw, dump):
        self.port, self.raw, self.dump = port, raw, dump
        self.counts = Counter()
        self.bad = 0
        self.uid = None
        self.info = None
        self.perf = None
        self.bias = None
        self.last_q = None
        self.qnorm_err = 0.0
        self.acc_mg = []
        self.gyro = []
        self.q_times = []
        self.hits = []
        self.buttons = []
        self.raw_rows = []
        self.gestures = []
        self.train = None
        self.tx_drops = None
        self.scheduler_drops = None

    def run(self, seconds):
        with serial.Serial(self.port, BAUD, timeout=0.2) as ser:
            ser.reset_input_buffer()
            ser.write(b"r" if self.raw else b"R")
            ser.write(b"p")
            ser.write(b"t")
            ser.write(b"d")  # v6 才有 USB 路徑的分類掉包計數
            end = time.monotonic() + seconds
            buf = b""
            first = True
            try:
                while time.monotonic() < end:
                    buf += ser.read(ser.in_waiting or 1)
                    *lines, buf = buf.split(b"\n")
                    if first and lines:
                        lines = lines[1:]          # 開埠當下那一行通常不完整，丟掉
                        first = False
                    for ln in lines:
                        self.handle(ln.decode("ascii", "replace").strip())
                if self.info and self.info["fw"] >= 6:
                    pending = {"D", "S"} if self.info["fw"] >= 7 else {"D"}
                    ser.write(b"ds" if "S" in pending else b"d")
                    deadline = time.monotonic() + .5
                    while time.monotonic() < deadline:
                        line = (buf + ser.readline()).decode("ascii", "replace").strip()
                        buf = b""
                        kind = line.partition(",")[0]
                        if kind in pending:
                            self.handle(line)
                            pending.remove(kind)
                            if not pending: break
            finally:
                ser.write(b"R")

    def handle(self, line):
        if not line:
            return
        if self.dump:
            print(f"{self.port}: {line}")
        f = line.split(",")
        kind = f[0]
        try:
            if kind == "I":
                self.uid = f[1]
                self.info = dict(fw=int(f[2]), calibrated=int(f[3]), hz=int(f[4]), dropped=int(f[5]))
            elif kind == "Q":
                t, qw, qx, qy, qz, g, a = map(int, f[1:8])
                n = math.sqrt(qw * qw + qx * qx + qy * qy + qz * qz) / 10000
                self.qnorm_err = max(self.qnorm_err, abs(n - 1))
                self.last_q = (qw / 1e4, qx / 1e4, qy / 1e4, qz / 1e4)
                self.q_times.append(t)
                self.gyro.append(g)
                self.acc_mg.append(a)
            elif kind == "H":
                self.hits.append(list(map(int, f[1:])))
            elif kind == "B":
                self.buttons.append(int(f[2]))
            elif kind == "C":
                self.bias = [int(x) / 100 for x in f[2:5]]
            elif kind == "P":
                self.perf = (int(f[2]), int(f[3]), int(f[4]))
            elif kind == "G":
                self.gestures.append(list(map(int, f[2:])))
            elif kind == "T":
                self.train = list(map(int, f[2:]))
            elif kind == "D" and len(f) == 12:
                self.tx_drops = list(map(int, f[2:]))
            elif kind == "S" and len(f) == 4:
                self.scheduler_drops = list(map(int, f[2:]))
            elif kind == "L" and len(f) == 11:
                list(map(int, f[1:]))
            elif kind == "R":
                if len(f) != 12:
                    raise ValueError("R length")
                self.raw_rows.append(list(map(int, f[1:])))
            else:
                raise ValueError("unknown")
            self.counts[kind] += 1
        except (ValueError, IndexError):
            self.bad += 1
            if not self.dump:
                print(f"{self.port}: 無法解析: {line!r}")

    def report(self, seconds):
        print(f"\n===== {self.port}  uid={self.uid} =====")
        print("封包數:", dict(self.counts), f"| 解析失敗 {self.bad}")
        if self.info:
            print(f"心跳: 韌體 v{self.info['fw']}  已校正={self.info['calibrated']}  "
                  f"實際取樣率={self.info['hz']} Hz  佇列丟失={self.info['dropped']}")
        if self.tx_drops is not None:
            print(f"USB 累積掉包（波形/姿態/辨識/揮拍/其他）："
                  f"RTOS 佇列 {self.tx_drops[:5]}，UART 環形緩衝區 {self.tx_drops[5:]}")
        if self.scheduler_drops is not None:
            print(f"DSP 輸入佇列累積拒收：命令 {self.scheduler_drops[0]}，IMU 取樣 {self.scheduler_drops[1]}")
        # 韌體先取 32 位元的微秒值再除以 1000。倒退可能是計時器回繞或重開機；
        # 跨界的間隔不納入統計，避免把它解讀成數十天的延遲。
        dts = [b - a for a, b in zip(self.q_times, self.q_times[1:]) if b >= a]
        if dts:
            rate = 1000 * len(dts) / max(sum(dts), 1)
            print(f"姿態串流: {rate:.1f} Hz，間隔 {min(dts)}~{max(dts)} ms，"
                  f"|q|-1 最大誤差 {self.qnorm_err:.4f}")
            print(f"最後姿態 q = {self.last_q}")
            print(f"加速度大小: 平均 {sum(self.acc_mg) / len(self.acc_mg):.0f} mg "
                  f"(靜止應約 1000)，角速度大小: 平均 {sum(self.gyro) / len(self.gyro):.1f} dps")
        if self.bias:
            print(f"陀螺儀零偏 (dps): {self.bias}")
        if self.perf:
            sym, q15, f32 = self.perf
            print(f"FIR 6 軸一筆: 手寫對稱 Q15 {sym} ns | CMSIS Q15 {q15} ns | CMSIS float {f32} ns  "
                  f"(手寫定點比浮點快 {f32 / max(sym, 1):.1f} 倍)")
        if self.raw_rows:
            ts = [r[0] for r in self.raw_rows]
            gaps = sorted(b - a for a, b in zip(ts, ts[1:]) if b >= a)
            print(f"原始資料: {len(ts) / seconds:.1f} 筆/秒")
            if gaps:
                p99 = gaps[math.ceil(0.99 * len(gaps)) - 1]
                print(f"原始封包的板端時間間隔: P99 {p99} ms，最大 {gaps[-1]} ms，"
                      f"間隔 ≥10 ms 有 {sum(d >= 10 for d in gaps)}/{len(gaps)} 次（時間戳解析度 1 ms）")
        for h in self.hits:
            print(f"揮拍: t={h[0]} 峰值={h[1]} dps  w=({h[2]},{h[3]},{h[4]})  acc={h[9]} mg")
        if self.train:
            t = self.train
            print(f"DTW 樣板數（高手/低手/平抽/反手）: {t[1:5]}  已存進 flash={t[5]}  "
                  f"比對一個樣板: 定點 {t[6]} us | 浮點 {t[7]} us")
        for g in self.gestures:
            print(f"DTW 辨識: 類別 {g[0]}  最近距離 {g[1]}  各類距離 {g[3:7]}  耗時 {g[7]} us")
        if self.buttons:
            print("按鈕事件:", self.buttons)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--port", action="append", help="COM port，可重複；預設自動偵測")
    ap.add_argument("-t", "--time", type=float, default=5.0)
    ap.add_argument("--raw", action="store_true", help="開啟 208Hz 原始資料串流")
    ap.add_argument("--dump", action="store_true", help="印出每一行")
    args = ap.parse_args()

    ports = args.port or find_ports()
    if not ports:
        raise SystemExit("找不到 ST-Link COM port")
    boards = [Board(p, args.raw, args.dump) for p in ports]
    failed = []
    with ThreadPoolExecutor(max_workers=len(boards)) as pool:
        jobs = [(b, pool.submit(b.run, args.time)) for b in boards]
        for b, job in jobs:
            try:
                job.result()
            except (OSError, serial.SerialException) as e:
                failed.append(f"{b.port} 無法讀取：{e}")
                continue
            b.report(args.time)
            if len(b.q_times) < 2 or b.bad or (args.raw and not b.raw_rows):
                failed.append(f"{b.port} 缺少有效資料或有封包解析錯誤")
    if failed:
        raise SystemExit("\n".join(failed))


if __name__ == "__main__":
    main()
