"""啟動 Wi-Fi 版遊戲。

球拍第一次到一個地方，用這個程式從 USB 告訴它網路名稱和密碼。之後它記得住，插上電源就會自己連：
韌體 25 起平常開 start.bat 就好，球拍會廣播找到電腦，不必再用這個程式。

  * 收得到資料           → 直接開始，不問任何問題
  * 正在自己連           → 等它
  * 在線、電腦卻收不到   → 資料送去別的位址了，從 USB 告訴它這台電腦的位址，名稱和密碼沿用它存的
  * 沒有接 USB           → 看上次這個埠接的是哪支球拍，等它從 Wi-Fi 送資料來
  * 以上都不行           → 問網路名稱和密碼，從 USB 送過去（韌體 23 以前每次重開機都要這樣）
"""
import argparse
import asyncio
from contextlib import ExitStack
import getpass
import ipaddress
import json
from pathlib import Path
import re
import socket
import threading
import time

import serial
from serial.tools import list_ports

from wifi_setup import address_frame, choose_network, config_frame, local_address, status
from wifi_input import greeting, unpack_packet
import bridge
import check_mixed


# 上次用的電腦位址，和每個序列埠接的是哪支球拍。沒有網路名稱和密碼
LAST_RUN = Path(__file__).resolve().parents[1] / "pc" / "logs" / "wifi_last.json"
# 從這一版起，板子存得住網路設定，也收得懂「只換位址」
SELF_JOIN_FW = 24
# 從這一版起，板子自己找電腦、斷線自己接回來，電腦不用插手
SELF_FIND_FW = 25
JOINING = ("init", "joining", "checking", "ap-seen", "ap-unseen", "join-error", "no-ip", "socket-error", "retry", "searching")
JOIN_SECONDS = 30


# 板子說自己在線，電腦卻這麼多秒沒收到封包：Wi-Fi 晶片已經離開網路，但它對「送出」照樣回成功，
# 韌體不會進 retry，自己接不回來（12/22 15:55 實測停了 5 分鐘）。正常時最久 0.2 秒就有一包，待機時 1 秒一包。
SILENT_SECONDS = 6
# 重新加入要掃描、連線、開 socket，實測 8～15 秒；過了這麼久還是沒有資料就再送一次
REJOIN_SECONDS = 25


class Wireless:
    """沒有接 USB 的球拍（接行動電源）。資料照樣從 Wi-Fi 來，只是電腦不能對它下指令。介面跟 Control 一樣。"""
    wireless, alone, online, phase, frame, rejoins, fw = True, True, False, "wireless", None, 0, 0

    def __init__(self, port, uid):
        self.port, self.uid, self.heard = port, uid, None

    def refresh(self): pass
    def send(self, data): pass
    def start(self, frame, keep=None): pass
    def close(self): pass


