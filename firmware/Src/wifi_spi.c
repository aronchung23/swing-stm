/*
 * wifi_spi.c - Wi-Fi 模組 (ISM43362) 的 SPI3 傳輸層
 *
 * 介面跟 ST 範例的 es_wifi_io.c 一樣，兩個可以互換（RACKET_BUSY_WAIT）。差別只在「怎麼等」：
 *   ST 範例：用 while 迴圈一直讀腳位。模組處理一個指令要幾毫秒，這段時間 CPU 全速空轉，睡不了。
 *   這裡    ：模組備妥的腳位 (DATARDY) 上升緣觸發中斷、釋放 semaphore；長資料交給 DMA 送。
 *             等待期間執行緒是睡著的，沒有別的事時 CPU 就進 Sleep。
 *
 * 一個指令的時序：
 *   DATARDY 高（模組在等指令）→ NSS 低、送指令、NSS 高 → DATARDY 低（處理中）
 *   → DATARDY 高（回應好了）→ NSS 低、一次讀 2 個位元組直到 DATARDY 變低、NSS 高
 *
 * 只有 Wi-Fi 執行緒會呼叫這裡的函式，所以不需要鎖。
 */
#include "app.h"
#include "main.h"
#include "es_wifi.h"
#include "es_wifi_io.h"
#include "FreeRTOS.h"
#include "task.h"
#include <string.h>

#define ANSWER_MAX       8000   /* 沒讀完的回應超過這麼長，就當作模組已經不正常 */
#define IRQ_PRIORITY     7      /* 比 IMU 取樣 (6) 低。會呼叫 RTOS 的中斷，數字不能小於 5 */
#define NSS_SETUP_US     15     /* NSS 拉低後要等這麼久才能開始傳（沿用 ST 範例的值） */
#define DMA_MIN_WORDS    16     /* 更短的用輪詢送：十幾微秒就傳完，比設定 DMA 加兩次切換執行緒快 */
#define DMA_TIMEOUT_MS   50     /* 1 KB 在 10 MHz 下不到 1 ms */
#define WORD_TIMEOUT_MS  10

static SPI_HandleTypeDef hspi;
static DMA_HandleTypeDef hdma_tx;
static osSemaphoreId_t   sem_ready;     /* DATARDY 上升緣 */
static osSemaphoreId_t   sem_sent;      /* DMA 送完（或出錯） */
static volatile int      dma_failed;

/* 上一個指令的回應有沒有讀乾淨。模組要等回應被讀走，才會收下一個指令；沒讀完就送，
 * 之後每個指令拿到的都是前一個指令的回應。逾時、SPI 出錯、緩衝區太小都會留下沒讀完的回應 */
static enum { ANSWER_READ, ANSWER_COMING, ANSWER_LEFT } answer;

static void nss(int level)
{
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_0, level ? GPIO_PIN_SET : GPIO_PIN_RESET);
}

static int module_ready(void)
{
    return HAL_GPIO_ReadPin(GPIOE, GPIO_PIN_1) == GPIO_PIN_SET;
}

static void wait_us(uint32_t us)
{
    uint32_t t0 = micros();
    while (micros() - t0 <= us) { }
}

/* 睡到 DATARDY 變高。semaphore 只是「可能變了」的通知，醒來要再看一次腳位 */
static int wait_answer(uint32_t timeout)
{
    uint32_t start = osKernelGetTickCount();
    do {
        uint32_t used = osKernelGetTickCount() - start;
        if (used >= timeout || osSemaphoreAcquire(sem_ready, timeout - used) != osOK)
            return 0;
    } while (!module_ready());
    return 1;
}

/* ---------------- 中斷：只負責叫醒執行緒 ---------------- */
void EXTI1_IRQHandler(void)
{
    if (__HAL_GPIO_EXTI_GET_IT(GPIO_PIN_1)) {
        __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_1);
        osSemaphoreRelease(sem_ready);
    }
}

void DMA2_Channel2_IRQHandler(void)
{
    HAL_DMA_IRQHandler(&hdma_tx);
}

void HAL_SPI_TxCpltCallback(SPI_HandleTypeDef *h)
{
    if (h == &hspi)
        osSemaphoreRelease(sem_sent);
}

void HAL_SPI_ErrorCallback(SPI_HandleTypeDef *h)
{
    if (h == &hspi) {
        dma_failed = 1;
        osSemaphoreRelease(sem_sent);
    }
}

