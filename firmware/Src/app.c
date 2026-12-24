/* app.c - 建立 RTOS 物件、共用狀態 (mutex)、1Hz 心跳計時器 */
#include "app.h"
#ifdef RACKET_WIFI
#include "app_wifi.h"
#endif
#include "main.h"
#include "store.h"
#include "FreeRTOS.h"
#include "task.h"
#include <stdatomic.h>
#include <string.h>

osMessageQueueId_t q_samples;
osMessageQueueId_t q_tx;
osMessageQueueId_t q_ble;
osMessageQueueId_t q_cmd;
osSemaphoreId_t    sem_drdy;
osThreadId_t       th_sensor, th_dsp, th_comm, th_ui, th_ble;

volatile uint32_t g_drdy_t_us;
volatile uint32_t g_sample_count, g_dsp_count, g_comm_count;
uint32_t g_perf_sym_ns, g_perf_symf_ns, g_perf_q15_ns, g_perf_f32_ns;
uint32_t g_perf_direct_ns, g_perf_pipe_int_ns, g_perf_pipe_flt_ns, g_perf_pipe_ff_ns;
uint32_t g_perf_swing_int_us, g_perf_swing_fi16_us, g_perf_swing_ff_us;
uint32_t g_perf_dtw_fix_us, g_perf_dtw_f32_us;

static osMutexId_t mtx_state;
static osTimerId_t tmr_heartbeat;
static app_state_t state;
/* This switch publishes only its own value. No other data depends on its ordering. */
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "raw stream switch requires lock-free access");
static atomic_uint raw_stream_enabled;
static atomic_uint auto_rest = 1;
static atomic_uint trained_mask;
volatile uint8_t g_imu_resting;
volatile uint32_t g_suppressed_ticks;

void app_step_sleep_ticks(uint32_t ticks)
{
    extern __IO uint32_t uwTick;
    taskENTER_CRITICAL();
    uwTick += ticks;
    g_suppressed_ticks += ticks;
    taskEXIT_CRITICAL();
}

void app_set_trained_mask(unsigned mask)
{
    atomic_store_explicit(&trained_mask, mask, memory_order_relaxed);
}

int app_auto_rest(void)
{
    return atomic_load_explicit(&auto_rest, memory_order_relaxed);
}
static uint32_t tx_drops[2][DROP_CLASSES];

/* ---------------- 共用狀態 ---------------- */
app_state_t app_state_get(void)
{
    osMutexAcquire(mtx_state, osWaitForever);
    app_state_t s = state;
    osMutexRelease(mtx_state);
    return s;
}

int app_raw_mode(void)
{
    return atomic_load_explicit(&raw_stream_enabled, memory_order_relaxed);
}

void app_set_raw_mode(int on)
{
    atomic_store_explicit(&raw_stream_enabled, on != 0, memory_order_relaxed);
}

void app_set_calibrated(int on)
{
    osMutexAcquire(mtx_state, osWaitForever);
    state.calibrated = on ? 1 : 0;
    osMutexRelease(mtx_state);
}

/* dropped++ 是「讀-改-寫」，四個執行緒都可能同時做，沒有鎖會少算 */
void app_count_sample_drop(void)
{
    osMutexAcquire(mtx_state, osWaitForever);
    state.dropped++;
    state.sample_drops++;
    osMutexRelease(mtx_state);
}

void app_tx_drop(int uart, uint8_t type)
{
    unsigned cls = type == MSG_RAW ? DROP_RAW : type == MSG_POSE ? DROP_POSE :
                   type == MSG_GESTURE ? DROP_GESTURE : type == MSG_HIT ? DROP_HIT : DROP_OTHER;
    osMutexAcquire(mtx_state, osWaitForever);
    ++tx_drops[uart][cls];
    ++state.dropped;
    osMutexRelease(mtx_state);
}

