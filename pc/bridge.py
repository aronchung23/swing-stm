"""
bridge.py - 球拍板子 <-> 瀏覽器 的橋接程式

  STM32 #1 --USB、Wi-Fi 或藍牙--\
                                 >-- bridge.py --WebSocket--> 瀏覽器遊戲 (http://localhost:8765)
  STM32 #2 --USB、Wi-Fi 或藍牙--/

功能：
  * 有線：自動偵測 ST-Link 虛擬 COM port，拔插會自動重連
  * Wi-Fi：聽 UDP 8767。設定過網路的球拍（韌體 25 起）接上電源就會自己連上網路、廣播找這台電腦，
    這裡一回答它就開始送資料，不用再插 USB。手機熱點上聽不到它的廣播，改由電腦先開口（wifi_reach.py）
  * 藍牙：掃描名稱 "Racket-<UID>" 的板子並連線（藍牙版韌體），斷線會自動重連
  * 同一支球拍同時從兩條路連上時以 USB 為準，不會被當成兩個玩家；線一拔就換 Wi-Fi 接手，玩家編號不變
  * 送給瀏覽器的資料前面加上玩家編號，如 "0|Q,1234,..."；原始波形只送到訂閱該玩家的分頁
    BLE 送的是精簡的二進位格式，這裡還原成跟序列埠一樣的文字行，所以網頁不用管資料從哪來
  * 瀏覽器送 "0|r" 這種訊息時，把 "r" 寫回該玩家的板子
  * 同時當作靜態檔案伺服器，提供 web/ 裡的遊戲頁面

用法： python pc/bridge.py [--port 8765] [--no-browser] [--no-serial] [--no-wifi] [--no-ble]
"""
import argparse
import asyncio
import json
import socket
import struct
import threading
import time
import webbrowser
from pathlib import Path
import ipaddress
import re
from stroke_model import StrokeWindow, predict, read_model
from wifi_input import WifiInput
from wifi_reach import Reach

import serial
from aiohttp import WSMsgType, web
from serial.tools import list_ports

try:
    from bleak import BleakClient, BleakScanner
except ImportError:                     # 沒裝 bleak 就只用有線
    BleakClient = BleakScanner = None

BAUD = 460800
STLINK_VID = 0x0483
MAX_PLAYERS = 2
UDP_PORT = 8767
# 打開序列埠後最多等這麼久，讓板子報上 UID（心跳一秒一次）。還是沒有就先給位子，畫面才看得出那塊板子有問題
USB_NAME_SECONDS = 2.5
# 每個分頁各有一條送出佇列。保留後半段給辨識、揮拍、按鈕與狀態等事件。
OUTBOX_SIZE = 64
TELEMETRY_LIMIT = OUTBOX_SIZE // 2
WEB_DIR = Path(__file__).parent / "web"
LOG_FILE = Path(__file__).parent / "logs" / "swings.jsonl"

BLE_NAME_PREFIX = "Racket-"
BLE_TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"     # 板子 -> 電腦 (notify)
BLE_RX_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"     # 電腦 -> 板子 (write)
BLE_SCAN_SECONDS = 4.0


def web_build():
    """網頁檔案的版本（最新的修改時間）。瀏覽器發現它變了就會自動重新整理，不會一直跑舊版的程式。"""
    try:
        return str(int(max(p.stat().st_mtime for p in WEB_DIR.rglob("*") if p.is_file() and "vendor" not in p.parts)))
    except (OSError, ValueError):
        return "0"


def ble_to_line(data, t_ms):
    """BLE 通知（韌體 app_ble.c 的二進位格式）-> 跟序列埠相同的文字行。格式不對回傳 None。"""
    if len(data) < 1:
        return None
    kind = chr(data[0])
    if kind == "I":
        if len(data) < 6:
            return None
        uid, fw = struct.unpack_from("<IB", data, 1)
        vals = struct.unpack_from(f"<{(len(data) - 6) // 2}h", data, 6)
        return ",".join(["I", f"{uid:08X}", str(fw), *map(str, vals)])
    if kind not in "QHBCGTL" or len(data) % 2 == 0:
        return None
    vals = struct.unpack_from(f"<{(len(data) - 1) // 2}h", data, 1)
    return ",".join([kind, str(t_ms), *map(str, vals)])


