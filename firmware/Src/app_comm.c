/*
 * app_comm.c - 通訊執行緒
 *
 * 從 q_tx 取出訊息，轉成一行 ASCII 送到 UART（ST-Link 虛擬 COM port）。
 * 之後要加 BLE / WiFi 只需要改這個檔案，其他執行緒不用動。
 *
 * 板子 -> PC：
 *   I,<uid>,<fw>,<calibrated>,<sample_hz>,<dropped>,<ble>,<ble_itv>,<ble_err>   每秒一次
 *       ble: 0 初始化中 1 失敗 2 廣播中 3 已連線 4 串流中；ble_itv: 連線間隔 (x1.25 ms)
 *   Q,<t>,<qw>,<qx>,<qy>,<qz>,<gyro_dps>,<acc_mg>            52Hz，四元數 x10000
 *   H,<t>,<peak_dps>,<wx>,<wy>,<wz>,<qw>,<qx>,<qy>,<qz>,<acc_mg>   揮拍事件
 *   B,<t>,<1|2>                                              按鈕：1=短按 2=長按
 *   C,<t>,<bx>,<by>,<bz>                                     零偏更新 (0.01 dps)
 *   R,<t>,<ax,ay,az mg>,<gx,gy,gz 0.1dps>,<fgx,fgy,fgz 0.1dps>,<cusum x100>   208Hz
 *   P,<t>,<sym_q15_ns>,<cmsis_q15_ns>,<cmsis_f32_ns>,<sym_f32_ns>,<direct_q15_ns>,<pipe_int_ns>,<pipe_flt_ns>,
 *       <pipe_ff_ns>,<swing_int_us>,<swing_fi16_us>,<swing_ff_us>
 *       FIR 執行時間（6 軸一筆）；direct = 不用對稱的整數 FIR；pipe_* = 每筆整段流程（整數 FIR / 浮點 FIR 存 int16 /
 *       浮點 FIR 存 float）；swing_* = 一次揮拍的辨識（正規化 + 比完 20 個樣板）：整數 / 浮點(從 int16) / 浮點(從 float)
 *   G,<t>,<class>,<best>,<second>,<d1>,<d2>,<d3>,<d4>,<us>,<age_ms>
 *       DTW 辨識：類別 0=不認得 1..4，各類距離（-1=沒樣板），耗時；age_ms = 這次揮拍的峰值其實是多久以前
 *       （弱的揮拍會先保留一下才送出）。緊接在後面的 H 是同一次揮拍
 *   T,<t>,<armed>,<n1>,<n2>,<n3>,<n4>,<saved>,<fix_us>,<f32_us>   樣板狀態：正在等哪一類、各類樣板數、
 *                                                            是否已存進 flash、DTW 比對一個樣板的時間（定點 / 浮點）
 *
 * PC -> 板子（單一字元）：
 *   r / R = 開 / 關原始資料串流    p = 回報 FIR 執行時間
 *   1..4 = 下一次揮拍錄成該類的樣板   0 = 取消   a..d = 清掉第 1..4 類   Z = 全部清掉
 *   W = 把樣板存進 flash   t = 回報樣板狀態   x = 不等揮拍，直接把目前的波形當成一次（測試用）
 *   m（只限 USB，v23 起）= 每個執行緒用掉的 CPU 時間：
 *       M,<名稱>,<優先權>,<累計微秒>,<堆疊從沒用過的位元組數>     每個執行緒一行
 *       M,end,<TIM2 現在的微秒>,<CPU 累計睡了幾微秒>            隔幾秒讀兩次，用差值算比例
 */
#include "app.h"
#include "main.h"
#include "uart.h"
#ifdef RACKET_WIFI
#include "app_wifi.h"
#endif
#include "FreeRTOS.h"
#include "task.h"
#include <stdio.h>
#ifdef RACKET_OS_BENCH
void scheduling_bench(void);
#endif

int app_format_msg(char line[112], const msg_t *m)
{
    int  n;

    if (m->type == MSG_INFO)
        n = snprintf(line, 112, "I,%08lX,%d", (unsigned long)app_board_uid(), FW_VERSION);
    else
        n = snprintf(line, 112, "%c,%lu", app_msg_letter(m->type), (unsigned long)m->t_ms);

    for (int i = 0; i < m->n && n < 104; i++)
        n += snprintf(line + n, 112 - (size_t)n, ",%d", m->v[i]);
    line[n++] = '\n';
    return n;
}

static void send_msg(const msg_t *m)
{
    char line[112];
    int n = app_format_msg(line, m);
    if (!uart_write(line, (unsigned)n, m->type == MSG_POSE || m->type == MSG_RAW))
        app_tx_drop(1, m->type);
}