void app_read_tx_drops(uint32_t counts[2][DROP_CLASSES])
{
    osMutexAcquire(mtx_state, osWaitForever);
    memcpy(counts, tx_drops, sizeof tx_drops);
    osMutexRelease(mtx_state);
}

void app_post(const msg_t *m)
{
#ifdef RACKET_WIFI
    wifi_post(m);
#endif
    int telemetry = m->type == MSG_RAW || m->type == MSG_POSE;
    if ((telemetry && osMessageQueueGetSpace(q_tx) <= 2) || osMessageQueuePut(q_tx, m, 0, 0) != osOK)
        app_tx_drop(0, m->type);
    else
        osThreadFlagsSet(th_comm, COMM_FLAG_TX);

    /* 無線那條路：電腦有連上並訂閱時才送，而且不送資料量太大的原始串流。
     * q_ble 滿了就丟（BLE 比 UART 慢，姿態掉幾筆沒關係），不算進 dropped。 */
    if (g_ble_streaming && m->type != MSG_RAW && m->type != MSG_PERF &&
        osMessageQueuePut(q_ble, m, 0, 0) == osOK)
        osThreadFlagsSet(th_ble, BLE_FLAG_TX);
}

void app_command(int c)
{
    if (c != 'R' && c != 'f') osThreadFlagsSet(th_sensor, SENSOR_RESUME);
    if (c == 'F' || c == 'f') {
        atomic_store_explicit(&auto_rest, c == 'f', memory_order_relaxed);
        return;
    }
    if (c == 'r') app_set_raw_mode(1);
    else if (c == 'R') app_set_raw_mode(0);
    else {
        /* 其餘指令跟揮拍樣板有關，樣板只有 DSP 執行緒會碰，所以排進佇列讓它自己處理 */
        uint8_t ch = (uint8_t)c;
        if (osMessageQueuePut(q_cmd, &ch, 0, 0) != osOK) {
            osMutexAcquire(mtx_state, osWaitForever);
            ++state.cmd_drops;
            ++state.dropped;
            osMutexRelease(mtx_state);
        }
    }
}

uint32_t app_board_uid(void)
{
    return HAL_GetUIDw0() ^ HAL_GetUIDw1() ^ HAL_GetUIDw2();
}

char app_msg_letter(uint8_t type)
{
    static const char letters[] = { 'Q', 'H', 'B', 'C', 'R', 'I', 'P', 'G', 'T', 'L' };
    return type < sizeof letters ? letters[type] : '?';
}

/* L 的最後兩個 16-bit 欄位在佇列中保存入列前時間，送出時改為等待微秒數。
 * UART 與 BLE 各自處理自己的副本。無號減法可跨 TIM2 回繞。 */
void app_latency_dequeued(msg_t *m)
{
    if (m->type != MSG_LATENCY) return;
    uint32_t ready = (uint16_t)m->v[7] | ((uint32_t)(uint16_t)m->v[8] << 16);
    uint32_t wait = micros() - ready;
    m->v[7] = (int16_t)wait;
    m->v[8] = (int16_t)(wait >> 16);
}

/* ---------------- CPU 睡了多久 ----------------
 * 兩個地方會睡：平常的 idle hook，以及待機時 FreeRTOS 的 tickless idle。都在關中斷的狀態下量，
 * 叫醒 CPU 的那個中斷要等計完時才執行，所以量到的是純睡眠時間。 */
static volatile uint32_t slept_us;      /* 只有 idle 執行緒會寫 */
static uint32_t sleep_from;

void app_sleep_begin(void) { sleep_from = TIM2->CNT; }
void app_sleep_end(void)   { slept_us += TIM2->CNT - sleep_from; }
uint32_t app_slept_us(void) { return slept_us; }