class Hub:
    """管理板子（序列埠 / BLE）與 WebSocket 連線。序列埠在各自的執行緒讀取，再丟回 asyncio 事件迴圈。"""

    def __init__(self, loop, model=None):
        self.loop = loop
        self.model = model or {}
        self.windows = [StrokeWindow() for _ in range(MAX_PLAYERS)]
        self.clients = {}  # ws -> asyncio.Queue；只在事件迴圈內改動
        self.raw_clients = [set() for _ in range(MAX_PLAYERS)]  # 僅由 asyncio 執行緒更新
        self.probes = [{} for _ in range(MAX_PLAYERS)]
        self.probe_tag = [0] * MAX_PLAYERS
        self.boards = {}          # idx -> {"port", "ser", "uid", "ble"}；ser / ble 擇一，Wi-Fi 兩個都沒有
        self.controls = {}        # Optional UID-checked USB command paths, never game input.
        self.seats = {}           # uid -> 上次是玩家幾，重連時盡量坐回原位
        self.gone = {}            # uid -> 原本是玩家幾：從 Wi-Fi 連上過、現在沒有資料的球拍
        self.ports = {}           # 開著的序列埠 -> 什麼時候打開的；知道是哪支球拍以後是 None
        self.scanned = True       # 第一次找序列埠做完了沒
        self.lock = threading.RLock()

    def _free_seat(self, uid=None):
        """呼叫前要先拿到 self.lock。"""
        free = [i for i in range(MAX_PLAYERS) if i not in self.boards]
        if not free:
            return None
        want = self.seats.get(uid)
        return want if want in free else free[0]

    def sit(self, entry, uid=None):
        """替一條連線找位子，回傳玩家編號；沒有空位回傳 None。
        同一支球拍已經從別的路連上：接手它的位子，玩家編號不變。已經坐著、剛剛才知道 uid 的：位子照舊。"""
        with self.lock:
            now = next((i for i, b in self.boards.items() if b is entry), None)
            twin = next((i for i, b in self.boards.items() if uid and b["uid"] == uid and b is not entry), None)
            idx = next((i for i in (twin, now) if i is not None), None)
            if idx is None:
                idx = self._free_seat(uid)
                if idx is None:
                    return None
            if now is not None:
                del self.boards[now]
            old = self.boards.get(idx)
            self.boards[idx] = entry
            entry["uid"] = uid
            if uid:
                self.seats[uid] = idx
                self.gone.pop(uid, None)
        print(f"[玩家 {idx + 1}] {entry['port']} 連上{'，球拍 ' + uid if uid else '，但沒有收到球拍的心跳'}")
        self.loop.call_soon_threadsafe(self.seat_changed, idx, old)
        return idx

    def seat_changed(self, idx, old=None):
        """坐下、離開、換了一條路之後要做的事。只在事件迴圈裡執行。"""
        self.windows[idx].samples.clear()
        if old and old["ble"]:
            asyncio.ensure_future(self.safe_ble(old["ble"].disconnect()))
        self.sync_raw(idx)
        self.broadcast(self.status_json())

    def leave(self, entry):
        """這條連線斷了。位子可能已經被同一支球拍的另一條連線接手，那就不用動。"""
        with self.lock:
            idx = next((i for i, b in self.boards.items() if b is entry), None)
            if idx is None:
                return
            del self.boards[idx]
            if entry["port"] == "Wi-Fi":
                self.gone[entry["uid"]] = idx
        print(f"[玩家 {idx + 1}] {entry['port']} 中斷")
        self.loop.call_soon_threadsafe(self.seat_changed, idx)

    def seated(self, entry):
        with self.lock:
            return any(b is entry for b in self.boards.values())

    def on_usb(self, uid):
        with self.lock:
            return any(b["uid"] == uid and b["ser"] for b in self.boards.values())

    def room_for(self, uid):
        """這支 Wi-Fi 球拍進得來嗎：已經連上了，或有空位。
        剛啟動時，插著 USB 的球拍要一秒左右才知道是哪一支：先等它坐下，正在用的那支才不會被擠成玩家 2。"""
        with self.lock:
            return (any(b["uid"] == uid for b in self.boards.values()) or
                    self.scanned and len(self.boards) < MAX_PLAYERS and not self.naming())

    def naming(self, before=None):
        """呼叫前要先拿到 self.lock。還有 USB 上的球拍沒報上 uid 嗎？before：只看排在這個埠前面的。"""
        now = time.monotonic()
        return any(t and now - t < USB_NAME_SECONDS and (before is None or port < before)
                   for port, t in self.ports.items())

    # ---- 序列埠 ----
    def scan_forever(self):
        while True:
            try:
                found = sorted(p.device for p in list_ports.comports() if p.vid == STLINK_VID)
            except Exception:
                found = []
            with self.lock:
                for port in found:
                    if port not in self.ports:
                        self.ports[port] = time.monotonic()
                        threading.Thread(target=self.read_port, args=(port,), daemon=True).start()
                self.scanned = True
            time.sleep(1.0)

    def read_port(self, port):
        entry = {"port": port, "ser": None, "uid": None, "ble": None}
        idx = uid = None
        try:
            with serial.Serial(port, BAUD, timeout=0.5) as ser:
                ser.reset_input_buffer()
                entry["ser"] = ser
                opened = time.monotonic()
                tail = b""
                first = True
                while True:
                    chunk = ser.read(ser.in_waiting or 1)
                    received_ns = time.perf_counter_ns()
                    raw_lines = (tail + chunk).split(b"\n")
                    tail = raw_lines.pop()
                    if first and raw_lines:
                        raw_lines.pop(0)
                        first = False
                    if len(tail) > 1024:  # 韌體每行最多 112 bytes；異常資料等下一個換行再對齊
                        tail = b""
                        first = True
                    messages = []
                    for raw in raw_lines:
                        line = raw.decode("ascii", "replace").strip()
                        if not line:
                            continue
                        if line.startswith("V,"):
                            continue  # Wi-Fi provisioning is local USB only.
                        name = re.match(r"I,([0-9A-F]{8}),", line)
                        if name and name[1] != uid:
                            uid = name[1]
                            self.ports[port] = None
                            if idx is not None:             # 等不到名字先坐下了，現在才知道是哪一支
                                idx = self.sit(entry, uid)
                        if idx is not None:
                            messages.append(f"{idx}|{line}")
                    if idx is None and (uid or time.monotonic() - opened > USB_NAME_SECONDS):
                        with self.lock:                     # 照埠號順序坐，玩家編號才不會看誰的心跳先到
                            if not self.naming(before=port):
                                idx = self.sit(entry, uid)
                    if messages:
                        self.loop.call_soon_threadsafe(self.broadcast_lines, messages, received_ns)
        except (serial.SerialException, OSError) as e:
            print(f"{port}: {e}")
        finally:
            with self.lock:
                self.ports.pop(port, None)
            self.leave(entry)

    # ---- BLE ----
    async def ble_forever(self):
        """還有空位時就掃描廣播中的球拍並連上去。兩個玩家都到齊、或有球拍走 Wi-Fi（跟藍牙搶同一個頻段）時不掃描。"""
        while True:
            with self.lock:
                full = len(self.boards) >= MAX_PLAYERS or any(b["port"] == "Wi-Fi" for b in self.boards.values())
            if not full:
                try:
                    found = await BleakScanner.discover(timeout=BLE_SCAN_SECONDS)
                except Exception as e:                      # 藍牙關掉、沒有藍牙晶片...
                    print(f"[BLE] 掃描失敗: {e}")
                    await asyncio.sleep(10)
                    continue
                # 依名稱排序後先占好座位再連線，玩家 1 / 2 才不會看誰先連上而對調
                for dev in sorted(found, key=lambda d: d.name or ""):
                    name = dev.name or ""
                    uid = name[len(BLE_NAME_PREFIX):]
                    if not name.startswith(BLE_NAME_PREFIX):
                        continue
                    with self.lock:
                        if any(b["uid"] == uid for b in self.boards.values()):
                            continue                        # 已經連上（有線或無線）
                    entry = {"port": "BLE", "ser": None, "uid": uid, "ble": None}
                    idx = self.sit(entry, uid)
                    if idx is None:
                        break
                    asyncio.ensure_future(self.ble_run(dev, entry, idx))
            await asyncio.sleep(1.0)

    async def ble_run(self, dev, entry, idx):
        gone = asyncio.Event()
        client = BleakClient(dev, timeout=15.0,
                             disconnected_callback=lambda _c: self.loop.call_soon_threadsafe(gone.set))
        try:
            await client.connect()
            with self.lock:
                if not self.seated(entry):                  # 連線的時候插上 USB 了
                    return
                entry["ble"] = client
            t0 = time.monotonic()

            def on_notify(_char, data):
                received_ns = time.perf_counter_ns()
                line = ble_to_line(bytes(data), int((time.monotonic() - t0) * 1000))
                if line:
                    self.loop.call_soon_threadsafe(self.broadcast, f"{idx}|{line}", received_ns)

            await client.start_notify(BLE_TX_UUID, on_notify)
            print(f"[玩家 {idx + 1}] 已用藍牙連上 {dev.name}")
            self.notify_status()
            await gone.wait()
            print(f"[玩家 {idx + 1}] 藍牙 {dev.name} 斷線")
        except Exception as e:
            print(f"[BLE] {dev.name} 連線失敗: {e!r}")
        finally:
            await self.safe_ble(client.disconnect())
            self.leave(entry)

    async def safe_ble(self, coro):
        try:
            await coro
        except Exception:
            pass

    def write(self, idx, data):
        with self.lock:
            b = self.boards.get(idx)
            ser = b["ser"] if b else None
            ble = b["ble"] if b else None
            control = self.controls.get(b["uid"]) if b and b["port"] == "Wi-Fi" else None
        if control:
            if data not in (b"r", b"R"):
                control.send(data)
            return
        if ser:
            try:
                ser.write(data)
            except (serial.SerialException, OSError):
                pass
        elif ble:
            asyncio.ensure_future(self.safe_ble(ble.write_gatt_char(BLE_RX_UUID, data, response=False)))

    # ---- 揮拍紀錄（調參數用）：遊戲頁面送來的 JSON 一行一筆 ----
    def log(self, text):
        # 揮拍紀錄附了峰值前後的連續姿態（trail，約 1～3 KB）；舊上限 1024 會把一半的揮拍默默丟掉（12/23 實測 28/60）
        if len(text) > 16384 or "\n" in text or not text.startswith("{"):
            return
        try:
            LOG_FILE.parent.mkdir(exist_ok=True)
            with LOG_FILE.open("a", encoding="utf-8") as f:
                f.write(f'{{"t":{time.time():.3f},{text[1:]}\n')
        except OSError:
            pass

    # ---- WebSocket ----
    def status_json(self):
        with self.lock:
            boards = [{"idx": i, "port": b["port"], "uid": b["uid"],
                       "open": b["ser"] is not None or b["ble"] is not None or b["port"] == "Wi-Fi",
                       "usbControl": bool(self.controls.get(b["uid"]) and self.controls[b["uid"]].online),
                       **{k: b[k] for k in ("wifiLost", "wifiRecovered", "wifiPackets", "boardDrops") if k in b}}
                      for i, b in sorted(self.boards.items())]
            # 這一輪指定要用、現在卻沒有資料的球拍：頁面會暫停比賽，照這裡的狀態告訴玩家該做什麼
            here = {b["uid"] for b in self.boards.values()}
            lost = [{"idx": i, "uid": uid, "link": c.phase, "usb": c.online,
                     "rejoins": getattr(c, "rejoins", 0), "setup": bool(getattr(c, "frame", None)),
                     "wireless": getattr(c, "alone", False)}
                    for i, (uid, c) in enumerate(self.controls.items()) if uid not in here]
            lost += [{"idx": i, "uid": uid, "link": "wireless", "usb": False, "rejoins": 0, "setup": False, "wireless": True}
                     for uid, i in self.gone.items() if uid not in self.controls and i not in self.boards]
        return json.dumps({"type": "status", "boards": boards, "lost": lost, "build": web_build()})

    def notify_status(self):
        self.loop.call_soon_threadsafe(self.broadcast, self.status_json())

    def broadcast(self, text, received_ns=None):
        prefix = text[:4]
        raw = prefix in ("0|R,", "1|R,")
        if self.model and (raw or prefix in ("0|G,", "1|G,")):
            idx = int(text[0])
            with self.lock:
                board = self.boards.get(idx, {})
                centers = self.model.get(board.get("uid"))
            if centers and board.get("port") != "BLE":
                fields = text[2:].split(",")
                try:
                    if raw:
                        self.windows[idx].push(fields)
                    elif len(fields) == 11:
                        feat = self.windows[idx].feature(int(fields[1]), int(fields[10]))
                        local = predict(centers, feat)
                        if local:
                            text += f",local={local}"
                except ValueError:
                    pass
        telemetry = raw or prefix in ("0|Q,", "1|Q,")
        recipients = self.raw_clients[int(text[0])] if raw else self.clients
        if prefix in ("0|L,", "1|L,") and received_ns is not None:
            idx = int(text[0])
            fields = text.split(",", 3)
            if len(fields) != 4 or not fields[2].isdigit():
                return
            tag = int(fields[2])
            if tag > 1:
                pending = self.probes[idx].get(tag)
                if pending is None or not 0 <= received_ns - pending[1] < 1_000_000_000:
                    return
                ws, start, trial = self.probes[idx].pop(tag)
                recipients = (ws,)
                text = f"{fields[0]},{fields[1]},1,{fields[3]},rttus={(received_ns-start)//1000}"
                if trial is not None:
                    text += f",trial={trial}"
        for ws in tuple(recipients):
            outbox = self.clients.get(ws)
            if outbox is None or ws.closed:
                continue
            if telemetry and outbox.qsize() >= TELEMETRY_LIMIT:
                continue
            if outbox.full():
                # 連保留給事件的空間都滿了：結束這個慢連線，避免它繼續使用缺拍的狀態。
                del self.clients[ws]
                asyncio.create_task(ws.close(code=1013, message=b"client too slow"))
                continue
            timed = received_ns is not None and prefix in ("0|H,", "1|H,", "0|L,", "1|L,")
            outbox.put_nowait((text, received_ns) if timed else text)

    def broadcast_lines(self, messages, received_ns=None):
        for line in messages:
            self.broadcast(line, received_ns)

    def sync_raw(self, idx):
        with self.lock:
            board = self.boards.get(idx, {})
            required = board.get("uid") in self.model and board.get("port") != "BLE"
        self.write(idx, b"r" if required or self.raw_clients[idx] else b"R")

    def probe(self, idx, ws, trial=None):
        start = time.perf_counter_ns()
        pending = self.probes[idx]
        for tag, (owner, sent, _) in list(pending.items()):
            if start - sent >= 1_000_000_000:
                del pending[tag]
            elif owner is not ws:
                return
        # Give each request its own tag. Losing one reply must not suppress
        # the next two seconds of 10 Hz measurements.
        tag = ord('!') + self.probe_tag[idx]
        if tag in pending:
            return
        self.probe_tag[idx] = (self.probe_tag[idx] + 1) % 15
        pending[tag] = (ws, start, trial)
        self.write(idx, bytes([tag]))

    def set_raw(self, idx, ws, enabled):
        clients = self.raw_clients[idx]
        active = bool(clients)
        if enabled:
            clients.add(ws)
        else:
            clients.discard(ws)
        if active != bool(clients):
            self.sync_raw(idx)

    async def send_queued(self, ws, outbox):
        try:
            while True:
                item = await outbox.get()
                if isinstance(item, tuple):
                    line, received_ns = item
                    elapsed_us = (time.perf_counter_ns() - received_ns) // 1000
                    item = f"{line},pcus={elapsed_us}"
                await ws.send_str(item)
        except (ConnectionError, OSError, RuntimeError):
            await ws.close()

    async def ws_handler(self, request):
        ws = web.WebSocketResponse(heartbeat=20)
        await ws.prepare(request)
        outbox = asyncio.Queue(maxsize=OUTBOX_SIZE)
        self.clients[ws] = outbox
        outbox.put_nowait(self.status_json())
        sender = asyncio.create_task(self.send_queued(ws, outbox))
        try:
            async for msg in ws:
                if msg.type == WSMsgType.TEXT and "|" in msg.data:
                    idx, cmd = msg.data.split("|", 1)
                    if idx == "log":
                        self.log(cmd)
                    elif idx in ("0", "1") and re.fullmatch(r"probe(?:/[0-9]{1,5})?", cmd):
                        self.probe(int(idx), ws, cmd.partition("/")[2] or None)
                    elif idx in ("0", "1") and re.fullmatch(r"[rRp0-4a-dDyZWtxFf]{1,8}", cmd):
                        for char in cmd:
                            if char in "rR":
                                self.set_raw(int(idx), ws, char == "r")
                            else:
                                self.write(int(idx), char.encode("ascii"))
        finally:
            self.clients.pop(ws, None)
            for idx in range(MAX_PLAYERS):
                for tag, (owner, _, _) in list(self.probes[idx].items()):
                    if owner is ws:
                        del self.probes[idx][tag]
                self.set_raw(idx, ws, False)
            sender.cancel()
            await asyncio.gather(sender, return_exceptions=True)
        return ws