/* ---------------- 初始化 ---------------- */
static void pins_init(void)
{
    GPIO_InitTypeDef g = { .Mode = GPIO_MODE_OUTPUT_PP, .Pull = GPIO_NOPULL, .Speed = GPIO_SPEED_FREQ_LOW };

    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_GPIOC_CLK_ENABLE();
    __HAL_RCC_GPIOE_CLK_ENABLE();
    __HAL_RCC_SPI3_CLK_ENABLE();
    __HAL_RCC_DMA2_CLK_ENABLE();

    /* 斷線重連時會重跑這裡。GPIOB 還接著 IMU 的 I2C、GPIOC 接著 Wi-Fi 燈，別的執行緒也會改同一組暫存器 */
    taskENTER_CRITICAL();
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_13, GPIO_PIN_RESET);      /* 模組喚醒腳 */
    g.Pin = GPIO_PIN_13;
    HAL_GPIO_Init(GPIOB, &g);
    g.Pin = GPIO_PIN_8;                                         /* 模組重置腳，低電位 = 重置 */
    HAL_GPIO_Init(GPIOE, &g);
    nss(1);
    g.Pin = GPIO_PIN_0;
    g.Speed = GPIO_SPEED_FREQ_MEDIUM;
    HAL_GPIO_Init(GPIOE, &g);
    g.Pin = GPIO_PIN_1;                                         /* DATARDY */
    g.Mode = GPIO_MODE_IT_RISING;
    HAL_GPIO_Init(GPIOE, &g);
    g.Pin = GPIO_PIN_10 | GPIO_PIN_12;                          /* SCK、MOSI */
    g.Mode = GPIO_MODE_AF_PP;
    g.Alternate = GPIO_AF6_SPI3;
    HAL_GPIO_Init(GPIOC, &g);
    g.Pin = GPIO_PIN_11;                                        /* MISO */
    g.Pull = GPIO_PULLUP;
    HAL_GPIO_Init(GPIOC, &g);
    taskEXIT_CRITICAL();
}

static int bus_init(void)
{
    if (!sem_ready) {
        sem_ready = osSemaphoreNew(1, 0, NULL);
        sem_sent  = osSemaphoreNew(1, 0, NULL);
        if (!sem_ready || !sem_sent)
            return -1;
    }
    pins_init();

    hspi.Instance               = SPI3;
    hspi.Init.Mode              = SPI_MODE_MASTER;
    hspi.Init.Direction         = SPI_DIRECTION_2LINES;
    hspi.Init.DataSize          = SPI_DATASIZE_16BIT;
    hspi.Init.CLKPolarity       = SPI_POLARITY_LOW;
    hspi.Init.CLKPhase          = SPI_PHASE_1EDGE;
    hspi.Init.NSS               = SPI_NSS_SOFT;
    hspi.Init.BaudRatePrescaler = SPI_BAUDRATEPRESCALER_8;      /* 80 / 8 = 10 MHz，模組上限 20 MHz */
    hspi.Init.FirstBit          = SPI_FIRSTBIT_MSB;
    hspi.Init.TIMode            = SPI_TIMODE_DISABLE;
    hspi.Init.CRCCalculation    = SPI_CRCCALCULATION_DISABLE;
    if (HAL_SPI_Init(&hspi) != HAL_OK)
        return -1;

    hdma_tx.Instance                 = DMA2_Channel2;           /* SPI3_TX */
    hdma_tx.Init.Request             = DMA_REQUEST_3;
    hdma_tx.Init.Direction           = DMA_MEMORY_TO_PERIPH;
    hdma_tx.Init.PeriphInc           = DMA_PINC_DISABLE;
    hdma_tx.Init.MemInc              = DMA_MINC_ENABLE;
    hdma_tx.Init.PeriphDataAlignment = DMA_PDATAALIGN_HALFWORD;
    hdma_tx.Init.MemDataAlignment    = DMA_MDATAALIGN_HALFWORD;
    hdma_tx.Init.Mode                = DMA_NORMAL;
    hdma_tx.Init.Priority            = DMA_PRIORITY_LOW;
    if (HAL_DMA_Init(&hdma_tx) != HAL_OK)
        return -1;
    __HAL_LINKDMA(&hspi, hdmatx, hdma_tx);

    /* 不開 SPI3 自己的中斷：送資料時沒有人讀 RX，每兩個 word 就會觸發一次溢位中斷，等於白用 DMA。
     * HAL 在送完時會把 RX 清乾淨 */
    HAL_NVIC_SetPriority(EXTI1_IRQn, IRQ_PRIORITY, 0);
    HAL_NVIC_EnableIRQ(EXTI1_IRQn);
    HAL_NVIC_SetPriority(DMA2_Channel2_IRQn, IRQ_PRIORITY, 0);
    HAL_NVIC_EnableIRQ(DMA2_Channel2_IRQn);
    return 0;
}

/* 重置腳拉低再放開，等模組開機並送出提示字元。成功回傳 0 */
int8_t SPI_WIFI_ResetModule(void)
{
    static const uint8_t expected[6] = { 0x15, 0x15, '\r', '\n', '>', ' ' };
    uint8_t  prompt[6];
    unsigned n = 0;

    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_8, GPIO_PIN_RESET);
    osDelay(10);
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_8, GPIO_PIN_SET);
    osDelay(500);
    answer = ANSWER_READ;

    nss(0);
    wait_us(NSS_SETUP_US);
    while (module_ready() && n < sizeof prompt) {
        if (HAL_SPI_Receive(&hspi, &prompt[n], 1, WORD_TIMEOUT_MS) != HAL_OK)
            break;
        n += 2;
    }
    /* DATARDY 有時晚一點才變低，會多讀到幾個填充字元，不能當成失敗 */
    uint8_t filler[2];
    for (int k = 0; module_ready() && k < 8; k++)
        HAL_SPI_Receive(&hspi, filler, 1, WORD_TIMEOUT_MS);
    int clean = !module_ready();
    nss(1);
    return clean && n == sizeof prompt && memcmp(prompt, expected, sizeof prompt) == 0 ? 0 : -1;
}

