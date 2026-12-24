/* FreeRTOS 設定（搭配 CMSIS-RTOS v2 API） */
#ifndef FREERTOS_CONFIG_H
#define FREERTOS_CONFIG_H

#if defined(__ICCARM__) || defined(__CC_ARM) || defined(__GNUC__)
#include <stdint.h>
extern uint32_t SystemCoreClock;
#endif

#define CMSIS_device_header "stm32l4xx.h"

#define configUSE_PREEMPTION                     1
#define configSUPPORT_STATIC_ALLOCATION          1
#define configSUPPORT_DYNAMIC_ALLOCATION         1
#define configUSE_IDLE_HOOK                      1   /* idle 時進入 Sleep 省電 */
#define configUSE_TICK_HOOK                      0
/* Use the Cortex-M4 port's SysTick suppression only while the IMU sleeps.
 * The HAL shares SysTick with the kernel, so advance both clocks together. */
#define configUSE_TICKLESS_IDLE                  1
#define configEXPECTED_IDLE_TIME_BEFORE_SLEEP    8
extern volatile uint8_t g_imu_resting;
void app_step_sleep_ticks(uint32_t ticks);
/* 量 CPU 真正睡了多久（跟 idle hook 裡的 WFI 用同一個累加器） */
void app_sleep_begin(void);
void app_sleep_end(void);
#define configPRE_SLEEP_PROCESSING(t)            app_sleep_begin()
#define configPOST_SLEEP_PROCESSING(t)           app_sleep_end()
/* 每個執行緒用掉的 CPU 時間（微秒，TIM2）。USB 指令 m 讀出來 */
uint32_t micros(void);
#define configGENERATE_RUN_TIME_STATS            1
#define portCONFIGURE_TIMER_FOR_RUN_TIME_STATS()
#define portGET_RUN_TIME_COUNTER_VALUE()         micros()
#define configPRE_SUPPRESS_TICKS_AND_SLEEP_PROCESSING(t) do { if (!g_imu_resting) (t) = 0; } while (0)
#define traceINCREASE_TICK_COUNT(t) app_step_sleep_ticks(t)
#define configCPU_CLOCK_HZ                       (SystemCoreClock)
#define configTICK_RATE_HZ                       ((TickType_t)1000)
#define configMAX_PRIORITIES                     (56)
#define configMINIMAL_STACK_SIZE                 ((uint16_t)128)
#define configTOTAL_HEAP_SIZE                    ((size_t)(24 * 1024))
#define configMAX_TASK_NAME_LEN                  (16)
#define configUSE_TRACE_FACILITY                 1
#define configUSE_16_BIT_TICKS                   0
#define configUSE_MUTEXES                        1
#define configQUEUE_REGISTRY_SIZE                8
#define configUSE_RECURSIVE_MUTEXES              1
#define configUSE_COUNTING_SEMAPHORES            1
#define configUSE_PORT_OPTIMISED_TASK_SELECTION  0
#define configUSE_TASK_NOTIFICATIONS             1
#define configCHECK_FOR_STACK_OVERFLOW           2
#define configUSE_MALLOC_FAILED_HOOK             1

#define configUSE_CO_ROUTINES                    0
#define configMAX_CO_ROUTINE_PRIORITIES          (2)

#define configUSE_TIMERS                         1
#ifdef RACKET_WIFI
/* ST's blocking join can wait 30 s. Keep heartbeat above Wi-Fi (16)
 * but below UART (24), DSP and Sensor even when the AP cannot be reached. */
#define configTIMER_TASK_PRIORITY                (20)
#else
#define configTIMER_TASK_PRIORITY                (2)
#endif
#define configTIMER_QUEUE_LENGTH                 10
#define configTIMER_TASK_STACK_DEPTH             256

#define INCLUDE_vTaskPrioritySet                 1
#define INCLUDE_uxTaskPriorityGet                1
#define INCLUDE_vTaskDelete                      1
#define INCLUDE_vTaskCleanUpResources            0
#define INCLUDE_vTaskSuspend                     1
#define INCLUDE_vTaskDelayUntil                  1
#define INCLUDE_vTaskDelay                       1
#define INCLUDE_xTaskGetSchedulerState           1
#define INCLUDE_xTimerPendFunctionCall           1
#define INCLUDE_xQueueGetMutexHolder             1
#define INCLUDE_xSemaphoreGetMutexHolder         1
#define INCLUDE_uxTaskGetStackHighWaterMark      1
#define INCLUDE_xTaskGetCurrentTaskHandle        1
#define INCLUDE_eTaskGetState                    1

/* Cortex-M 中斷優先權：數字越小越優先。
 * 會呼叫 RTOS API 的中斷，優先權數字必須 >= 5。 */
#ifdef __NVIC_PRIO_BITS
#define configPRIO_BITS __NVIC_PRIO_BITS
#else
#define configPRIO_BITS 4
#endif
#define configLIBRARY_LOWEST_INTERRUPT_PRIORITY       15
#define configLIBRARY_MAX_SYSCALL_INTERRUPT_PRIORITY  5
#define configKERNEL_INTERRUPT_PRIORITY \
    (configLIBRARY_LOWEST_INTERRUPT_PRIORITY << (8 - configPRIO_BITS))
#define configMAX_SYSCALL_INTERRUPT_PRIORITY \
    (configLIBRARY_MAX_SYSCALL_INTERRUPT_PRIORITY << (8 - configPRIO_BITS))

#define configASSERT(x) if ((x) == 0) { taskDISABLE_INTERRUPTS(); for (;;); }

#define vPortSVCHandler    SVC_Handler
#define xPortPendSVHandler PendSV_Handler
/* SysTick 由 stm32l4xx_it.c 處理（HAL tick 與 RTOS tick 共用） */
#define USE_CUSTOM_SYSTICK_HANDLER_IMPLEMENTATION 1

#endif
