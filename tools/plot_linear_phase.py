"""
plot_linear_phase.py - 說明「為什麼 FIR 係數對稱 → 線性相位 → 波形不變形」的示意圖（報告 / 簡報用）。

    python tools/plot_linear_phase.py      # 輸出 docs/fir_linear_phase.png

比較對象：
  * 韌體實際用的 8-tap 對稱 FIR（filter.c 的係數）
  * 截止頻率相同的 2 階 Butterworth IIR（常見的「非對稱」低通，相位不是線性）
"""
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy import signal

plt.rcParams["font.family"] = ["Microsoft JhengHei", "sans-serif"]
plt.rcParams["axes.unicode_minus"] = False

FS = 208.0
H_FIR = np.array([149, 1315, 5300, 9620, 9620, 5300, 1315, 149]) / 32768.0
B_IIR, A_IIR = signal.butter(2, 25.0, fs=FS)

GREEN, GREY, ORANGE, INK = "#1F8A5B", "#7A9A90", "#FF7A45", "#0E2B23"

fig, axes = plt.subplots(1, 3, figsize=(16, 4.8))

# ---- (1) 係數對稱 ----
ax = axes[0]
k = np.arange(8)
ax.bar(k, H_FIR * 32768, color=GREEN, width=0.6)
ax.axvline(3.5, color=ORANGE, ls="--", lw=1.5)
for i in range(4):
    ax.annotate("", xy=(7 - i, 10400 - i * 700), xytext=(i, 10400 - i * 700),
                arrowprops=dict(arrowstyle="<->", color=GREY, lw=1))
ax.text(3.5, 11300, "對稱中心（第 3.5 筆）", ha="center", color=ORANGE, fontsize=11)
for i, v in enumerate(H_FIR * 32768):
    ax.text(i, v + 250, f"{int(round(v))}", ha="center", fontsize=9, color=INK)
ax.set_xticks(k, [f"h{i}" for i in k])
ax.set_ylim(0, 12000)
ax.set_title("① 我們的 8 個係數：左右對稱\nh0=h7、h1=h6、h2=h5、h3=h4", fontsize=12)
ax.set_ylabel("Q15 係數值")

# ---- (2) 揮拍波形經過兩種濾波 ----
ax = axes[1]
t = np.arange(0, 0.45, 1 / FS)
# 仿揮拍角速度：小幅引拍（負）+ 快速主揮拍尖峰
x = -250 * np.exp(-((t - 0.12) / 0.035) ** 2) + 1200 * np.exp(-((t - 0.22) / 0.022) ** 2)
y_fir = signal.lfilter(H_FIR, 1.0, x)
y_iir = signal.lfilter(B_IIR, A_IIR, x)
delay = 3.5 / FS
ax.plot(t * 1000, x, color=INK, lw=1.2, ls=":", label="原始揮拍")
ax.plot((t - delay) * 1000, y_fir, color=GREEN, lw=2.2, label="對稱 FIR（往前平移 17 ms 對齊）")
# IIR 用峰值對齊，看形狀差異
shift = (np.argmax(y_iir) - np.argmax(x)) / FS
ax.plot((t - shift) * 1000, y_iir, color=ORANGE, lw=2, label="非對稱 IIR（峰值對齊後）")
ax.set_xlim(40, 330)
ax.set_xlabel("時間 (ms)")
ax.set_ylabel("角速度 (dps)")
ax.set_title("② 濾波後的揮拍波形\n對稱 FIR：只平移不變形；2 階 IIR：變形很小、延遲較短", fontsize=12)
ax.legend(fontsize=9, loc="upper left")

# ---- (3) 每個頻率被延遲多久（群延遲） ----
ax = axes[2]
w, gd_fir = signal.group_delay((H_FIR, [1.0]), w=512, fs=FS)
_, gd_iir = signal.group_delay((B_IIR, A_IIR), w=512, fs=FS)
ax.plot(w, gd_fir / FS * 1000, color=GREEN, lw=2.5, label="對稱 FIR：全部 16.8 ms")
ax.plot(w, gd_iir / FS * 1000, color=ORANGE, lw=2, label="非對稱 IIR：頻率不同、延遲不同")
ax.axvspan(0, 25, color=GREEN, alpha=0.08)
ax.text(12.5, 1.5, "揮拍主要的\n頻率範圍", ha="center", fontsize=10, color=GREEN)
ax.set_xlim(0, 60)
ax.set_ylim(0, 30)
ax.set_xlabel("頻率 (Hz)")
ax.set_ylabel("延遲 (ms)")
ax.set_title("③ 每個頻率被延遲多久\n延遲都一樣 → 各成分一起平移 → 波形不變形", fontsize=12)
ax.legend(fontsize=9, loc="upper right")

for a in axes:
    a.spines[["top", "right"]].set_visible(False)
fig.tight_layout()
out = Path(__file__).resolve().parent.parent / "docs" / "fir_linear_phase.png"
fig.savefig(out, dpi=140)
print("saved", out)
