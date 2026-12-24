/* 中斷服務函式。SVC / PendSV 由 FreeRTOS port 提供。 */
#include "main.h"
#include "app.h"
#include "uart.h"
#include "FreeRTOS.h"
#include "task.h"

extern void xPortSysTickHandler(void);

/* flash 寫到一半斷電，之後讀到那幾個位元組會有無法修正的 ECC 錯誤，觸發 NMI。旗標不清就會一直重進來。
 * 讀到的資料是壞的沒關係：樣板和 Wi-Fi 設定都有檢查碼，會當成沒存過 */
void NMI_Handler(void)
{
    if (READ_BIT(FLASH->ECCR, FLASH_ECCR_ECCD))
        SET_BIT(FLASH->ECCR, FLASH_ECCR_ECCD);
}
/* 停在這裡就好：沒有人餵看門狗，8 秒內會重開機 */
void HardFault_Handler(void)  { while (1) { } }
void MemManage_Handler(void)  { while (1) { } }
void BusFault_Handler(void)   { while (1) { } }
void UsageFault_Handler(void) { while (1) { } }
void DebugMon_Handler(void)   { }

/* 1ms tick：HAL 與 FreeRTOS 共用 */
void SysTick_Handler(void)
{
    HAL_IncTick();
    if (xTaskGetSchedulerState() != taskSCHEDULER_NOT_STARTED)
        xPortSysTickHandler();
}

void USART1_IRQHandler(void)
{
    uart_irq_handler();
}

/* PE6 = BLE 模組 IRQ（有事件要讀）：喚醒 BLE 執行緒 */
void EXTI9_5_IRQHandler(void)
{
    if (__HAL_GPIO_EXTI_GET_IT(GPIO_PIN_6)) {
        __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_6);
        osThreadFlagsSet(th_ble, BLE_FLAG_IRQ);
    }
}

/* PD11 = LSM6DSL INT1（資料備妥），PC13 = 使用者按鈕 */
void EXTI15_10_IRQHandler(void)
{
    if (__HAL_GPIO_EXTI_GET_IT(GPIO_PIN_11)) {
        __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_11);
        if (g_imu_resting) {
            osThreadFlagsSet(th_sensor, SENSOR_MOTION);
        } else {
            g_drdy_t_us = micros();
            osSemaphoreRelease(sem_drdy);
        }
    }
    if (__HAL_GPIO_EXTI_GET_IT(USER_BUTTON_PIN)) {
        __HAL_GPIO_EXTI_CLEAR_IT(USER_BUTTON_PIN);
        if (g_imu_resting)
            osThreadFlagsSet(th_sensor, SENSOR_RESUME);
        else
            osThreadFlagsSet(th_ui, UI_FLAG_BUTTON);
    }
}
