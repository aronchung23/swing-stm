"""從 USB 設定一支球拍的 Wi-Fi。電腦不存密碼；韌體 24 起，板子會把連成功的設定存在自己的 flash（沒有加密）。

  wifi_setup.py COM6                    看連線狀態
  wifi_setup.py COM5 COM6 --places      一次教好幾個地方，照優先順序輸入（例如 手機熱點、實驗室、家裡）。
                                        人不用在那裡，也可以用來改順序（韌體 26 起）
  wifi_setup.py COM6 --forget           清掉板子裡存的網路名稱和密碼（借出、歸還之前）
"""
import argparse
import getpass
import ipaddress
import time
import serial
from pathlib import Path
import socket
import subprocess
import sys
import csv

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pc"))
from wifi_input import decode_packet, greeting, recover


def observe(ser, uid, addr, report, quick=False, duration=90):
    """Use only UDP for Wi-Fi counters. Independently check USB for wake-up."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        udp.bind((str(addr), 8767))
        udp.setblocking(False)
        print("正在確認 Wi-Fi 姿態與心跳…" if quick else
              "請將球拍平放、保持靜止，等畫面提示再拿起。", flush=True)
        ser.reset_input_buffer()
        t0 = time.monotonic()
        next_status = t0
        last = None
        rest = woke = False
        wake_at = None
        phase = "unknown"
        usb_hz = None
        counts = dict(packets=0, lost=0, drops=0, info=0, pose=0, hit=0, usb_hit=0, recovered=0)
        writer = csv.writer(report)
        writer.writerow(["sec", "phase", "usb_hz", "rest_seen", "woke", *counts])
        ser.timeout = .015
        serial_tail = b""
        while time.monotonic()-t0 < duration:
            now = time.monotonic()
            if now >= next_status:
                ser.write(b"~")
                next_status = now + 1
                writer.writerow([round(now-t0, 2), phase, usb_hz, int(rest), int(woke), *counts.values()])
                report.flush()
                print(f"{now-t0:4.0f}s  {phase}  USB {usb_hz} Hz  Wi-Fi 封包 {counts['packets']}  "
                      f"姿態 {counts['pose']}  揮拍 {counts['hit']}  序號缺口 {counts['lost']}")
                if quick and counts["pose"] and counts["info"]:
                    return True
                if not quick and wake_at and now-wake_at > 12 and (counts["hit"] or now-t0 > 60):
                    break
            chunk = ser.read(ser.in_waiting or 1)
            *lines, serial_tail = (serial_tail + chunk).split(b"\n")
            for line in lines:
                parts = line.strip().decode("ascii", "replace").split(",")
                if len(parts) == 4 and parts[:2] == ["V", uid] and parts[2] in (
                        "ready", "joining", "online", "retry", "module-error", "checking",
                        "ap-seen", "ap-unseen", "no-known-ap", "socket-error", "join-error", "no-ip", "searching"):
                    if phase != parts[2]:
                        detail = {
                            "ap-seen": "球拍有看到指定的 2.4 GHz 網路，正在連線。",
                            "ap-unseen": "球拍的掃描結果沒有指定名稱，仍會嘗試連線。",
                            "no-known-ap": "附近沒有球拍認得的網路，請核對名稱，而且要是 2.4 GHz。",
                            "searching": "已加入 Wi-Fi，正在找這台電腦。",
                            "socket-error": "已加入 Wi-Fi，UDP socket 開啟失敗。",
                            "no-ip": "已加入 Wi-Fi，但基地台還沒給 IP 位址，球拍會自己再試。",
                            "join-error": "加入失敗，請核對 2.4 GHz 名稱、密碼與 WPA2 相容性。",
                        }.get(parts[2])
                        if detail:
                            print(detail)
                    phase = parts[2]
                if len(parts) == 10 and parts[:2] == ["I", uid]:
                    usb_hz = int(parts[4])
                    if not rest and int(parts[9]) & 1 and not usb_hz:
                        rest = True
                        if quick:
                            ser.write(b"t")
                        else:
                            print("\n>>> 已待機。請固定 USB 接頭、輕晃球拍，等 1 秒，照平常速度分開空揮 3 次，請勿按按鈕。\n", flush=True)
                if rest and not woke and parts[0] == "Q":
                    woke = True
                    wake_at = now
                    if not quick:
                        print("已喚醒，請在 12 秒內完成 3 次揮拍。", flush=True)
                if parts[0] == "H":
                    counts["usb_hit"] += 1
            for _ in range(64):
                try:
                    raw, sender = udp.recvfrom(2048)
                except BlockingIOError:
                    break
                hello = greeting(raw)
                if hello and hello[0] == uid:
                    udp.sendto(hello[1], sender)
                try:
                    board, seq, drops, current, backup, _ = decode_packet(raw)
                except ValueError:
                    continue
                if board != uid:
                    continue
                accepted = recover(last, seq, current, backup)
                if accepted is None:
                    continue
                records, gaps, repaired = accepted
                counts["lost"] += gaps
                counts["recovered"] += repaired
                last = seq
                counts["packets"] += 1
                counts["drops"] = drops
                for record in records:
                    key = {"I": "info", "Q": "pose", "H": "hit"}.get(record[0])
                    if key:
                        counts[key] += 1
        if quick:
            return bool(counts["pose"] and counts["info"])
        print(f"待機 {rest}  喚醒 {woke}  USB 揮拍 {counts['usb_hit']}  Wi-Fi 揮拍 {counts['hit']}")
        if not counts["pose"]:
            print("未收到 Wi-Fi 姿態，請檢查 2.4 GHz WPA2、PC IP、用戶端隔離及 UDP 8767。")
        return bool(woke and counts["pose"] and counts["info"] and counts["hit"])


PLACES = 4                              # 板子記得住幾個網路
ANY_PC = ipaddress.IPv4Address(0)       # 還不知道電腦的位址，讓球拍自己找


def config_frame(addr, ssid, pw, raw, keep=False):
    """keep：先記住就好，不用馬上連（韌體 26 起）。"""
    if not 1 <= len(ssid) <= 32 or not 8 <= len(pw) <= 63 or any(c < 32 or c == 127 for c in ssid+pw):
        raise ValueError("SSID 1..32 bytes; WPA2 passphrase 8..63 bytes; no control characters")
    suffix = "/keep" if keep else "/raw" if raw else ""
    return ("@"+"/".join(x.hex() for x in (addr.packed,ssid,pw))+suffix+"\n").encode()


def address_frame(addr):
    """同一個網路，只換電腦的位址（韌體 24 起）。"""
    return f"@{addr.packed.hex()}\n".encode()


def reply(ser, frame, seconds=2):
    """送一筆設定，回傳 queued / invalid，沒有回應是 None。"""
    ser.reset_input_buffer()
    ser.write(frame)
    end = time.monotonic()+seconds
    while time.monotonic() < end:
        line = ser.readline().strip()
        if line in (b"V,queued", b"V,invalid"):
            return line[2:].decode()
    return None


def ask_places():
    print(f"照優先順序輸入，最優先的先打（例如 手機熱點 → 實驗室 → 家裡）。最多 {PLACES} 個，不打名稱直接按 Enter 就結束。")
    places = []
    while len(places) < PLACES:
        name = input(f"第 {len(places)+1} 優先的 2.4 GHz Wi-Fi 名稱：").strip()
        if not name:
            break
        password = getpass.getpass("密碼（打的時候不會顯示）：")
        try:
            config_frame(ANY_PC, name.encode(), password.encode(), False)
        except ValueError:
            print("名稱要 1～32 個字元，密碼要 8～63 個字元，請再打一次。")
            continue
        places.append((name, password))
    return places


def teach_places(ser, places):
    """板子把最後收到的排在最前面，所以從最不優先的開始送。"""
    for name, password in reversed(places):
        got = reply(ser, config_frame(ANY_PC, name.encode(), password.encode(), False, keep=True))
        if got != "queued":
            raise SystemExit("這版韌體不能先教網路，請先更新到 26。" if got else "板子沒有回應，請再試一次。")


def status(ser):
    ser.write(b"~")
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        parts = ser.readline().decode("ascii", "replace").strip().split(",")
        if len(parts) == 4 and parts[0] == "V":
            return parts[1], parts[2], parts[3]
    raise RuntimeError("No Wi-Fi firmware response over USB")


def choose_network(ser, phase):
    """Local only. Do not write nearby network names to any files."""
    names = []
    # 韌體 24 起，正在重試或連線中的球拍也能列網路（連線中要先請它離開）。舊韌體不會回答，兩秒就放棄
    if phase == "online" and reply(ser, b"@list\n") == "queued":
        phase = "menu-ready"
    if phase != "online":
        print("正在讀取球拍可見的 2.4 GHz 網路…")
        deadline = time.monotonic()+(15 if phase in ("ready", "menu-ready") else 2)
        poll = 0
        while time.monotonic() < deadline:
            if time.monotonic() >= poll:
                ser.write(b"?")
                poll = time.monotonic()+.5
            line = ser.readline().strip()
            if line == b"V,end":
                break
            if line == b"V,checking":
                deadline = max(deadline, time.monotonic()+25)      # 正在加入別的網路時，要等它結束才會掃描
            if not line.startswith(b"V,ssid,"):
                continue
            try:
                name = bytes.fromhex(line[7:].decode("ascii")).decode("utf-8")
            except ValueError:
                continue
            if name and name.isprintable() and name not in names:
                names.append(name)
        for n, name in enumerate(names,1):
            print(f"  {n}. {name}")
    if names:
        while True:
            i = input("選擇自家網路編號。若未列出，按 Enter 改由手動輸入：").strip()
            if not i:
                break
            if i in {str(j+1) for j in range(len(names))}:
                return names[int(i)-1]
    return input("輸入 2.4 GHz WPA2 的完整 Wi-Fi 名稱 (SSID)：")


def local_address(preferred, last=None):
    """Recheck after interactive setup in case the PC switched to a hotspot.
    last：上次用的位址，還在的話就不用再問一次。"""
    addresses = list(dict.fromkeys(socket.gethostbyname_ex(socket.gethostname())[2]))
    if preferred and str(preferred) in addresses:
        return preferred
    if not preferred and (last in addresses or len(addresses) == 1):
        address = ipaddress.IPv4Address(last if last in addresses else addresses[0])
        print(f"電腦位址 {address}（要換的話加 --pc）")
        return address
    if not addresses:
        raise SystemExit("No IPv4 address. Connect the PC to your Wi-Fi first.")
    print("請選擇連到球拍所在區網的電腦 IPv4，可用 ipconfig 確認。")
    for i, address in enumerate(addresses, 1):
        print(f"  {i}. {address}")
    while True:
        choice = input("輸入編號：").strip()
        if choice in {str(i+1) for i in range(len(addresses))}:
            return ipaddress.IPv4Address(addresses[int(choice)-1])


def check_connection(ser, uid, args, duration=90):
    directory = Path(__file__).resolve().parents[1] / "pc" / "logs"
    directory.mkdir(exist_ok=True)
    path = directory / time.strftime("wifi-%Y%m%d-%H%M%S.csv")
    print(f"測試紀錄 {path}")
    ser.write(b"ft")  # Wake up, then allow automatic rest.
    with path.open("x", newline="", encoding="utf-8") as report:
        return observe(ser, uid, args.pc, report, quick=not args.trial, duration=duration)


def start_game(ser, uid, args):
    ser.close()
    bridge = Path(__file__).resolve().parents[1] / "pc" / "bridge.py"
    raise SystemExit(subprocess.call([sys.executable, str(bridge), "--wifi-bind", str(args.pc), "--wifi-board", uid]))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port", nargs="+", help="例如 COM6。加 --places 時可以一次給兩支")
    ap.add_argument("--ssid")
    ap.add_argument("--pc", type=ipaddress.IPv4Address)
    ap.add_argument("--raw", action="store_true", help="Send 208 Hz raw data for the optional local model (v12+)")
    ap.add_argument("--trial", action="store_true", help="Interactive setup, UDP + motion test, no credentials in CSV")
    ap.add_argument("--play", action="store_true", help="Start the game after UDP pose and heartbeat checks")
    ap.add_argument("--places", action="store_true", help="一次教好幾個地方，照優先順序輸入（韌體 26 起）")
    ap.add_argument("--forget", action="store_true", help="清掉板子裡存的網路名稱和密碼（韌體 24 起）")
    args = ap.parse_args()
    if args.places:
        places = ask_places()
        if not places:
            raise SystemExit("沒有輸入網路，球拍沒有改動。")
        for port in args.port:
            with serial.Serial(port, 460800, timeout=.1) as ser:
                uid, _, _ = status(ser)
                teach_places(ser, places)
            print(f"{port} {uid} 記住了，會照這個順序找：" + " → ".join(name for name, _ in places))
        return
    if len(args.port) > 1:
        ap.error("一次只能處理一支。兩支一起教請加 --places")
    args.port = args.port[0]
    if args.forget:
        with serial.Serial(args.port, 460800, timeout=.1) as ser:
            uid, _, _ = status(ser)
            got = reply(ser, b"@forget\n")
            if got != "queued":
                raise SystemExit("這版韌體不會存網路設定，重新開機就沒了。" if got else "板子沒有回應，請再試一次。")
            end = time.monotonic()+45           # 正在加入網路時，要等它結束才會處理
            while status(ser)[1] != "ready":
                if time.monotonic() > end:
                    raise SystemExit("板子還沒清完，請等一下再執行一次確認。")
                time.sleep(.5)
        print(f"{uid} 的網路名稱和密碼已清除。")
        return
    interactive = args.trial or args.play
    if interactive:
        args.pc = local_address(args.pc)
        print(f"Wi-Fi 測試  {args.port} → {args.pc}:8767  請保持 USB 連接。")
    if not interactive and bool(args.ssid) != bool(args.pc):
        ap.error("--ssid and --pc must be used together")
    with serial.Serial(args.port, 460800, timeout=.1) as ser:
        uid, phase, drops = status(ser)
        print(f"{uid}  Wi-Fi {phase}  dropped {drops}")
        if not args.ssid and not interactive:
            return
        if phase in ("module-error","init"):
            raise SystemExit("Module is not ready")
        if args.play and not args.trial and not args.ssid and not args.raw and phase in ("online", "searching"):
            if check_connection(ser, uid, args, duration=4):
                start_game(ser, uid, args)
            print("未收到這支球拍的完整 UDP 資料，請重新設定網路。")
        ssid = (args.ssid or choose_network(ser,phase)).encode()
        pw = getpass.getpass("WPA2 password: ").encode()
        if interactive:
            args.pc = local_address(args.pc)
        try:
            ser.reset_input_buffer()
            ser.write(config_frame(args.pc, ssid, pw, args.raw))
        except ValueError as exc:
            ap.error(str(exc))
        del pw
        end = time.monotonic()+2
        while time.monotonic()<end:
            line=ser.readline().strip()
            if line.endswith(b"V,queued"): break
            if line.endswith(b"V,invalid"): raise SystemExit("Board rejected configuration")
        else: raise SystemExit("Board did not acknowledge configuration")
        print("Configuration queued. Waiting for station and UDP socket.")
        if interactive:
            if not check_connection(ser, uid, args):
                raise SystemExit("未完成驗收，請檢查上方統計及 UDP 8767。")
            if args.play:
                start_game(ser, uid, args)
            return
        # A reconfiguration must have left the old connection before accepting success.
        # 韌體 25：連上網路後是 searching，遊戲開了才會變成 online
        joined = ("online", "searching")
        seen_change = phase not in joined
        end = time.monotonic()+55
        while time.monotonic()<end:
            time.sleep(.25)
            uid, phase, drops = status(ser)
            seen_change |= phase not in joined
            if seen_change and phase in joined:
                print(f"{uid}  Wi-Fi {phase}. Verify packet reception on the PC.")
                return
        raise SystemExit("Connection not confirmed; use status to inspect the board.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, SystemExit) as exc:
        if ("--trial" in sys.argv or "--play" in sys.argv) and sys.stdin.isatty() and str(exc) != "0":
            print(f"測試中斷：{exc}")
            input("請檢查 USB 接頭和網路，按 Enter 關閉。")
        raise