@web.middleware
async def no_cache(request, handler):
    resp = await handler(request)
    resp.headers["Cache-Control"] = "no-store"      # 開發中：改了檔案重新整理就生效
    return resp


async def index(request):
    return web.FileResponse(WEB_DIR / "index.html")


async def amain(args, controls=None):
    loop = asyncio.get_running_loop()
    model = read_model(args.local_model) if args.local_model else {}
    if args.local_model and not model:
        raise ValueError("本機模型需要同一支球拍的四類訓練資料")
    hub = Hub(loop, model)
    hub.controls = controls or {}
    wifi = None
    if not args.no_wifi:
        wifi = WifiInput(hub, args.wifi_board)
        try:
            await loop.create_datagram_endpoint(lambda: wifi, local_addr=(args.wifi_bind or "0.0.0.0", UDP_PORT))
            reach = Reach(UDP_PORT, lambda: tuple(hub.seats), wifi.welcome)
            wifi.hear = reach.hear
            reach.start()
        except OSError as e:
            if args.wifi_board:
                raise
            print(f"[Wi-Fi] 收不到無線球拍，UDP {UDP_PORT} 打不開（別的遊戲程式還開著？）：{e}")
            wifi = None
    if not args.no_serial and not args.wifi_board:
        hub.scanned = False
        threading.Thread(target=hub.scan_forever, daemon=True).start()
    if args.no_ble or args.wifi_board:
        pass
    elif BleakScanner is None:
        print("[BLE] 沒有安裝 bleak，只使用 USB 序列埠（要用無線請執行 py -3 -m pip install bleak）")
    else:
        asyncio.ensure_future(hub.ble_forever())

    app = web.Application(middlewares=[no_cache])
    app.router.add_get("/", index)
    app.router.add_get("/ws", hub.ws_handler)
    app.router.add_static("/", WEB_DIR)

    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", args.port).start()
    url = f"http://localhost:{args.port}/"
    print(f"遊戲頁面: {url}   訊號監看: {url}monitor.html   (Ctrl+C 結束)")
    if not args.no_browser:
        webbrowser.open(url + ("?mode=1p" if getattr(args, "solo", False) else ""))
    while True:
        await asyncio.sleep(1.0 if wifi else 3.0)
        if wifi:
            wifi.expire()
        hub.broadcast(hub.status_json())        # 定期送狀態：順便讓瀏覽器發現網頁有沒有更新