/* d：USB 路徑累積丟包數，兩組分別為 RTOS 佇列及 UART 環形緩衝區。 */
static void send_drops(void)
{
    uint32_t counts[2][DROP_CLASSES];
    char line[128];
    app_read_tx_drops(counts);
    int n = snprintf(line, sizeof line, "D,%lu", (unsigned long)osKernelGetTickCount());
    for (unsigned k = 0; k < 2; ++k)
        for (unsigned i = 0; i < DROP_CLASSES; ++i)
            n += snprintf(line+n, sizeof line-(unsigned)n, ",%lu", (unsigned long)counts[k][i]);
    line[n++] = '\n';
    if (!uart_write(line, (unsigned)n, 0)) app_tx_drop(1, MSG_INFO);
}

static void send_perf(void)
{
    msg_t m = { .type = MSG_PERF, .n = 11, .t_ms = osKernelGetTickCount() };
    m.v[0] = (int16_t)(g_perf_sym_ns > 32767 ? 32767 : g_perf_sym_ns);
    m.v[1] = (int16_t)(g_perf_q15_ns > 32767 ? 32767 : g_perf_q15_ns);
    m.v[2] = (int16_t)(g_perf_f32_ns > 32767 ? 32767 : g_perf_f32_ns);
    m.v[3] = (int16_t)(g_perf_symf_ns > 32767 ? 32767 : g_perf_symf_ns);
    m.v[4] = (int16_t)(g_perf_direct_ns > 32767 ? 32767 : g_perf_direct_ns);
    m.v[5] = (int16_t)(g_perf_pipe_int_ns > 32767 ? 32767 : g_perf_pipe_int_ns);
    m.v[6] = (int16_t)(g_perf_pipe_flt_ns > 32767 ? 32767 : g_perf_pipe_flt_ns);
    m.v[7] = (int16_t)(g_perf_pipe_ff_ns > 32767 ? 32767 : g_perf_pipe_ff_ns);
    m.v[8] = (int16_t)(g_perf_swing_int_us > 32767 ? 32767 : g_perf_swing_int_us);
    m.v[9] = (int16_t)(g_perf_swing_fi16_us > 32767 ? 32767 : g_perf_swing_fi16_us);
    m.v[10] = (int16_t)(g_perf_swing_ff_us > 32767 ? 32767 : g_perf_swing_ff_us);
    send_msg(&m);
}

static void send_threads(void)
{
    static TaskStatus_t t[10];
    unsigned n = uxTaskGetSystemState(t, 10, NULL);
    char line[72];
    for (unsigned i = 0; i < n; ++i) {
        int len = snprintf(line, sizeof line, "M,%s,%lu,%lu,%lu\n", t[i].pcTaskName,
                           (unsigned long)t[i].uxCurrentPriority, (unsigned long)t[i].ulRunTimeCounter,
                           (unsigned long)t[i].usStackHighWaterMark * sizeof(StackType_t));
        uart_write(line, (unsigned)len, 0);
    }
    int len = snprintf(line, sizeof line, "M,end,%lu,%lu\n", (unsigned long)micros(), (unsigned long)app_slept_us());
    uart_write(line, (unsigned)len, 0);
}

void comm_thread(void *arg)
{
    (void)arg;
    msg_t m;

    uart_enable_rx_wakeup();
    send_perf();
    for (;;) {
        int got_tx = osMessageQueueGet(q_tx, &m, NULL, 0) == osOK;
        ++g_comm_count;
        if (got_tx) {
            app_latency_dequeued(&m);
            send_msg(&m);
        }

        int c = uart_getc();
        if (c >= 0) {
#ifdef RACKET_WIFI
            if (wifi_usb_char(c)) continue;
#endif
            if (c == 'p') send_perf();
            else if (c == 'm') send_threads();
#ifdef RACKET_OS_BENCH
            else if (c == 'k') scheduling_bench();
#endif
            else if (c == 'd') send_drops();
            else if (c == 'u') {
                /* Read counters without waking the sensor. */
                char line[56];
                int n = snprintf(line, sizeof line, "U,%lu,%lu,%lu\n",
                    (unsigned long)osKernelGetTickCount(), (unsigned long)HAL_GetTick(),
                    (unsigned long)g_suppressed_ticks);
                uart_write(line, (unsigned)n, 0);
            }
            else if (c == 's') {
                app_state_t state = app_state_get();
                char line[48];
                int n = snprintf(line, sizeof line, "S,%lu,%lu,%lu\n",
                                 (unsigned long)osKernelGetTickCount(),
                                 (unsigned long)state.cmd_drops, (unsigned long)state.sample_drops);
                if (!uart_write(line, (unsigned)n, 0)) app_tx_drop(1, MSG_INFO);
            }
            else app_command(c);
        }
        /* 旗標只負責喚醒；資料仍由兩個 FIFO 保存。檢查與睡眠間到達的旗標也會保留。 */
        if (!got_tx && c < 0)
            osThreadFlagsWait(COMM_FLAG_TX | COMM_FLAG_RX, osFlagsWaitAny, osWaitForever);
    }
}
