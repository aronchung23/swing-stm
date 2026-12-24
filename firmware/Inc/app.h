/*
 * app.h - 多執行緒架構的共用定義
 *
 *   [LSM6DSL DRDY 中斷] --semaphore--> SensorThread --queue(q_samples)--> DspThread
 *                                                                           |
 *   [按鈕 EXTI 中斷] --thread flag--> UiThread <--thread flag(揮拍閃燈)-----+
 *                                        |                                  |
 *                                        +--------- queue(q_tx) <-----------+
 *                                                      |
 *   [1Hz 軟體計時器] --------------------------------->+--> CommThread --> UART（USB 線）
 *                                                      |
 *                                         queue(q_ble) +--> BleThread --SPI--> BLE 模組（無線）
 *   [BLE 模組 IRQ 中斷] --thread flag-------------------------^
 *
 *   Wi-Fi 版（預設）把 BleThread 換成 wifi 執行緒：queue(samples) --> WifiThread --SPI3/DMA--> Wi-Fi 模組
 *   [模組備妥 EXTI 中斷、DMA 送完中斷] --semaphore--^
 *
 *   共用狀態 (app_state) 用 mutex 保護。
 *   看門狗：心跳計時器每秒檢查取樣、運算、通訊三個執行緒都有進度才餵狗，卡死 8 秒自動重開機。
 */
#ifndef APP_H
#define APP_H

#include <stdint.h>
#include "cmsis_os2.h"

/* ---- Sensor -> DSP：一筆原始 IMU 取樣 ---- */
typedef struct {
    uint32_t t_us;        /* DRDY 中斷發生時的時間戳 (微秒) */
    int16_t  gyro[3];     /* 原始 LSB */
    int16_t  acc[3];
    uint8_t  resumed;
} imu_raw_t;

/* ---- 任何執行緒 -> Comm：要送給 PC 的訊息 ---- */
typedef enum {
    MSG_POSE = 0,   /* Q: 姿態 */
    MSG_HIT,        /* H: 揮拍事件 */
    MSG_BUTTON,     /* B: 按鈕 */
    MSG_BIAS,       /* C: 零偏更新 */
    MSG_RAW,        /* R: 原始 + 濾波後資料（除錯 / 報告用） */
    MSG_INFO,       /* I: 心跳 / 板子資訊 */
    MSG_PERF,       /* P: 定點 vs 浮點 FIR 執行時間 */
    MSG_GESTURE,    /* G: DTW 揮拍種類辨識結果（緊接在它後面的 H 就是同一次揮拍） */
    MSG_TRAIN,      /* T: 樣板數量 / 錄製狀態 */
    MSG_LATENCY,    /* L: 板端分段時間，含實際揮拍或唯讀測試 */
} msg_type_t;

#define MSG_MAX_VALUES 12

typedef struct {
    uint8_t  type;
    uint8_t  n;                    /* v[] 用了幾個 */
    uint32_t t_ms;
    int16_t  v[MSG_MAX_VALUES];
} msg_t;

/* ---- 共用狀態（存取時要經過 mutex） ---- */
typedef struct {
    uint8_t  calibrated;    /* 陀螺儀零偏是否已校正 */
    uint16_t sample_hz;     /* 最近一秒實際取樣率 */
    uint32_t dropped;       /* 佇列滿而丟掉的筆數 */
    uint32_t cmd_drops, sample_drops;
} app_state_t;

app_state_t app_state_get(void);
int app_raw_mode(void);
void app_set_raw_mode(int on);
void app_set_calibrated(int on);
void app_command(int c);       /* 電腦送來的單一字元指令（UART 或 BLE 都走這裡） */
uint32_t app_board_uid(void);  /* 由晶片唯一 ID 算出的 32-bit 板子編號 */
char app_msg_letter(uint8_t type);   /* msg_type_t -> 協定裡的類型字母 */
void app_count_sample_drop(void);
#define CMD_QUEUE_DEPTH 8u
enum { DROP_RAW, DROP_POSE, DROP_GESTURE, DROP_HIT, DROP_OTHER, DROP_CLASSES };
void app_tx_drop(int uart, uint8_t type);
void app_read_tx_drops(uint32_t counts[2][DROP_CLASSES]);
void app_latency_dequeued(msg_t *m);

