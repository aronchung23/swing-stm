"""Passively observe USB heartbeats, poses and hits through a motion wake-up."""
import argparse
import csv
from pathlib import Path
import time

import serial


def observe(ser, output, seconds, trace=None):
    writer = csv.writer(output)
    writer.writerow(["elapsed_s", "uid", "fw", "sample_hz", "pose_count", "rest", "drops",
                     "max_pose_dps", "hit_count", "hit_peaks_dps", "hit_ticks_ms", "buttons"])
    start = time.monotonic()
    poses = maximum = buttons = total = 0
    hits = []
    rested = awake = False
    while time.monotonic() - start < seconds:
        fields = ser.readline().strip().decode("ascii", "replace").split(",")
        if trace is not None and fields[0] in ("Q", "G", "H", "B") and all(
                x.lstrip("-").isdigit() for x in fields[1:]):
            print(",".join(fields), file=trace, flush=fields[0]=="H")
        if fields[0] == "Q" and len(fields) == 8:
            poses += 1
            maximum = max(maximum, int(fields[6]))
            if rested:
                awake = True
        elif fields[0] == "H" and len(fields) == 11:
            hits.append((fields[1], fields[2]))
            total += 1
        elif fields[0] == "B":
            buttons += 1
        elif fields[0] == "I" and len(fields) == 10:
            rest = int(fields[9]) & 1
            row = [round(time.monotonic()-start, 2), fields[1], fields[2], fields[4],
                   poses, rest, fields[5], maximum, len(hits), " ".join(p for _, p in hits),
                   " ".join(t for t, _ in hits), buttons]
            writer.writerow(row)
            output.flush()
            print(*row, flush=True)
            if rest and not poses and int(fields[4]) == 0:
                if awake:
                    break
                if not rested:
                    print("已待機，請輕晃喚醒，等一秒再空揮三次，最後放回桌上。", flush=True)
                rested = True
            poses = maximum = buttons = 0
            hits.clear()
    print(f"待機 {rested}，恢復姿態 {awake}，全程揮拍事件 {total}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("port")
    ap.add_argument("output", type=Path)
    ap.add_argument("--seconds", type=int, default=240)
    ap.add_argument("--trace", type=Path, help="Optional Q/G/H/B records for peak time and direction")
    args = ap.parse_args()
    with serial.Serial(args.port, 460800, timeout=.2) as ser, args.output.open("x", newline="") as out:
        if args.trace:
            with args.trace.open("x", encoding="ascii") as trace:
                observe(ser, out, args.seconds, trace)
        else:
            observe(ser, out, args.seconds)