class Control:
    """USB is only for setup and commands. Never forward poses over this path."""
    wireless = False

    def __init__(self, port):
        self.port = port
        self.ser = serial.Serial(port, 460800, timeout=.1, write_timeout=.5)
        try:
            for wait in range(5):            # 剛插上 USB：序列埠馬上就有，板子還要一兩秒才開好機
                try:
                    self.uid, self.phase, _ = status(self.ser)
                    break
                except RuntimeError:
                    if wait == 4:
                        raise
        except Exception:
            self.ser.close()
            raise
        self.online = True
        self.fw = 0             # 心跳裡的韌體版本，both_live 填
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.thread = None
        self.frame = None       # 斷線時要重送的設定，只放在記憶體
        self.heard = None       # 最近一次從 Wi-Fi 收到這支球拍的時刻（time.monotonic），wifi_input.py 更新
        self.rejoins = 0        # 這次斷線重送過幾次設定，資料回來就歸零
        self.rejoin_at = 0.0    # 最早什麼時候可以再送

    @property
    def alone(self):
        """斷線會不會自己接回來。"""
        return self.fw >= SELF_FIND_FW

    def send(self, data):
        with self.lock:
            if self.online:
                try:
                    self.ser.write(data)
                except OSError:
                    self.online = False

    def refresh(self):
        try:
            self.phase = status(self.ser)[1]
        except RuntimeError:                     # 剛好在忙，下次再問
            pass

    def ask(self, frame):
        """送一筆設定，回傳板子收不收。"""
        self.ser.reset_input_buffer()
        self.send(frame)
        end = time.monotonic()+2
        while time.monotonic() < end:
            line = self.ser.readline().strip()
            if line in (b"V,queued", b"V,invalid"):
                return line == b"V,queued"
        raise RuntimeError(f"{self.port} 沒有確認網路設定")

    def start(self, frame, keep=None):
        """frame：現在要送的完整設定，沿用板子存的就是 None。keep：沿用的時候，斷線要重送什麼。"""
        self.frame = frame or keep
        if frame and not self.ask(frame):
            raise RuntimeError(f"{self.port} 拒絕網路設定")
        self.send(b"ft")
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.thread.start()

    def watch(self):
        # Only reapply this session's configuration after verifying the same UID.
        # A new port or a different board must never receive stored credentials.
        while not self.stop.wait(1):
            try:
                if not self.online:
                    self.ser.close()
                    self.ser.open()
                self.ser.reset_input_buffer()
                uid, phase, _ = status(self.ser)
                if uid != self.uid:
                    self.online = False
                    continue
                self.online = True
                full = self.frame and b"/" in self.frame        # 有名稱和密碼，不是只有位址
                if phase != self.phase:
                    self.phase = phase
                    print(self.port, phase, flush=True)
                    if phase == "ready" and not full:
                        print("球拍裡沒有網路設定，這一輪也沒有輸入過密碼。請重新執行 start_wifi.bat。", flush=True)
                if phase == "ready" and full:
                    self.send(self.frame)
                    self.send(b"ft")
                self.rejoin_if_silent(phase, time.monotonic())
            except (OSError, RuntimeError):
                self.online = False

    def rejoin_if_silent(self, phase, now):
        """板子說在線、電腦卻收不到：重送這一輪的設定。韌體收到新設定就會放掉舊連線、重新加入網路。"""
        if self.heard is None:                   # 還在啟動，遊戲還沒開始收（both_live 用自己的 socket 確認）
            return False
        silent = now - self.heard
        if silent <= SILENT_SECONDS:
            if self.rejoins:
                print(f"{self.port} 重新連上，資料恢復了", flush=True)
            self.rejoins = 0
            return False
        # retry / checking / joining：韌體自己正在重連，不要打斷它
        if self.alone or phase != "online" or not self.frame or now < self.rejoin_at:
            return False
        self.rejoins += 1
        self.rejoin_at = now + REJOIN_SECONDS
        print(f"{self.port} 說在線，但 {silent:.0f} 秒沒有資料：重送網路設定（第 {self.rejoins} 次）", flush=True)
        self.send(self.frame)
        self.send(b"ft")
        return True

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join(timeout=2)
        self.ser.close()


def last_run():
    try:
        got = json.loads(LAST_RUN.read_text(encoding="utf-8"))
        boards = {port: uid for port, uid in got["boards"].items() if re.fullmatch("[0-9A-F]{8}", uid)}
        return {"pc": str(ipaddress.IPv4Address(got["pc"])), "boards": boards}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {"pc": None, "boards": {}}


def remember_run(before, pc, boards):
    now = {"pc": str(pc), "boards": before["boards"] | {b.port.upper(): b.uid for b in boards if not b.wireless}}
    if now != before:
        try:
            LAST_RUN.parent.mkdir(exist_ok=True)
            LAST_RUN.write_text(json.dumps(now), encoding="utf-8")
        except OSError:
            pass                                # 記不住只是下次要多接一次 USB


