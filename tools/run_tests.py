r"""Offline regression suite. Run from anywhere with tools\python.cmd tools\run_tests.py."""
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]


def run(*args):
    print(">", *args, flush=True)
    subprocess.run(args, cwd=ROOT, check=True)


def wifi_test():
    """韌體的 Wi-Fi 程式接上假的模組在電腦上跑（要用到 ST 的驅動原始檔）。"""
    st = Path.home() / "STM32Cube/Repository/STM32Cube_FW_L4_V1.18.2/Projects/B-L475E-IOT01A/Applications/WiFi"
    if not st.is_dir():
        print("略過 Wi-Fi 韌體測試：找不到", st, flush=True)
        return
    with TemporaryDirectory() as tmp:
        exe = Path(tmp) / "test_wifi.exe"
        run("gcc", "-O2", "-w", "-DRACKET_WIFI", "-Ifirmware/test/host", "-Ifirmware/Inc", f"-I{st}/Common/Inc",
            f"-I{st}/WiFi_Client_Server/Inc", "firmware/test/test_wifi.c", "firmware/Src/wifi_spi.c",
            "firmware/Src/store.c", "firmware/Src/wpa_key.c", "-o", exe)
        run(exe)


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        for test, source in (("test_dsp","dsp"), ("test_dtw","dtw"), ("test_uart_ring",None),
                             ("replay_swing","dsp"), ("replay_returns","dsp")):
            exe = Path(tmp) / (test + ".exe")
            extra = [f"firmware/Src/{source}.c"] if source else []
            run("gcc", "-Wall", "-Wextra", "-O2", "-Ifirmware/Inc", f"firmware/test/{test}.c",
                *extra, "-lm", "-o", exe)
            run(exe)
    wifi_test()
    run(sys.executable, "-X", "utf8", "-m", "unittest", "discover", "-s", "pc")
    # 遊戲邏輯測試互不相干，同時跑（physics 約 15 秒，其他更短），輸出照順序印
    tests = [("node", f"pc/web/js/{name}.test.mjs") for name in ("input", "heading", "physics", "sim", "check", "page", "stance", "serve")]
    jobs = [subprocess.Popen(cmd, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for cmd in tests]
    failed = []
    for cmd, job in zip(tests, jobs):
        out = job.communicate()[0]
        print(">", *cmd, flush=True)
        sys.stdout.buffer.write(out)
        sys.stdout.flush()
        if job.returncode:
            failed.append(cmd[1])
    if failed:
        sys.exit("沒通過：" + "、".join(failed))
