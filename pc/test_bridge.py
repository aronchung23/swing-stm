"""執行 py -3 -m unittest discover -s pc -p test_bridge.py。"""
import asyncio
from contextlib import redirect_stdout
import io
import socket
import unittest
from unittest import mock

import bridge
from bridge import Hub, OUTBOX_SIZE, TELEMETRY_LIMIT


class Socket:
    def __init__(self):
        self.closed = False
        self.sent = []

    async def close(self, **kwargs):
        self.closed = True

    async def send_str(self, text):
        self.sent.append(text)


class OpenTwiceTest(unittest.TestCase):
    def start(self, port, *options):
        """像 start.bat 那樣開遊戲，回傳印了什麼、開了哪個網頁、有沒有真的啟動。"""
        text, pages, started = io.StringIO(), [], []

        async def game(args):
            started.append(args.port)

        with mock.patch.object(bridge, "amain", game), mock.patch.object(bridge.webbrowser, "open", pages.append), \
             mock.patch("sys.argv", ["bridge.py", "--port", str(port), *options]), redirect_stdout(text):
            bridge.main()
        return text.getvalue(), pages, started

    def test_second_start_opens_the_page_instead_of_failing(self):
        with socket.socket() as other:
            other.bind(("127.0.0.1", 0))
            other.listen()
            port = other.getsockname()[1]
            text, pages, started = self.start(port)
            self.assertIn("已經開著了", text)
            self.assertEqual((pages, started), ([f"http://localhost:{port}/"], []))
            self.assertEqual(self.start(port, "--no-browser")[1:], ([], []))
        self.assertEqual(self.start(port), ("", [], [port]))           # 關掉之後就能正常開


class BroadcastTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.hub = Hub(asyncio.get_running_loop())
        self.game, self.monitor = Socket(), Socket()
        for ws in (self.game, self.monitor):
            self.hub.clients[ws] = asyncio.Queue(OUTBOX_SIZE)

    async def test_raw_subscription_is_per_board_and_game_events_stay_ordered(self):
        self.hub.set_raw(0, self.monitor, True)
        self.hub.broadcast_lines(["0|R,1", "1|R,1", "1|G,42", "1|H,42"])
        self.hub.set_raw(0, self.monitor, False)
        self.hub.broadcast("0|R,2")
        for ws, expected in ((self.game, ["1|G,42", "1|H,42"]),
                             (self.monitor, ["0|R,1", "1|G,42", "1|H,42"])):
            sender = asyncio.create_task(self.hub.send_queued(ws, self.hub.clients[ws]))
            await asyncio.sleep(0)
            self.assertEqual(ws.sent, expected)
            sender.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await sender

    async def test_one_stalled_client_cannot_exhaust_another_clients_queue(self):
        self.hub.set_raw(0, self.monitor, True)
        for n in range(2000):
            self.hub.broadcast(f"0|R,{n}")
        slow = self.hub.clients[self.monitor]
        self.assertEqual(slow.qsize(), TELEMETRY_LIMIT)
        self.assertTrue(self.hub.clients[self.game].empty())
        self.hub.broadcast_lines(["0|G,42", "0|H,42"])
        for _ in range(TELEMETRY_LIMIT):
            slow.get_nowait()
        self.assertEqual([slow.get_nowait(), slow.get_nowait()], ["0|G,42", "0|H,42"])
        for n in range(OUTBOX_SIZE + 1):
            self.hub.broadcast(f"0|B,{n}")
            self.hub.clients[self.game].get_nowait()
        await asyncio.sleep(0)
        self.assertTrue(self.monitor.closed)
        self.assertFalse(self.game.closed)

    async def test_probe_matches_its_requester_and_uses_receive_time(self):
        sent = []
        self.hub.write = lambda idx, data: sent.append((idx, data))
        self.hub.probe(0, self.monitor)
        self.hub.probe(0, self.game)
        self.assertEqual(sent, [(0, b"!")])
        start = self.hub.probes[0][33][1]
        self.hub.broadcast("0|L,165,34,0,0,0,0,0,0,0,0", start+100_000)
        self.assertTrue(self.hub.clients[self.monitor].empty())
        self.hub.broadcast("0|L,166,33,0,0,0,0,0,0,0,0", start+215_000)
        line, _ = self.hub.clients[self.monitor].get_nowait()
        self.assertTrue(line.endswith(",rttus=215"))
        self.assertTrue(self.hub.clients[self.game].empty())
        self.assertFalse(self.hub.probes[0])

    async def test_missing_reply_does_not_block_later_probes(self):
        for n in range(3):
            self.hub.probe(0, self.game, n)
        for tag in (35, 33, 35):
            self.hub.broadcast(f"0|L,123,{tag},0,0,0,0,0,0,0,0", self.hub.probes[0][34][1]+500_000)
        q = self.hub.clients[self.game]
        self.assertEqual([q.get_nowait()[0].split("trial=")[1] for _ in range(2)], ["2","0"])
        self.assertTrue(q.empty())
        self.assertEqual(list(self.hub.probes[0]), [34])