def open_board(port, seen, plugged):
    if port.upper() in plugged:
        return Control(port)
    if port.upper() in seen:
        return Wireless(port, seen[port.upper()])
    raise RuntimeError(f"找不到 {port}，現在有的序列埠：{'、'.join(sorted(plugged)) or '沒有'}。"
                       "球拍第一次使用要先接 USB 設定一次 Wi-Fi，之後才能只接電源。")


def connect(udp, boards, args):
    """讓每支球拍開始送資料，能沿用板子存的設定就不問密碼。回傳這次要送的完整設定，沿用就是 None。
    網路設定只能從 USB 送，所以沒接 USB 的球拍一定要自己連得上。"""
    wired = [b for b in boards if not b.wireless]
    if not args.ssid:
        ready = all(b.wireless or b.phase == "online" for b in boards)
        if ready and both_live(udp, boards, 4, args.raw):
            return None
        for b in wired:
            b.refresh()
        # 要原始波形（--raw）的話，板子存的設定用不上，一定要重新設定
        waiting = [b for b in boards if b.wireless or b.phase in JOINING]
        if waiting and not args.raw and all(b in waiting or b.phase == "online" for b in boards):
            print(f"球拍正在自己連上 Wi-Fi，最多等 {JOIN_SECONDS} 秒…", flush=True)
            end = time.monotonic()+JOIN_SECONDS
            while time.monotonic() < end:
                if both_live(udp, boards, 2, args.raw):
                    return None
                for b in wired:
                    b.refresh()
                if any(b.phase == "no-known-ap" for b in wired):
                    print("附近沒有球拍去過的網路。", flush=True)
                    break
        if (wired and not args.raw and all(b.phase == "online" for b in wired) and
                all([b.ask(address_frame(args.pc)) for b in wired])):
            print("球拍已連上 Wi-Fi，但資料沒有送到這台電腦。已告訴它新的位址，正在重新連線…", flush=True)
            if both_live(udp, boards, JOIN_SECONDS, args.raw):
                return None
    for b in boards:
        if b.wireless and not both_live(udp, [b], 4, args.raw):
            raise RuntimeError(f"收不到球拍 {b.uid} 的資料，{b.port} 也沒有接 USB。看板子上的黃燈：\n"
                               "  不亮：沒有電，或還沒設定過 Wi-Fi。\n"
                               "  一直快閃：找不到網路。確認基地台或熱點有開，而且是 2.4 GHz。\n"
                               "  亮著、每秒暗一下：連上網路了，但找不到這台電腦。電腦要連同一個網路，防火牆要讓 Python 通過。\n"
                               "  一直亮：正在跟別的電腦玩（舊韌體是這台電腦的位址變了）。接上 USB 再開一次就會改過來。")
    if not wired:
        return None
    ssid = args.ssid or choose_network(wired[0].ser, wired[0].phase)
    password = getpass.getpass("WPA2 password: ")
    if str(args.pc) not in socket.gethostbyname_ex(socket.gethostname())[2]:
        raise RuntimeError("電腦的 IPv4 已變動，請重新啟動並選擇新位址。")
    return config_frame(args.pc, ssid.encode(), password.encode(), args.raw)