def in_use(port):
    """遊戲是不是已經開著：再開一個會搶同一個埠、同一支球拍，錯誤訊息又長又看不懂，所以先檢查。"""
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--wifi-bind", type=lambda s: str(ipaddress.IPv4Address(s)),
                    help="只收 --wifi-board 指定的球拍，在這個本機 IPv4 聽 UDP 8767")
    ap.add_argument("--wifi-board", action="append", default=[], type=str.upper,
                    help="球拍 UID，依玩家順序指定一或兩次")
    ap.add_argument("--local-model", help="含四類揮拍訓練資料的本機 JSONL")
    ap.add_argument("--no-serial", action="store_true", help="不使用 USB 序列埠（測試無線用）")
    ap.add_argument("--no-wifi", action="store_true", help="不收 Wi-Fi 球拍")
    ap.add_argument("--no-ble", action="store_true", help="不使用藍牙")
    args = ap.parse_args()
    if args.wifi_bind or args.wifi_board:
        if (args.no_wifi or not args.wifi_bind or not 1 <= len(args.wifi_board) <= MAX_PLAYERS or
            len(set(args.wifi_board)) != len(args.wifi_board) or
            any(not re.fullmatch("[A-F0-9]{8}", uid) for uid in args.wifi_board)):
            ap.error("Wi-Fi 模式需要 --wifi-bind 和一或兩個不同的八位球拍 UID")
    if in_use(args.port):
        url = f"http://localhost:{args.port}/"
        print(f"遊戲已經開著了，網頁在 {url}\n要重開的話，先關掉原本那個黑色視窗；找不到視窗就重新啟動電腦。")
        if not args.no_browser:
            webbrowser.open(url)
        return
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
