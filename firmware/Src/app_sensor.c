/*
 * app_sensor.c - 取樣執行緒（最高優先權）
 *
 * 感測器每產生一筆資料就拉 INT1 -> EXTI 中斷記下時間戳並釋放 semaphore
 * -> 本執行緒被喚醒，用 I2C 讀出 6 軸資料（中斷驅動，傳輸的 0.35 毫秒裡讓出 CPU），丟進佇列給 DSP 執行緒。
 * 取樣節奏由感測器硬體決定，不受其他執行緒影響（消除 jitter）。
 */
#include "app.h"
#include "imu.h"
#include "main.h"

#define DRDY_TIMEOUT_MS 20   /* 中斷萬一沒來也不要卡死 */

void sensor_thread(void *arg)
{
    (void)arg;
    imu_raw_t s = {0};

    imu_use_interrupts();
    /* 先讀一次清掉感測器裡的舊資料，再開中斷 */
    imu_read_raw(s.gyro, s.acc);
    HAL_NVIC_SetPriority(EXTI15_10_IRQn, 6, 0);
    HAL_NVIC_EnableIRQ(EXTI15_10_IRQn);

    for (;;) {
        /* Only this thread writes IMU registers. A command arriving while we
         * change ODR stays pending until the wait below. */
        uint32_t flags = osThreadFlagsGet();
        if (flags & (SENSOR_REST | SENSOR_RESUME)) {
            flags = osThreadFlagsClear(SENSOR_REST | SENSOR_RESUME);
            if ((flags & SENSOR_REST) && !(flags & SENSOR_RESUME) &&
                app_auto_rest() && !app_raw_mode() && !osMessageQueueGetCount(q_cmd)) {
                osThreadFlagsClear(SENSOR_MOTION);
                g_imu_resting = 1;
                if (imu_enter_rest() && !HAL_GPIO_ReadPin(GPIOD, GPIO_PIN_11))
                    osThreadFlagsWait(SENSOR_MOTION | SENSOR_RESUME, osFlagsWaitAny, osWaitForever);
                imu_resume();
                osSemaphoreAcquire(sem_drdy, 0);
                g_imu_resting = 0;
                s.resumed = 1;
            }
        }
        if (osSemaphoreAcquire(sem_drdy, DRDY_TIMEOUT_MS) == osOK)
            s.t_us = g_drdy_t_us;
        else {
            /* Do not count a timeout as a fresh sample. */
            app_count_sample_drop();
            continue;
        }

        if (!imu_read_raw(s.gyro, s.acc)) {
            app_count_sample_drop();
            continue;
        }
        g_sample_count++;

        if (osMessageQueuePut(q_samples, &s, 0, 0) != osOK)
            app_count_sample_drop();
        else
            s.resumed = 0;
    }
}