int8_t SPI_WIFI_Init(uint16_t mode)
{
    if (mode == ES_WIFI_INIT && bus_init() != 0)
        return -1;
    return SPI_WIFI_ResetModule();
}

int8_t SPI_WIFI_DeInit(void)
{
    HAL_SPI_DeInit(&hspi);
    return 0;
}

void SPI_WIFI_Delay(uint32_t ms)
{
    osDelay(ms);
}

/* ---------------- 收送 ---------------- */
static int send_words(const uint8_t *data, uint16_t words)
{
    /* DMA 一次搬 2 個位元組，起點要在偶數位址 */
    if (words < DMA_MIN_WORDS || ((uintptr_t)data & 1u))
        return HAL_SPI_Transmit(&hspi, data, words, WORD_TIMEOUT_MS) == HAL_OK;

    osSemaphoreAcquire(sem_sent, 0);
    dma_failed = 0;
    if (HAL_SPI_Transmit_DMA(&hspi, data, words) != HAL_OK)
        return 0;
    if (osSemaphoreAcquire(sem_sent, DMA_TIMEOUT_MS) != osOK) {
        HAL_SPI_Abort(&hspi);
        return 0;
    }
    return !dma_failed;
}

/* 把上一個指令沒讀完的回應讀掉。讀不完或等不到就回傳 0，上層連續失敗兩次會重置模組 */
static int skip_answer(uint32_t timeout)
{
    uint8_t junk[2];

    if (answer == ANSWER_COMING && !wait_answer(timeout))
        return 0;
    answer = ANSWER_LEFT;
    nss(0);
    wait_us(NSS_SETUP_US);
    for (unsigned n = 0; module_ready(); n += 2) {
        if (n >= ANSWER_MAX || HAL_SPI_Receive(&hspi, junk, 1, WORD_TIMEOUT_MS) != HAL_OK) {
            nss(1);
            return 0;
        }
    }
    nss(1);
    answer = ANSWER_READ;
    return 1;
}

/* 送出指令或資料。回傳時 NSS 還是低的：S3 指令的標頭和內容分兩次呼叫，中間不能放開。
 * NSS 由接著的 SPI_WIFI_ReceiveData() 拉高，模組看到才開始處理。 */
int16_t SPI_WIFI_SendData(const uint8_t *data, uint16_t len, uint32_t timeout)
{
    if (answer != ANSWER_READ && !skip_answer(timeout))
        return ES_WIFI_ERROR_SPI_FAILED;

    uint32_t start = osKernelGetTickCount();
    while (!module_ready()) {
        uint32_t used = osKernelGetTickCount() - start;
        if (used >= timeout)
            return ES_WIFI_ERROR_SPI_FAILED;
        osSemaphoreAcquire(sem_ready, timeout - used);
    }
    /* 現在是高電位，之前的上升緣都過去了。清掉它，之後等到的那一次才是「這個指令處理完」 */
    osSemaphoreAcquire(sem_ready, 0);

    nss(0);
    wait_us(NSS_SETUP_US);
    int ok = len < 2 || send_words(data, len / 2);
    if (ok && (len & 1)) {
        uint8_t last[2] = { data[len - 1], '\n' };              /* 一次傳 2 個位元組，奇數長度補換行 */
        ok = HAL_SPI_Transmit(&hspi, last, 1, WORD_TIMEOUT_MS) == HAL_OK;
    }
    if (!ok) {
        nss(1);                                                 /* 模組可能已經收到完整的指令，還是會回應 */
        answer = ANSWER_COMING;
        return ES_WIFI_ERROR_SPI_FAILED;
    }
    return (int16_t)len;
}

/* 等模組處理完，把回應讀進 data。len = 緩衝區大小。回傳讀到的位元組數 */
int16_t SPI_WIFI_ReceiveData(uint8_t *data, uint16_t len, uint32_t timeout)
{
    int16_t n = 0;

    nss(1);
    if (!wait_answer(timeout)) {
        answer = ANSWER_COMING;
        return ES_WIFI_ERROR_WAITING_DRDY_FALLING;
    }

    nss(0);
    wait_us(NSS_SETUP_US);
    while (module_ready() && n + 2 <= len) {
        if (HAL_SPI_Receive(&hspi, data + n, 1, WORD_TIMEOUT_MS) != HAL_OK) {
            nss(1);
            answer = ANSWER_LEFT;
            return ES_WIFI_ERROR_SPI_FAILED;
        }
        n += 2;
    }
    if (module_ready())
        answer = ANSWER_LEFT;                                   /* 緩衝區滿了，後面的下次送指令前讀掉 */
    nss(1);
    return n;
}