/* ---- RTOS 物件 ---- */
extern osMessageQueueId_t q_samples;
extern osMessageQueueId_t q_tx;
extern osMessageQueueId_t q_ble;
extern osMessageQueueId_t q_cmd;       /* 電腦送來、要交給 DSP 執行緒處理的指令（樣板錄製相關） */
extern osSemaphoreId_t    sem_drdy;
extern osThreadId_t       th_sensor, th_dsp, th_comm, th_ui, th_ble;

#define UI_FLAG_BUTTON  0x01u
#define UI_FLAG_HIT     0x02u
#define UI_FLAG_WIFI    0x04u      /* Wi-Fi 狀態變了，更新黃燈 */
#define COMM_FLAG_TX    0x01u
#define COMM_FLAG_RX    0x02u
#define SENSOR_REST     0x01u
#define SENSOR_RESUME   0x02u
#define SENSOR_MOTION   0x04u
extern volatile uint8_t g_imu_resting;
extern volatile uint32_t g_suppressed_ticks;
int app_auto_rest(void);
void app_set_trained_mask(unsigned mask);
#define BLE_FLAG_IRQ    0x01u      /* BLE 模組有事件要讀（EXTI 中斷設定） */
#define BLE_FLAG_TX     0x02u      /* q_ble 裡有訊息要送 */

/* ---- BLE 狀態（由 BLE 執行緒寫，其他人只讀；都是單一位元組，不需鎖） ---- */
enum { BLE_STATE_INIT = 0, BLE_STATE_FAILED, BLE_STATE_ADVERTISING, BLE_STATE_CONNECTED, BLE_STATE_STREAMING };
extern volatile uint8_t g_ble_state, g_ble_interval, g_ble_err, g_ble_streaming;

/* 中斷與執行緒共用的計數（單一 32-bit 讀寫，不需鎖） */
extern volatile uint32_t g_drdy_t_us;      /* 最近一次 DRDY 的時間戳 */
extern volatile uint32_t g_sample_count;   /* 只有取樣執行緒會寫 */
extern volatile uint32_t g_dsp_count;      /* 只有運算執行緒會寫 */
extern volatile uint32_t g_comm_count;     /* 只有通訊執行緒會寫 */

/* 開機時量到的 FIR 執行時間 (ns / 筆，6 軸)：手寫對稱 Q15、CMSIS Q15、CMSIS float */
extern uint32_t g_perf_sym_ns, g_perf_symf_ns, g_perf_q15_ns, g_perf_f32_ns;
extern uint32_t g_perf_direct_ns, g_perf_pipe_int_ns, g_perf_pipe_flt_ns, g_perf_pipe_ff_ns;
extern uint32_t g_perf_swing_int_us, g_perf_swing_fi16_us, g_perf_swing_ff_us;
/* 開機時量到的 DTW 比對一個樣板的時間 (us)：定點、浮點 */
extern uint32_t g_perf_dtw_fix_us, g_perf_dtw_f32_us;
void gesture_benchmark(void);

void app_note_reset(void);             /* main 一開始呼叫：記下這次是不是看門狗重開的 */
void app_create(void);                 /* 建立所有 RTOS 物件與執行緒 */
uint32_t app_slept_us(void);           /* 開機到現在 CPU 睡了幾微秒（會回繞，看差值） */
void app_post(const msg_t *m);         /* 非阻塞送進 q_tx（BLE 連線中也複製一份到 q_ble），滿了就丟 */

void sensor_thread(void *arg);
void dsp_thread(void *arg);
void comm_thread(void *arg);
void ui_thread(void *arg);
void ble_thread(void *arg);

/* 1MHz 自由計數器 (TIM2) */
void     micros_init(void);
uint32_t micros(void);

#endif