/* ---------------- 看門狗 (IWDG) ----------------
 * 獨立的 32 kHz 時脈，CPU 當掉也照樣數。8 秒沒有人餵就重開機。
 * 不能停的執行緒各有一個進度計數，全部都有在動才餵：只要一個卡死，或是停在 HardFault、堆疊溢位的迴圈裡，
 * 都會重開機。Wi-Fi 執行緒不算在內，加入網路本來就可能等 30 秒。 */
static uint8_t reset_by_watchdog;

void app_note_reset(void)
{
    reset_by_watchdog = (RCC->CSR & RCC_CSR_IWDGRSTF) != 0;
    __HAL_RCC_CLEAR_RESET_FLAGS();
}

static void watchdog_start(void)
{
    __HAL_DBGMCU_FREEZE_IWDG();         /* 除錯器停住 CPU 時一起停 */
    IWDG->KR = 0xCCCCu;                 /* 啟動 */
    IWDG->KR = 0x5555u;                 /* 允許改設定 */
    IWDG->PR = 4u;                      /* 32 kHz / 64 = 500 Hz */
    IWDG->RLR = 4000u;                  /* 8 秒 */
    for (uint32_t t0 = micros(); IWDG->SR && micros() - t0 < 20000u; ) { }
    IWDG->KR = 0xAAAAu;
}

static void watchdog_check(void)
{
    static uint32_t seen_sample, seen_dsp, seen_comm;
    uint32_t sample = g_sample_count, dsp = g_dsp_count, comm = g_comm_count;
    /* 待機時沒有取樣，運算執行緒也就沒事做；通訊執行緒每秒至少要送一次心跳 */
    int ok = (g_imu_resting || (sample != seen_sample && dsp != seen_dsp)) && comm != seen_comm;
    seen_sample = sample;
    seen_dsp = dsp;
    seen_comm = comm;
    if (ok)
        IWDG->KR = 0xAAAAu;
}

/* ---------------- 1Hz 心跳（軟體計時器回呼，不可阻塞太久） ---------------- */
static void heartbeat_cb(void *arg)
{
    (void)arg;
    static uint32_t last_count, last_tick, last_us, last_slept;
    uint32_t count = g_sample_count;
    uint32_t tick = osKernelGetTickCount();
    uint32_t elapsed = tick - last_tick;
    uint32_t now_us = micros(), slept = slept_us, span_ms = (now_us - last_us) / 1000u;
    uint32_t asleep = span_ms ? (slept - last_slept) / span_ms : 0;     /* 千分比 */
    last_us = now_us;
    last_slept = slept;
    watchdog_check();

    osMutexAcquire(mtx_state, osWaitForever);
    state.sample_hz = elapsed ? (uint16_t)(((count - last_count)*1000u + elapsed/2) / elapsed) : 0;
    app_state_t s = state;
    osMutexRelease(mtx_state);
    last_count = count;
    last_tick = tick;

    msg_t m = { .type = MSG_INFO, .n = 7, .t_ms = osKernelGetTickCount() };
    m.v[0] = s.calibrated;
    m.v[1] = (int16_t)s.sample_hz;
    m.v[2] = (int16_t)(s.dropped > 32767 ? 32767 : s.dropped);
    m.v[3] = g_ble_state;
#ifdef RACKET_WIFI
    m.v[4] = (int16_t)(asleep < 1000u ? 1000u - asleep : 0u);   /* 沒有 BLE，這一格改放 CPU 忙碌的千分比 */
#else
    (void)asleep;
    m.v[4] = g_ble_interval;
#endif
    m.v[5] = g_ble_err;
    m.v[6] = g_imu_resting | (atomic_load_explicit(&trained_mask, memory_order_relaxed) << 4);
#ifdef RACKET_WIFI
    if (wifi_raw_streaming()) m.v[6] |= 2;
#endif
    if (reset_by_watchdog) m.v[6] |= 4;
    app_post(&m);
}

