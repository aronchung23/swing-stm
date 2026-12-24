"""
design_fir.py - 設計韌體 filter.c 用的 Q15 FIR 低通係數，並印出頻率響應。

    python tools/design_fir.py            # 印出係數與增益
    python tools/design_fir.py --plot     # 另存頻率響應圖 fir_response.png（報告用）

設計：窗函數法（Hamming），fs = 208 Hz，截止 25 Hz，8 taps（線性相位，延遲 3.5 筆 = 17 ms）。
taps 取偶數且係數對稱，韌體可以把成對輸入先相加，8 次乘法變 4 次。
"""
import argparse

import numpy as np

FS = 208.0
FC = 25.0
TAPS = 8


def design():
    n = np.arange(TAPS) - (TAPS - 1) / 2
    h = np.sinc(2 * FC / FS * n) * np.hamming(TAPS)
    h /= h.sum()
    half = np.round(h[: TAPS // 2] * 32768).astype(int)
    half[-1] += 16384 - half.sum()            # 讓總和剛好 32768（直流增益 = 1）
    return np.concatenate([half, half[::-1]])


def response(q, freqs):
    k = np.arange(len(q))
    return np.array([abs(np.sum(q / 32768 * np.exp(-2j * np.pi * f / FS * k))) for f in freqs])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plot", action="store_true")
    args = ap.parse_args()

    q = design()
    print("Q15 係數:", ", ".join(map(str, q)), f"(總和 {q.sum()})")
    for f, g in zip([0, 10, 25, 40, 60, 80, 104], response(q, [0, 10, 25, 40, 60, 80, 104])):
        print(f"  {f:5.0f} Hz: {20 * np.log10(max(g, 1e-9)):7.1f} dB")

    if args.plot:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        f = np.linspace(0, FS / 2, 400)
        plt.figure(figsize=(7, 3.6))
        plt.plot(f, 20 * np.log10(np.maximum(response(q, f), 1e-6)))
        plt.axvline(FC, color="gray", ls="--", lw=0.8)
        plt.ylim(-80, 5)
        plt.xlabel("Frequency (Hz)")
        plt.ylabel("Gain (dB)")
        plt.title(f"{TAPS}-tap Q15 FIR low-pass, fs={FS:.0f} Hz, fc={FC:.0f} Hz")
        plt.grid(alpha=0.3)
        plt.tight_layout()
        plt.savefig("fir_response.png", dpi=150)
        print("已存 fir_response.png")


if __name__ == "__main__":
    main()
