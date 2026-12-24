/* 電腦上跑韌體邏輯用的假 RTOS：只有宣告，行為在 test_wifi.c（虛擬時間） */
#pragma once
#include <stdint.h>
#include <stddef.h>
typedef enum { osOK = 0, osErrorTimeout = -2, osErrorResource = -3 } osStatus_t;
typedef struct fake_queue *osMessageQueueId_t;
typedef struct fake_sem *osSemaphoreId_t;
typedef void *osMutexId_t, *osThreadId_t, *osTimerId_t;
typedef void (*osThreadFunc_t)(void *);
typedef struct { const char *name; uint32_t stack_size; int priority; } osThreadAttr_t;
#define osWaitForever 0xFFFFFFFFu
#define osPriorityBelowNormal 16
osMessageQueueId_t osMessageQueueNew(uint32_t count, uint32_t size, const void *attr);
osStatus_t osMessageQueuePut(osMessageQueueId_t q, const void *msg, uint8_t prio, uint32_t timeout);
osStatus_t osMessageQueueGet(osMessageQueueId_t q, void *msg, uint8_t *prio, uint32_t timeout);
uint32_t osMessageQueueGetCount(osMessageQueueId_t q);
uint32_t osMessageQueueGetSpace(osMessageQueueId_t q);
osSemaphoreId_t osSemaphoreNew(uint32_t max, uint32_t initial, const void *attr);
osStatus_t osSemaphoreAcquire(osSemaphoreId_t s, uint32_t timeout);
osStatus_t osSemaphoreRelease(osSemaphoreId_t s);
osMutexId_t osMutexNew(const void *attr);
osStatus_t osMutexAcquire(osMutexId_t m, uint32_t timeout);
osStatus_t osMutexRelease(osMutexId_t m);
osThreadId_t osThreadNew(osThreadFunc_t f, void *arg, const osThreadAttr_t *attr);
uint32_t osThreadFlagsSet(osThreadId_t t, uint32_t flags);
osStatus_t osDelay(uint32_t ms);
uint32_t osKernelGetTickCount(void);