/* ---------------- 建立物件與執行緒 ---------------- */
void app_create(void)
{
    q_samples = osMessageQueueNew(16, sizeof(imu_raw_t), NULL);
    q_tx      = osMessageQueueNew(32, sizeof(msg_t), NULL);
    q_ble     = osMessageQueueNew(16, sizeof(msg_t), NULL);
    q_cmd     = osMessageQueueNew(CMD_QUEUE_DEPTH, sizeof(uint8_t), NULL);
    sem_drdy  = osSemaphoreNew(1, 0, NULL);
    mtx_state = osMutexNew(NULL);
    store_init();

    /* 優先權：取樣 > 運算 > 通訊 > 介面，確保取樣時間最準 */
    static const osThreadAttr_t a_sensor = {
        .name = "sensor", .stack_size = 1024, .priority = osPriorityHigh };
    static const osThreadAttr_t a_dsp = {
        .name = "dsp", .stack_size = 3072, .priority = osPriorityAboveNormal };
    static const osThreadAttr_t a_comm = {
        .name = "comm", .stack_size = 2048, .priority = osPriorityNormal };
    static const osThreadAttr_t a_ui = {
        .name = "ui", .stack_size = 1024, .priority = osPriorityBelowNormal };
    /* BLE 跟有線通訊同一級：都不能搶取樣與運算的時間 */
#ifndef RACKET_WIFI
    static const osThreadAttr_t a_ble = {
        .name = "ble", .stack_size = 3072, .priority = osPriorityNormal };
#endif

    th_ui     = osThreadNew(ui_thread, NULL, &a_ui);
#ifdef RACKET_WIFI
    th_ble    = wifi_create();
#else
    th_ble    = osThreadNew(ble_thread, NULL, &a_ble);
#endif
    th_comm   = osThreadNew(comm_thread, NULL, &a_comm);
    th_dsp    = osThreadNew(dsp_thread, NULL, &a_dsp);
    th_sensor = osThreadNew(sensor_thread, NULL, &a_sensor);

    tmr_heartbeat = osTimerNew(heartbeat_cb, osTimerPeriodic, NULL, NULL);
    osTimerStart(tmr_heartbeat, 1000);

    configASSERT(q_samples && q_tx && q_ble && q_cmd && sem_drdy && mtx_state && tmr_heartbeat);
    configASSERT(th_ui && th_comm && th_dsp && th_sensor && th_ble);
    watchdog_start();
}

/* ---------------- 1MHz 時間戳 (TIM2, 32-bit) ----------------
 * 不用 DWT cycle counter，因為 CPU 進 Sleep 時它會停。 */
void micros_init(void)
{
    __HAL_RCC_TIM2_CLK_ENABLE();
    TIM2->PSC = (HAL_RCC_GetPCLK1Freq() / 1000000u) - 1u;
    TIM2->ARR = 0xFFFFFFFFu;
    TIM2->EGR = TIM_EGR_UG;
    TIM2->CR1 = TIM_CR1_CEN;
}

uint32_t micros(void)
{
    return TIM2->CNT;
}

/* ---------------- FreeRTOS hooks ---------------- */
/* 沒有執行緒要跑時讓 CPU 睡到下一個中斷（省電）。關著中斷 WFI 照樣會被叫醒，只是中斷晚一點才執行 */
void vApplicationIdleHook(void)
{
    __disable_irq();
    app_sleep_begin();
    __DSB();
    __WFI();
    app_sleep_end();
    __enable_irq();
}

/* LED 快閃表示韌體自己發現出事，8 秒後看門狗會重開機 */
static void fatal_blink(void)
{
    taskDISABLE_INTERRUPTS();
    for (;;) {
        BSP_LED_Toggle(LED2);
        for (volatile uint32_t i = 0; i < 400000; i++) { }
    }
}

void vApplicationStackOverflowHook(TaskHandle_t t, char *name)
{
    (void)t; (void)name;
    fatal_blink();
}

void vApplicationMallocFailedHook(void)
{
    fatal_blink();
}
