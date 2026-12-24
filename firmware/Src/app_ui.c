/*
 * app_ui.c - 使用者介面執行緒（最低優先權）
 *
 * 平常睡在 osThreadFlagsWait，由事件喚醒：
 *   UI_FLAG_BUTTON：按鈕 EXTI 中斷設定 -> 去彈跳、判斷短按 / 長按
 *   UI_FLAG_HIT   ：DSP 執行緒偵測到揮拍 -> LED 閃一下
 *   UI_FLAG_WIFI  ：Wi-Fi 執行緒的連線狀態變了 -> 黃燈（四種樣子見 app_wifi.h）
 * 逾時（沒事件）時：尚未校正就慢閃 LED 提醒把板子放平靜置。
 */
#include "app.h"
#include "main.h"
#ifdef RACKET_WIFI
#include "app_wifi.h"
#include "FreeRTOS.h"
#include "task.h"
#endif

#define DEBOUNCE_MS    30
#define LONG_PRESS_MS  800
#define HIT_LED_MS     100

static int button_pressed(void)
{
    return BSP_PB_GetState(BUTTON_USER) == GPIO_PIN_RESET;   /* 按下為低電位 */
}

static void post_button(int kind)
{
    msg_t m = { .type = MSG_BUTTON, .n = 1, .t_ms = osKernelGetTickCount() };
    m.v[0] = (int16_t)kind;
    app_post(&m);
}

#ifdef RACKET_WIFI
/* PC9 上下各接一顆燈：輸出高 = 黃燈（Wi-Fi）亮，輸出低 = 藍燈（BLE）亮，不輸出 = 都不亮。
 * 所以高低不變，只切換「輸出 / 不輸出」。同一個暫存器還管 Wi-Fi 的 SPI 腳，要關中斷改 */
static int show_wifi(void)
{
    /* 每 250 ms 換下一個位元，1 = 亮 */
    static const uint8_t pattern[] = {
        [WIFI_LIGHT_OFF] = 0x0, [WIFI_LIGHT_BLINK] = 0x5, [WIFI_LIGHT_SEARCH] = 0x7, [WIFI_LIGHT_ON] = 0xF };
    static unsigned beat;
    wifi_light_t want = wifi_light();
    int lit = pattern[want] >> (beat++ & 3u) & 1;
    GPIOC->BSRR = GPIO_PIN_9;
    taskENTER_CRITICAL();
    MODIFY_REG(GPIOC->MODER, GPIO_MODER_MODE9_Msk, lit ? GPIO_MODER_MODE9_0 : GPIO_MODER_MODE9_Msk);
    taskEXIT_CRITICAL();
    return want == WIFI_LIGHT_BLINK || want == WIFI_LIGHT_SEARCH;
}
#endif

void ui_thread(void *arg)
{
    (void)arg;

    for (;;) {
        int blinking = 0;
#ifdef RACKET_WIFI
        blinking = show_wifi();
#endif
        uint32_t flags = osThreadFlagsWait(UI_FLAG_BUTTON | UI_FLAG_HIT | UI_FLAG_WIFI, osFlagsWaitAny,
                                            g_imu_resting && !blinking ? osWaitForever : 250);

        if (flags & 0x80000000u) {              /* 逾時 */
            if (app_state_get().calibrated)
                BSP_LED_Off(LED2);
            else
                BSP_LED_Toggle(LED2);
            continue;
        }

        if (flags & UI_FLAG_HIT) {
            BSP_LED_On(LED2);
            osDelay(HIT_LED_MS);
            BSP_LED_Off(LED2);
        }

        if (flags & UI_FLAG_BUTTON) {
            osDelay(DEBOUNCE_MS);
            if (!button_pressed())
                continue;                       /* 雜訊 */
            uint32_t t0 = osKernelGetTickCount();
            int long_sent = 0;
            while (button_pressed()) {
                if (!long_sent && (osKernelGetTickCount() - t0) >= LONG_PRESS_MS) {
                    long_sent = 1;
                    post_button(2);
                }
                osDelay(10);
            }
            if (!long_sent)
                post_button(1);
            osThreadFlagsClear(UI_FLAG_BUTTON);  /* 放開時的彈跳不要再觸發 */
        }
    }
}
