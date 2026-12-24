# 揮出 STM！用兩塊 STM32 打體感羽球

電工實驗（嵌入式系統）期末專題。兩塊 STM32 IoT node（B-L475E-IOT01A）就是兩支球拍：板子用 FreeRTOS 取樣、濾波、判斷揮拍，經 Wi-Fi 傳到電腦，在 3D 球場上即時對打。

[![拿著 STM32 板子對打](docs/demo.gif)](https://youtu.be/Rr0_NMjA5PQ)

| 內容 | 連結 |
|---|---|
| 示範影片 | [YouTube](https://youtu.be/Rr0_NMjA5PQ) |
| 展示網頁（遊戲直接在瀏覽器執行，電腦對電腦） | [aronchung23.github.io/swing-stm](https://aronchung23.github.io/swing-stm/) |
| 書面報告（動機、作法、成果、參考資料） | [docs/report.pdf](docs/report.pdf) |
| 投影片 | [docs/slides.pptx](docs/slides.pptx) |
| 原始碼 | [球拍韌體](firmware/Src) · [電腦端與遊戲](pc) · [量測與測試工具](tools) |

更多細節：[問題與解法](docs/問題統計與解法.md) · [課堂技術對照](docs/課堂技術對照.md) · [開發紀錄](docs/開發紀錄.md)

## 動機

B-L475E-IOT01A 上已經有六軸感測器和無線模組。我們想知道，不加別的零件，能不能只用這塊板子做出可以真的揮拍的羽球。揮拍只有零點幾秒，取樣不能中斷，運算不能太慢，結果還要用無線送出去，這些正好是嵌入式系統的難處。

## 系統架構

```mermaid
flowchart TB
  subgraph B["STM32 球拍 × 2（FreeRTOS）"]
    direction LR
    IMU["LSM6DSL<br/>208 Hz"] -->|中斷| S["Sensor<br/>取樣"]
    S -->|佇列| D["DSP<br/>濾波、姿態、揮拍偵測、DTW"]
    D -->|佇列| W["Wi-Fi<br/>SPI + DMA"]
  end
  subgraph P["電腦"]
    direction LR
    BR["bridge.py<br/>橋接"] -->|WebSocket| G["three.js 遊戲<br/>擊球判定、球路、對手、繪圖"]
  end
  B -->|UDP 8767| P
```

| STM32 負責 | 電腦負責 |
|---|---|
| 感測、訊號處理、揮拍偵測與分類、傳輸 | 擊球判定、羽球物理、電腦對手、畫面 |

## 開機自動連線

兩支球拍都是韌體 26。教過一次後，通電就會自己加入 Wi-Fi、找到電腦。最多記 4 個網路，照設定的優先順序找，例如手機熱點 → 實驗室 → 家裡。

```mermaid
flowchart LR
  A["通電"] --> B["讀 Flash<br/>最多 4 個網路"] --> C["加入看得到、<br/>最優先的 Wi-Fi"] --> D["用 UDP 找電腦"] --> E["開始傳送揮拍"]
  C -. 加入失敗，換下一個 .-> C
  D -. 找不到電腦，換下一個 .-> C
  E -. 斷線 .-> C
  E -. 電腦沒有回應 .-> D
```

| 黃燈 | 意思 |
|---|---|
| 不亮 | 還沒設定網路 |
| 快閃 | 正在加入網路 |
| 亮著，每秒暗一下 | 已連上網路，正在找電腦 |
| 恆亮 | 可以打球 |

在 iPhone 熱點上，兩支球拍各重開 10 次，20 次都自己連上遊戲，花 1.8～7.8 秒，中位數 2.4 秒。

> 板子不存密碼原文，但 Flash 裡有網路名稱和未加密的連線金鑰。清除方式：`.\tools\python.cmd tools\wifi_setup.py COM5 --forget`

## 快速開始

以下命令在 Windows 的 PowerShell 執行，都在專案根目錄下。

**1. 下載並安裝套件**（Python 3.11）

```powershell
git clone https://github.com/aronchung23/swing-stm.git
cd swing-stm
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

**2. 沒有板子也能玩**

```powershell
.\start.bat
```

瀏覽器會開啟 <http://localhost:8765/>。玩家 1 按 `空白鍵` 揮拍，用 `W` `A` `S` `D` 控制；玩家 2 按 `Enter`，用方向鍵控制。

**3. 第一次使用球拍**：先[燒錄韌體](#建置與燒錄)，用 USB 接上球拍，把 `COM5 COM6` 換成裝置管理員顯示的埠號。

```powershell
.\tools\python.cmd tools\wifi_setup.py COM5 COM6 --places
```

照優先順序輸入 Wi-Fi 名稱和密碼，最多 4 個，人不用在現場。只有一支球拍就只寫一個埠號。模組只支援 2.4 GHz，不支援要登入帳號的網路。想從清單挑網路，改用 `.\start_wifi.bat --ports COM5 COM6`。

**4. 之後每次**：電腦連上同一個網路，點兩下 `start.bat`，球拍通電後先平放 2 秒（讓陀螺儀歸零），等黃燈恆亮。防火牆要允許 UDP 8767。

**5. 校正**：依畫面操作。藍色按鈕短按是重新對準螢幕，長按是重新校正。揮法可以先看[動作教學頁](pc/web/coach.html)（遊戲啟動後開 <http://localhost:8765/coach.html>）。

<details>
<summary>改用行動電源</summary>

拔掉所有 USB，把 JP4 移到 `5V_USB_FS`（第 5、6 腳），行動電源接 CN9。這個接法依據 ST 手冊 UM2153，已用一支球拍打完 8 局。

![行動電源接法](docs/行動電源接法.png)

</details>

## 對應課程要求

| 主題 | 做法 | 程式 |
|---|---|---|
| RTOS 多工 | 5 個應用執行緒、優先權、message queue、semaphore、mutex、thread flags、software timer | [app.c](firmware/Src/app.c) |
| 感測與中斷 | 資料備妥中斷觸發 208 Hz 取樣，並記下時間 | [app_sensor.c](firmware/Src/app_sensor.c) |
| 訊號處理 | Q15 FIR、零偏校正、Mahony 姿態、CUSUM | [filter.c](firmware/Src/filter.c) · [dsp.c](firmware/Src/dsp.c) |
| 動作辨識 | 板上 DTW + 1-NN：高手、低手、平抽、反手 | [dtw.c](firmware/Src/dtw.c) |
| 無線通訊 | Wi-Fi UDP，封包有序號，並附上前一包以補回遺失資料 | [app_wifi.c](firmware/Src/app_wifi.c) |
| 省電與最佳化 | DMA、WFI、tickless idle、感測器低功耗 | [wifi_spi.c](firmware/Src/wifi_spi.c) · [imu.c](firmware/Src/imu.c) |

更多對照：[課堂技術對照](docs/課堂技術對照.md) · [課堂觀念用在哪裡](docs/問題統計與解法.md#2-課堂觀念用在哪裡)

## 實測結果

| 項目 | 結果 | 條件 |
|---|---|---|
| 手機熱點自動連線 | 0/10 → 20/20，中位數 2.4 秒 | 兩塊板重開晶片，iPhone 熱點，韌體 26 |
| 板端讀取＋處理＋排隊等傳送 | 最大 3.59 ms，小於 4.8 ms 取樣週期 | 722 次揮拍，韌體 22，USB，不含實際傳輸 |
| 取樣 208 Hz | 真人打 1,303 秒，一筆都沒漏 | 一塊板，韌體 26，行動電源加手機熱點 |
| CPU 忙碌（100% 減睡眠） | 21.8% → 8.4%；沒人打時 0.2% | 同一版程式，只換新舊兩套驅動（輪詢 → 中斷與 DMA），放在桌上；待機是韌體 26 |
| Q15 濾波，每軸一筆 | 179 → 60 個週期 | CMSIS-DSP 與對稱加展開比較，[量測方法](tools/cycle_bench/README.md) |
| Wi-Fi 封包缺口 | 275 個補回 255 個，剩約 0.16% | 兩塊板 120 秒，韌體 22 |
| 打到的球落在場內 | 80% → 95% | 重播真人的 1,430 拍，新舊規則比較，不是重新打 |

處理器電流用三用電表量過：完全不睡 16.8 mA、正常使用 10.4 mA（少 38%）、待機 8.9 mA（[接法](docs/量電流接法.png)）。尚未量測：整塊板含 Wi-Fi 的電流、真人揮拍的辨識率。

## 建置與燒錄

需要 [STM32CubeCLT](https://www.st.com/en/development-tools/stm32cubeclt.html)（測試版本 1.22.0），以及放在下列位置的 STM32CubeL4 v1.18.2：

```powershell
git clone --depth 1 --branch v1.18.2 --filter=blob:none --sparse https://github.com/STMicroelectronics/STM32CubeL4 "$HOME\STM32Cube\Repository\STM32Cube_FW_L4_V1.18.2"
cd "$HOME\STM32Cube\Repository\STM32Cube_FW_L4_V1.18.2"
git sparse-checkout set Drivers/CMSIS Projects/B-L475E-IOT01A/Applications/WiFi Projects/B-L475E-IOT01A/Applications/BLE/Common
git submodule update --init --depth 1 Drivers/STM32L4xx_HAL_Driver Drivers/CMSIS/Device/ST/STM32L4xx Drivers/BSP/B-L475E-IOT01 Middlewares/Third_Party/FreeRTOS
```

回到專案根目錄，確認 `cmake`、`ninja`、`arm-none-eabi-gcc`、`STM32_Programmer_CLI` 都在 PATH：

```powershell
STM32_Programmer_CLI -l stlink
powershell -ExecutionPolicy Bypass -File tools\flash.ps1 -SerialNumber 上一行列出的序號
```

這會建置並燒錄 Wi-Fi 版。加上 `-Ble` 則改用藍牙版。

## 測試

需要 GCC、Node.js 24 和 Python 3.11，不需要板子：

```powershell
.\tools\python.cmd -X utf8 tools\run_tests.py
```

內容包括訊號處理、DTW、Wi-Fi 韌體模擬、橋接程式、遊戲物理與實測資料重播。沒有 STM32CubeL4 時會略過 Wi-Fi 韌體模擬。

## 檔案結構

```text
firmware/   STM32 韌體與 C 測試
pc/         橋接程式；web/ 是遊戲、訓練頁和監看頁
tools/      燒錄、網路設定、量測與測試工具
docs/       報告、開發紀錄、實測資料與圖片
```

## 參考資料與授權

- 硬體：[B-L475E-IOT01A](https://www.st.com/en/evaluation-tools/b-l475e-iot01a.html)、[LSM6DSL](https://www.st.com/resource/en/datasheet/lsm6dsl.pdf)、[AN5040](https://www.st.com/resource/en/application_note/an5040-lsm6dsl-alwayson-3d-accelerometer-and-3d-gyroscope-stmicroelectronics.pdf)
- 韌體：[STM32CubeL4](https://github.com/STMicroelectronics/STM32CubeL4)、[CMSIS-RTOS2](https://arm-software.github.io/CMSIS_6/latest/RTOS2/index.html)
- 處理器：[Arm Cortex-M4 TRM r0p1](https://developer.arm.com/documentation/100166/0001)、[STM32L475 資料手冊](https://www.st.com/resource/en/datasheet/stm32l475vg.pdf)、[開發板手冊 UM2153](https://www.st.com/resource/en/user_manual/um2153-discovery-kit-for-iot-node-multichannel-communication-with-stm32l4-stmicroelectronics.pdf)
- 演算法：P. Granjon, [The CuSum algorithm – a small review](https://hal.science/hal-00914697), 2013；P. Senin, *Dynamic Time Warping Algorithm Review*, 2008
- 羽球的空氣阻力：L.-M. Chen et al., [A study of shuttlecock's trajectory in badminton](https://jssm.org/jssm-08-657.xml-Fulltext), 2009；C. Cohen et al., [The physics of badminton](https://core.ac.uk/download/47088083.pdf), 2015
- 畫面：[three.js](https://threejs.org/) r160（MIT）

`firmware/` 內有 ST 與 Arm 的啟動檔、設定範本和連結檔，依各檔案原本的 BSD-3-Clause 或 Apache-2.0 授權。
