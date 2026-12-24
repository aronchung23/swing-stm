"""啟動和斷線時的處理：什麼時候可以直接開始、什麼時候才要問密碼；斷線後電腦重送網路設定，並告訴頁面該做什麼。"""
import asyncio
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
import time
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from bridge import Hub
from wifi_input import WifiInput
import wifi_pair
import wifi_setup

HOME, SCHOOL = "192.0.2.9", "198.51.100.7"      # 電腦在兩個地方的位址
NAME, PASSWORD = "My-AP", "correct-horse"
FULL = wifi_setup.config_frame(wifi_pair.ipaddress.IPv4Address(HOME), NAME.encode(), PASSWORD.encode(), False)


class Clock:
    """假的時鐘：等 30 秒不用真的等。"""
    now = 1000.0
    def monotonic(self): return self.now
    def sleep(self, sec): self.now += sec


class Board:
    """假的板子，一頭是序列埠、一頭是 Wi-Fi，照韌體 22、24 或 25 的規則回答。
    joins：還要幾秒才連上（None = 這裡沒有它存的網路）。target：封包送去哪個位址（韌體 25 自己找，不看這個）。"""
    def __init__(self, clock, uid="78396912", fw=24, phase=None, joins=0, target=HOME, rest=False):
        self.clock, self.uid, self.fw, self.target, self.rest = clock, uid, fw, target, rest
        self.fixed, self.online_at = phase, None if joins is None else clock.now + joins
        self.out, self.got = [], []
        self.places = []                    # 記著的網路，最優先的在前（韌體 26）
        self.born, self.greeted = clock.now, False

    @property
    def phase(self):
        if self.fixed:
            return self.fixed
        if self.online_at is None:
            if self.fw < 25:
                return "retry"
            return ("joining", "joining", "checking", "no-known-ap")[int(self.clock.now - self.born) // 2 % 4]
        if self.clock.now < self.online_at:
            return "joining"
        return "online" if self.fw < 25 or self.greeted else "searching"

    def write(self, data):
        self.got.append(data)
        if data == b"~":
            self.out.append(f"V,{self.uid},{self.phase},0\n".encode())
        elif data == b"?":
            if self.phase == "menu-ready":
                self.out += [b"V,ssid," + NAME.encode().hex().encode() + b"\n", b"V,end\n"]
                self.fixed = "ready"
            elif self.phase == "ready" or (self.fw >= 24 and self.phase != "online"):
                self.out.append(b"V,checking\n")
                self.fixed = "menu-ready"
        elif data.startswith(b"@"):
            body = data[1:].strip().decode()
            if body.endswith("/keep"):
                self.out.append(b"V,queued\n" if self.fw >= 26 else b"V,invalid\n")
                self.places.insert(0, tuple(bytes.fromhex(x).decode() for x in body.split("/")[1:3]))
                return
            full = body.count("/") >= 2
            ok = full or (self.fw >= 24 and (body in ("list", "forget") or len(body) == 8))
            self.out.append(b"V,queued\n" if ok else b"V,invalid\n")
            if ok and body in ("list", "forget"):
                self.fixed = "menu-ready" if body == "list" else "ready"
            elif ok:
                self.fixed, self.online_at, self.greeted = None, self.clock.now + 8, False
                self.target = socket.inet_ntoa(bytes.fromhex(body[:8]))

    def readline(self):
        if self.out:
            return self.out.pop(0)
        self.clock.now += .1
        return b""

    def reset_input_buffer(self): self.out.clear()
    def close(self): pass
    def frames(self): return [d for d in self.got if d.startswith(b"@")]


class Air:
    """假的 UDP socket：連上線、而且送到這台電腦的板子才收得到。"""
    def __init__(self, clock, boards): self.clock, self.boards, self.turn = clock, boards, 0
    def __call__(self, *_): return self
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def bind(self, address): self.address = address[0]
    def settimeout(self, _): pass

    def sendto(self, data, _):
        for b in self.boards:
            if data.startswith(f"W!,{b.uid},".encode()):
                b.greeted = True

    def recvfrom(self, _):
        here = [b for b in self.boards if b.phase == "searching" or
                b.phase == "online" and (b.fw >= 25 or b.target == self.address)]
        self.clock.now += .1
        if not here:
            raise socket.timeout
        self.turn += 1
        b = here[self.turn % len(here)]
        if b.phase == "searching":
            return f"W?,{b.uid},{self.turn}\n".encode(), ("192.0.2.50", 8767)
        lines = f"W2,{b.uid},{self.turn},0,5000,0\nI,{b.uid},{b.fw},1,208,0,0,65,0,0\n"
        if not b.rest:
            lines += "Q,4990,10000,0,0,0,0,1000\n"
        return lines.encode(), ("192.0.2.50", 1)


def control(**state):
    """不開序列埠的 Control，send 只記下送了什麼。"""
    c = wifi_pair.Control.__new__(wifi_pair.Control)
    c.port, c.uid, c.phase, c.online = "COM6", "78396912", "online", True
    c.frame, c.heard, c.rejoins, c.rejoin_at, c.fw = b"@secret\n", None, 0, 0.0, 24
    c.sent = []
    c.send = c.sent.append
    for key, value in state.items():
        setattr(c, key, value)
    return c


class RejoinTest(unittest.TestCase):
    def test_silent_board_that_claims_to_be_online_gets_its_settings_again(self):
        c = control()
        with mock.patch("builtins.print"):
            self.assertFalse(c.rejoin_if_silent("online", 1000))        # 遊戲還沒收到第一包
            c.heard = 1000.0
            self.assertFalse(c.rejoin_if_silent("online", 1005))
            self.assertEqual(c.sent, [])
            self.assertTrue(c.rejoin_if_silent("online", 1007))
            self.assertEqual(c.sent, [b"@secret\n", b"ft"])
            self.assertFalse(c.rejoin_if_silent("online", 1020))        # 重新加入要 8～15 秒，不要打斷
            self.assertTrue(c.rejoin_if_silent("online", 1033))
            self.assertEqual(c.rejoins, 2)
            c.heard = 1040.0
            self.assertFalse(c.rejoin_if_silent("online", 1040.5))
            self.assertEqual(c.rejoins, 0)

    def test_board_already_reconnecting_or_without_settings_is_left_alone(self):
        with mock.patch("builtins.print"):
            for phase in ("retry", "checking", "ap-seen", "joining", "ready"):
                c = control(heard=0.0)
                self.assertFalse(c.rejoin_if_silent(phase, 1000), phase)
                self.assertEqual(c.sent, [])
            for c in (control(heard=0.0, frame=None), control(heard=0.0, fw=25)):        # 韌體 25 自己會接回來
                self.assertFalse(c.rejoin_if_silent("online", 1000))
                self.assertEqual(c.sent, [])


    def test_rebooted_board_gets_credentials_again_only_if_typed_this_session(self):
        for frame, sent in ((FULL, [FULL]), (b"@c0000209\n", []), (None, [])):
            c = control(frame=frame)
            del c.send
            c.ser, c.lock = Board(Clock(), phase="ready"), wifi_pair.threading.Lock()
            c.stop = mock.Mock(wait=mock.Mock(side_effect=[False, True]))
            with mock.patch("builtins.print"):
                c.watch()
            self.assertEqual(c.ser.frames(), sent)


class LaunchTest(unittest.TestCase):
    """start_wifi.bat 從頭跑到遊戲開始。"""
    def setUp(self):
        self.clock = Clock()
        self.asked = []
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.last = Path(folder.name) / "logs" / "wifi_last.json"

    def board(self, **kw): return Board(self.clock, **kw)

    def launch(self, ports, powered=(), here=(HOME,), answers=(), options=()):
        """ports：接在 USB 上的板子。powered：只接電源的板子。answers：畫面問問題時依序打的字。"""
        net = SimpleNamespace(socket=Air(self.clock, [*ports.values(), *powered]), timeout=socket.timeout,
                              AF_INET=0, SOCK_DGRAM=0, gethostname=str, gethostbyname_ex=lambda _: ("", [], list(here)))
        answers, played = list(answers), []

        def ask(text):
            self.asked.append(text)
            return answers.pop(0)

        async def play(args, boards):
            played.extend(boards)

        names = [*ports, *(["COM5", "COM6"][k] for k in range(2) if ["COM5", "COM6"][k] not in ports)]
        names = sorted(names)[-(len(ports) + len(powered)):]
        argv = ["wifi_pair.py", "--ports", *names, *(["--solo"] if len(names) == 1 else []), *options]
        text = io.StringIO()
        with mock.patch.object(wifi_pair.bridge, "in_use", lambda port: False), \
             mock.patch.multiple(wifi_pair, socket=net, time=self.clock, run_game=play, LAST_RUN=self.last), \
             mock.patch.multiple(wifi_setup, socket=net, time=self.clock), \
             mock.patch.object(wifi_pair.serial, "Serial", lambda port, *_, **__: ports[port]), \
             mock.patch.object(wifi_pair.list_ports, "comports", lambda: [SimpleNamespace(device=p) for p in ports]), \
             mock.patch.object(wifi_pair.getpass, "getpass", ask), mock.patch("builtins.input", ask), \
             mock.patch.object(sys, "argv", argv), redirect_stdout(text):
            wifi_pair.main()
        return text.getvalue(), played

    def test_game_still_open_is_explained_before_touching_the_rackets(self):
        opened = []
        with mock.patch.object(wifi_pair.bridge, "in_use", lambda port: port == 8765), \
             mock.patch.object(wifi_pair.serial, "Serial", lambda port, *_, **__: opened.append(port)), \
             mock.patch.object(sys, "argv", ["wifi_pair.py"]), self.assertRaisesRegex(RuntimeError, "遊戲還開著"):
            wifi_pair.main()
        self.assertEqual(opened, [])

    def test_racket_that_joined_by_itself_starts_the_game_without_questions(self):
        for kw in ({}, {"joins": 12}, {"rest": False, "joins": 3}):       # 早就連上、還要 12 秒、快好了
            b = self.board(**kw)
            _, played = self.launch({"COM6": b})
            self.assertEqual(([p.uid for p in played], self.asked, b.frames()), ([b.uid], [], []))
            self.assertEqual(played[0].frame, b"@c0000209\n")            # 斷線時重送的只有位址，沒有密碼

    def test_new_pc_address_is_told_to_new_firmware_without_the_password(self):
        b = self.board(target=HOME)
        text, played = self.launch({"COM6": b}, here=[SCHOOL])
        self.assertEqual((b.frames(), self.asked), ([b"@c6336407\n"], []))
        self.assertIn("新的位址", text)
        self.assertEqual(len(played), 1)

    def test_old_firmware_still_asks_and_is_not_kept_waiting(self):
        for kw in ({"phase": "ready"}, {"target": SCHOOL}):              # 剛開機沒有設定、電腦換了位址
            self.asked.clear()
            b = self.board(fw=22, **kw)
            start = self.clock.now
            _, played = self.launch({"COM6": b}, answers=["1", PASSWORD] if "phase" in kw else [NAME, PASSWORD])
            self.assertEqual(b.frames()[-1], FULL)
            self.assertEqual((len(self.asked), played[0].frame), (2, FULL))
            self.assertLess(self.clock.now - start, 25)

    def test_new_firmware_in_a_new_place_lists_networks_and_takes_new_settings(self):
        for fw, patience in ((24, 60), (25, 25)):                         # 韌體 25 掃描過就會說這裡沒去過，不用等滿 30 秒
            b = self.board(joins=None, fw=fw)                             # 存的網路在這裡不存在，一直重試
            start = self.clock.now
            _, played = self.launch({"COM6": b}, answers=["1", PASSWORD])
            self.assertEqual((b.frames(), len(played)), ([FULL], 1))
            self.assertLess(self.clock.now - start, patience)

    def test_racket_that_finds_the_computer_needs_nothing_from_usb(self):
        for here in (HOME, SCHOOL):                                       # 電腦換了位址也一樣
            b = self.board(fw=25, joins=3)
            _, played = self.launch({"COM6": b}, here=[here])
            self.assertEqual((b.frames(), self.asked, played[0].frame, played[0].alone), ([], [], None, True))
        b = self.board(fw=25, joins=3, rest=True)                         # 接行動電源，沒有 USB
        _, played = self.launch({}, powered=[b])
        self.assertEqual((played[0].uid, played[0].wireless, b.got), (b.uid, True, []))

    def test_a_racket_nobody_asked_for_gets_no_answer(self):
        stranger = self.board(uid="733D681A", fw=25)
        with self.assertRaises(RuntimeError):
            self.launch({"COM6": self.board()}, powered=[])
            self.launch({}, powered=[stranger])                           # 等的是 COM6 那一支，來的是別支
        self.assertFalse(stranger.greeted)

    def test_powered_racket_without_usb_plays_after_it_was_seen_once(self):
        b = self.board(rest=True)                                         # 靜置中，只有心跳
        with self.assertRaisesRegex(RuntimeError, "第一次使用要先接 USB"):
            self.launch({}, powered=[b])
        self.launch({"COM6": self.board()})
        _, played = self.launch({}, powered=[b])
        self.assertTrue(played[0].wireless)
        self.assertEqual((played[0].uid, b.got, self.asked), (b.uid, [], []))

    def test_silent_racket_without_usb_says_what_the_yellow_light_means(self):
        self.launch({"COM6": self.board()})
        for b in (self.board(joins=None), self.board(target=SCHOOL)):
            with self.assertRaisesRegex(RuntimeError, "黃燈"):
                self.launch({}, powered=[b])
        self.assertEqual(self.asked, [])

    def test_two_rackets_one_on_usb_without_settings_one_on_a_power_bank(self):
        a, b = self.board(uid="733D681A"), self.board()
        self.launch({"COM5": a, "COM6": b})
        a, b = self.board(uid="733D681A", phase="ready"), self.board(rest=True)
        _, played = self.launch({"COM5": a}, powered=[b], answers=["1", PASSWORD])
        self.assertEqual([p.uid for p in played], ["733D681A", "78396912"])
        self.assertEqual((a.frames(), b.got), ([FULL], []))

    def test_only_the_address_and_board_numbers_are_remembered(self):
        self.launch({"COM6": self.board(phase="ready")}, answers=["1", PASSWORD])
        self.assertEqual(json.loads(self.last.read_text(encoding="utf-8")),
                         {"pc": HOME, "boards": {"COM6": "78396912"}})
        for broken in ("", "[]", '{"pc":"x","boards":{}}', '{"pc":null,"boards":1}', '{"pc":"192.0.2.9","boards":{"COM6":3}}'):
            self.last.write_text(broken, encoding="utf-8")
            with mock.patch.object(wifi_pair, "LAST_RUN", self.last):
                self.assertEqual(wifi_pair.last_run(), {"pc": None, "boards": {}})

    def test_last_address_is_reused_and_a_strange_place_asks(self):
        self.launch({"COM6": self.board()}, here=["10.0.0.1", HOME], answers=["2"])
        self.assertEqual(len(self.asked), 1)
        self.launch({"COM6": self.board()}, here=["10.0.0.1", HOME])
        self.assertEqual(len(self.asked), 1)                              # 記得上次選的
        self.launch({"COM6": self.board()}, here=["10.0.0.1", SCHOOL], answers=["2"])
        self.assertEqual(len(self.asked), 2)


class NetworkListTest(unittest.TestCase):
    def names(self, board, answer="1"):
        with mock.patch.object(wifi_setup, "time", board.clock), mock.patch("builtins.print"), \
             mock.patch("builtins.input", lambda _: answer):
            return wifi_setup.choose_network(board, board.phase)

    def test_racket_lists_networks_whatever_it_is_doing(self):
        for kw in ({"phase": "ready"}, {"joins": None}, {"joins": 0}, {"fw": 22, "phase": "ready"}):
            self.assertEqual(self.names(Board(Clock(), **kw)), NAME, kw)

    def test_old_firmware_that_cannot_list_falls_back_to_typing(self):
        for kw in ({"joins": 0}, {"joins": None}):
            b = Board(Clock(), fw=22, **kw)
            self.assertEqual(self.names(b, "typed"), "typed")
            self.assertLess(b.clock.now - Clock.now, 3)

    def test_teach_several_places_in_priority_order(self):
        typed = iter(["Phone", "Lab", "Home", ""])
        secrets = iter(["short", "phone-password", "lab-password", "home-password"])
        typed_again = iter(["Phone", "Phone", "Lab", "Home", ""])           # 第一個密碼太短，要重打
        for fw, names in ((26, typed_again), (25, typed)):
            boards, text = {p: Board(Clock(), fw=fw) for p in ("COM5", "COM6")}, io.StringIO()
            Board.__enter__, Board.__exit__ = lambda s: s, lambda s, *_: None
            passwords = secrets if fw == 26 else iter(["phone-password", "lab-password", "home-password"])
            with mock.patch.object(wifi_setup, "time", Clock()), redirect_stdout(text), \
                 mock.patch.object(wifi_setup.serial, "Serial", lambda port, *_, **__: boards[port]), \
                 mock.patch("builtins.input", lambda _: next(names)), \
                 mock.patch.object(wifi_setup.getpass, "getpass", lambda _: next(passwords)), \
                 mock.patch.object(sys, "argv", ["wifi_setup.py", "COM5", "COM6", "--places"]):
                try:
                    wifi_setup.main()
                except SystemExit as exc:
                    text.write(str(exc))
            if fw == 26:
                for b in boards.values():
                    self.assertEqual(b.places, [("Phone", "phone-password"), ("Lab", "lab-password"), ("Home", "home-password")])
                self.assertIn("Phone → Lab → Home", text.getvalue())
            else:
                self.assertIn("更新到 26", text.getvalue())
            self.assertNotIn("password", text.getvalue())

    def test_forget(self):
        for fw, message in ((24, "已清除"), (22, "不會存")):
            b, text = Board(Clock(), fw=fw), io.StringIO()
            b.__class__.__enter__, b.__class__.__exit__ = lambda s: s, lambda s, *_: None
            with mock.patch.object(wifi_setup, "time", b.clock), redirect_stdout(text), \
                 mock.patch.object(wifi_setup.serial, "Serial", lambda *_, **__: b), \
                 mock.patch.object(sys, "argv", ["wifi_setup.py", "COM6", "--forget"]):
                try:
                    wifi_setup.main()
                except SystemExit as exc:
                    text.write(str(exc))
            self.assertIn(message, text.getvalue())


class StatusTest(unittest.IsolatedAsyncioTestCase):
    async def test_page_learns_which_racket_is_missing_but_never_the_password(self):
        hub = Hub(asyncio.get_running_loop())
        c = control(rejoins=1)
        hub.controls = {c.uid: c}
        status = json.loads(hub.status_json())
        self.assertEqual(status["lost"], [{"idx": 0, "uid": c.uid, "link": "online", "usb": True,
                                           "rejoins": 1, "setup": True, "wireless": False}])
        self.assertNotIn("secret", hub.status_json())
        c.fw = 25                                             # 自己會接回來：頁面不必叫人重開 start_wifi.bat
        self.assertTrue(json.loads(hub.status_json())["lost"][0]["wireless"])
        c.fw = 24
        hub.controls = {c.uid: wifi_pair.Wireless("COM6", c.uid)}
        self.assertEqual(json.loads(hub.status_json())["lost"], [{"idx": 0, "uid": c.uid, "link": "wireless",
                         "usb": False, "rejoins": 0, "setup": False, "wireless": True}])
        hub.controls = {c.uid: c}
        wifi = WifiInput(hub, [c.uid])
        before = time.monotonic()
        wifi.datagram_received(b"W2,78396912,1,0,5000,0\nQ,4990,10000,0,0,0,0,1000\n", ("192.0.2.1", 1))
        self.assertGreaterEqual(c.heard, before)
        self.assertEqual(json.loads(hub.status_json())["lost"], [])


if __name__ == "__main__":
    unittest.main()
