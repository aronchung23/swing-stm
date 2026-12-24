"""Measure the gyro/pose idle transition via USB. This does not measure current."""
import argparse
import csv
from pathlib import Path
import time

import serial


def measure(ser, output):
    writer = csv.writer(output)
    writer.writerow(["elapsed_s", "uid", "fw", "sample_hz", "pose_count", "rest", "drops",
                     "command", "wake_ms", "rtos_ms", "hal_ms", "suppressed_ticks"])
    start = time.monotonic()
    stage = "active"
    good = 0
    poses = 0
    wake_sent = None
    wake_ms = None
    counters = ["", "", ""]
    ser.reset_input_buffer()
    ser.write(b"Ft")  # keep active and restart the counter via a read-only command
    try:
        while time.monotonic()-start < 55:
            line = ser.readline().decode("ascii", "replace").strip()
            now = time.monotonic()
            if line.startswith("Q,"):
                poses += 1
                if wake_sent and wake_ms is None:
                    wake_ms = round((now-wake_sent)*1000, 1)
                continue
            f = line.split(",")
            if f[0] == "U" and len(f) == 4:
                counters = f[1:]
                continue
            if f[0] != "I":
                continue
            if len(f) < 10 or int(f[2]) < 11:
                raise RuntimeError("Power flags require v11 BLE or v12 Wi-Fi firmware")
            hz, rest = int(f[4]), int(f[9]) & 1
            active = not rest and 195 <= hz <= 220 and 46 <= poses <= 58
            ok = (rest and hz == poses == 0) if stage == "idle" else active
            good = good+1 if ok else 0
            cmd = ""
            if good >= 3:
                if stage == "active":
                    stage, good, cmd = "idle", 0, "ft"
                elif stage == "idle":
                    stage, good, cmd = "recovery", 0, "t"
                    wake_sent = time.monotonic()
                if cmd:
                    ser.write(cmd.encode())
            # U is sampled just after the preceding heartbeat.
            row = [round(now-start, 3), f[1], f[2], hz, poses, rest, f[5], cmd, wake_ms, *counters]
            counters = ["", "", ""]
            if int(f[2]) >= 17:
                ser.write(b"u")
            writer.writerow(row)
            print(*row, flush=True)
            poses = 0
            if good >= 3 and stage == "recovery" and wake_ms is not None:
                print(f"PASS: USB t to first received pose = {wake_ms} ms")
                return
        raise RuntimeError(f"Timeout during {stage}. Keep the board still with raw streaming off.")
    finally:
        ser.write(b"f")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("port")
    ap.add_argument("output", type=Path)
    args = ap.parse_args()
    with serial.Serial(args.port, 460800, timeout=.2) as s, args.output.open("x", newline="") as out:
        measure(s, out)
