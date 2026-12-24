"""雙板 USB 排程回歸。每 80 ms 寫入六個相異的唯讀探針；可用 --width 15 測超載。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
import time

import serial
from monitor import BAUD, find_ports


def test_port(port, width, rounds):
    good = in_order = matched = unexpected = 0
    age_us, raw_times, status = [], [], []
    fw = None
    with serial.Serial(port, BAUD, timeout=0.004) as ser:
        tail = b""

        def read_until(end):
            nonlocal tail
            while time.perf_counter() < end:
                tail += ser.read(ser.in_waiting or 1)
                *lines, tail = tail.split(b"\n")
                for line in lines:
                    yield line.rstrip(b"\r").split(b",")

        def sample_status():
            ser.write(b"s")
            for f in read_until(time.perf_counter() + .12):
                if f[0] == b"S" and len(f) == 4:
                    status.append(tuple(map(int, f[2:])))

        ser.write(b"r")
        try:
            for f in read_until(time.perf_counter() + 1.1):
                if f[0] == b"I" and len(f) >= 3:
                    fw = int(f[2])
            sample_status()
            for n in range(rounds):
                tags = bytes(33 + (n * 7 + k) % 15 for k in range(width))
                replies = []
                ser.write(tags)
                for f in read_until(time.perf_counter() + .08):
                    if f[0] == b"L" and len(f) == 11:
                        replies.append(int(f[2]))
                        age_us.append((int(f[3]) & 65535) + ((int(f[4]) & 65535) << 16))
                    elif f[0] == b"R" and len(f) == 12:
                        raw_times.append(int(f[1]))
                accepted = set(tags).intersection(replies)
                matched += len(accepted)
                unexpected += len(replies) - len(accepted)
                good += replies == list(tags)
                in_order += replies == [k for k in tags if k in accepted]
            sample_status()
        finally:
            ser.write(b"R")
    gaps = [b - a for a, b in zip(raw_times, raw_times[1:]) if b >= a]
    return dict(port=port, fw=fw, requested=rounds*width, matched=matched, complete_batches=good,
                ordered_batches=in_order, unexpected=unexpected, batches=rounds,
                sample_to_dsp_p99_us=sorted(age_us)[math.ceil(len(age_us)*.99)-1] if age_us else None,
                raw_max_gap_ms=max(gaps, default=None),
                cmd_dropped=status[-1][0]-status[0][0] if len(status)==2 else None,
                samples_dropped=status[-1][1]-status[0][1] if len(status)==2 else None)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--width", type=int, choices=range(1, 16), default=6)
    ap.add_argument("--rounds", type=int, default=100)
    args = ap.parse_args()
    ports = find_ports()
    if not ports or args.rounds < 1:
        ap.error("需要 ST-Link 序列埠與正整數輪數")
    with ThreadPoolExecutor(len(ports)) as pool:
        runs = [pool.submit(test_port, p, args.width, args.rounds) for p in ports]
        rows = [r.result() for r in runs]
    print(json.dumps(rows, ensure_ascii=False, indent=2))
    if any(r['raw_max_gap_ms'] is None or r['fw'] is None or
           (r['fw'] >= 7 and r['cmd_dropped'] is None) or
           r['unexpected'] or r['ordered_batches'] != args.rounds or
           r['matched'] + (r['cmd_dropped'] or 0) != r['requested'] or
           (args.width <= 8 and r['matched'] != r['requested']) or r['samples_dropped'] for r in rows):
        raise SystemExit(1)