def both_live(udp, boards, seconds, raw):
    """Require a recent pose AND a recent heartbeat from each requested UID.
    A racket without USB cannot be woken from here, so its heartbeat is enough."""
    poses, infos = {}, {}
    expected = {b.uid for b in boards}
    start = time.monotonic()
    wake_at = start
    while time.monotonic()-start < seconds:
        now = time.monotonic()
        if now >= wake_at:
            for b in boards:
                b.send(b"t")
            wake_at = now+8
        try:
            data, sender = udp.recvfrom(2048)
            hello = greeting(data)
            if hello:
                if hello[0] in expected:
                    udp.sendto(hello[1], sender)
                continue
            uid, _, _, lines = unpack_packet(data)
        except (socket.timeout, ValueError):
            continue
        if uid not in expected:
            continue
        for line in lines:
            if line.startswith("Q,"):
                poses[uid] = now
            if line.startswith("I,"):
                fields = line.split(",")
                if len(fields) == 10 and bool(int(fields[9]) & 2) == raw:
                    infos[uid] = now
                    next(b for b in boards if b.uid == uid).fw = int(fields[2])
        if all((b.wireless or now-poses.get(b.uid, -10) < .5) and now-infos.get(b.uid, -10) < 1.6 for b in boards):
            return True
    if seconds > 10:
        for b in boards:
            print(f"{b.port} {b.phase}  本輪曾收到姿態 {b.uid in poses}、符合設定的心跳 {b.uid in infos}")
    return False


async def run_game(args, boards):
    options = argparse.Namespace(wifi_bind=str(args.pc), wifi_board=[b.uid for b in boards],
        no_wifi=False, no_ble=True, no_serial=True, local_model=args.local_model,
        port=8765, no_browser=args.no_browser or bool(args.output), solo=args.solo)
    game = bridge.amain(options, {b.uid: b for b in boards})
    if not args.output:
        await game
        return
    task = asyncio.create_task(game)
    try:
        await asyncio.sleep(.5)
        if task.done():
            await task
        await check_mixed.capture(args.output, args.seconds)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ports", nargs="+", default=["COM5", "COM6"])
    ap.add_argument("--pc", type=ipaddress.IPv4Address)
    ap.add_argument("--ssid")
    ap.add_argument("--raw", action="store_true")
    ap.add_argument("--local-model", type=Path)
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--solo", action="store_true", help="Start a single-player game with the first racket")
    ap.add_argument("--output", type=Path, help="Record a timed WebSocket test and exit")
    ap.add_argument("--seconds", type=int, default=90)
    args = ap.parse_args()
    if len(args.ports) != 2 and not (args.solo and len(args.ports) == 1):
        ap.error("雙人需指定兩個 COM 埠，單人可用 --solo --ports COM6")
    if args.local_model:
        args.raw = True
    if args.output and args.output.exists():
        ap.error("請使用新的 CSV 檔名")
    if bridge.in_use(8765):
        raise RuntimeError("遊戲還開著，球拍和網路都被它占用。請先關掉它的黑色視窗再執行一次；找不到視窗就重新啟動電腦。")
    before = last_run()
    args.pc = local_address(args.pc, before["pc"])
    plugged = {p.device.upper() for p in list_ports.comports()}
    with ExitStack() as stack:
        boards = []
        for port in args.ports:
            b = open_board(port, before["boards"], plugged)
            stack.callback(b.close)
            boards.append(b)
            print(f"玩家 {len(boards)}  {port}  {b.uid}  {'沒有接 USB，等它從 Wi-Fi 連過來' if b.wireless else b.phase}", flush=True)
        if len({b.uid for b in boards}) != len(boards):
            raise RuntimeError("需要兩支不同的球拍")
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
            udp.bind((str(args.pc), 8767))
            udp.settimeout(.1)
            frame = connect(udp, boards, args)
            for b in boards:
                b.start(frame, keep=address_frame(args.pc) if b.fw == SELF_JOIN_FW else None)
            print("正在確認球拍的 UDP 心跳和姿態。", flush=True)
            if not both_live(udp, boards, 80, args.raw):
                raise RuntimeError("未收到所有指定球拍的資料。檢查電腦 IPv4、2.4 GHz WPA2、用戶端隔離和 UDP 8767。")
        remember_run(before, args.pc, boards)
        print("Wi-Fi 已就緒。遊戲從 UDP 收球拍資料，USB 供設定與訓練。", flush=True)
        asyncio.run(run_game(args, boards))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as exc:
        raise SystemExit(str(exc))
    except KeyboardInterrupt:
        pass
