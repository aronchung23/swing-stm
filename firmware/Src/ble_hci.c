/* ble_hci.c - BlueNRG-MS 的 SPI 傳輸層與 hci_send_req()，說明見 ble_hci.h */
#include "ble_hci.h"
#include "app.h"
#include "main.h"
#include "FreeRTOS.h"
#include "task.h"
#include <string.h>

#include "hci_const.h"
#include "hci_tl_io.h"

#define CS_PORT    GPIOD
#define CS_PIN     GPIO_PIN_13
#define IRQ_PORT   GPIOE
#define IRQ_PIN    GPIO_PIN_6
#define RST_PORT   GPIOA
#define RST_PIN    GPIO_PIN_8

#define SPI_READY          0x02     /* 模組回的標頭第一個位元組：已醒來、可以傳輸 */
#define RX_MAX             300      /* 一個 HCI 事件最大 258 位元組 */
#define CMD_TIMEOUT_MS     1000
#define WRITE_TIMEOUT_MS   100

static SPI_HandleTypeDef hspi;
static uint8_t rx_buf[RX_MAX];
static uint8_t ff_buf[RX_MAX];        /* 讀取時送出的填充位元組 0xFF */
static uint8_t sink_buf[4 + 255];      /* 寫入時模組回的位元組，不需要 */

/* 目前在等回應的指令 */
static struct {
    struct hci_request *req;
    uint16_t opcode;
    volatile int done;
} pending;

/* cs(1)：選取模組（CS 拉低）；cs(0)：放開 */
static void cs(int select)
{
    HAL_GPIO_WritePin(CS_PORT, CS_PIN, select ? GPIO_PIN_RESET : GPIO_PIN_SET);
}

void ble_hw_init(void)
{
    GPIO_InitTypeDef g = { 0 };

    memset(ff_buf, 0xFF, sizeof ff_buf);

    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_GPIOC_CLK_ENABLE();
    __HAL_RCC_GPIOD_CLK_ENABLE();
    __HAL_RCC_GPIOE_CLK_ENABLE();
    __HAL_RCC_SPI3_CLK_ENABLE();

    /* SPI3 在這塊板子上是 BLE、WiFi、Sub-GHz 三個模組共用的，
     * 另外兩個模組的片選要拉高，免得它們跟我們搶 MISO。 */
    g.Mode = GPIO_MODE_OUTPUT_PP;
    g.Pull = GPIO_NOPULL;
    g.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_0, GPIO_PIN_SET);       /* WiFi (ISM43362) CS */
    g.Pin = GPIO_PIN_0;
    HAL_GPIO_Init(GPIOE, &g);
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_5, GPIO_PIN_SET);       /* Sub-GHz (SPSGRF) CS */
    g.Pin = GPIO_PIN_5;
    HAL_GPIO_Init(GPIOB, &g);

    cs(0);                                                    /* CS 先拉高（不選取） */
    g.Pin = CS_PIN;
    HAL_GPIO_Init(CS_PORT, &g);

    HAL_GPIO_WritePin(RST_PORT, RST_PIN, GPIO_PIN_RESET);     /* 先壓在 reset */
    g.Pin = RST_PIN;
    g.Speed = GPIO_SPEED_FREQ_LOW;
    HAL_GPIO_Init(RST_PORT, &g);

    g.Pin = GPIO_PIN_10 | GPIO_PIN_11 | GPIO_PIN_12;
    g.Mode = GPIO_MODE_AF_PP;
    g.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    g.Alternate = GPIO_AF6_SPI3;
    HAL_GPIO_Init(GPIOC, &g);

    hspi.Instance = SPI3;
    hspi.Init.Mode = SPI_MODE_MASTER;
    hspi.Init.Direction = SPI_DIRECTION_2LINES;
    hspi.Init.DataSize = SPI_DATASIZE_8BIT;
    hspi.Init.CLKPolarity = SPI_POLARITY_LOW;
    hspi.Init.CLKPhase = SPI_PHASE_1EDGE;
    hspi.Init.NSS = SPI_NSS_SOFT;
    hspi.Init.BaudRatePrescaler = SPI_BAUDRATEPRESCALER_16;   /* 80 MHz / 16 = 5 MHz（模組上限 8 MHz） */
    hspi.Init.FirstBit = SPI_FIRSTBIT_MSB;
    hspi.Init.TIMode = SPI_TIMODE_DISABLE;
    hspi.Init.CRCCalculation = SPI_CRCCALCULATION_DISABLE;
    hspi.Init.CRCPolynomial = 7;
    HAL_SPI_Init(&hspi);
    __HAL_SPI_ENABLE(&hspi);

    /* IRQ：上升緣觸發 EXTI，ISR 只設 thread flag 喚醒 BLE 執行緒 */
    g.Pin = IRQ_PIN;
    g.Mode = GPIO_MODE_IT_RISING;
    g.Pull = GPIO_PULLDOWN;
    g.Alternate = 0;
    HAL_GPIO_Init(IRQ_PORT, &g);
    HAL_NVIC_SetPriority(EXTI9_5_IRQn, 6, 0);
    HAL_NVIC_EnableIRQ(EXTI9_5_IRQn);
}

void ble_hw_reset(void)
{
    HAL_GPIO_WritePin(RST_PORT, RST_PIN, GPIO_PIN_RESET);
    osDelay(10);
    HAL_GPIO_WritePin(RST_PORT, RST_PIN, GPIO_PIN_SET);
    osDelay(10);
}

int ble_irq_pending(void)
{
    return HAL_GPIO_ReadPin(IRQ_PORT, IRQ_PIN) == GPIO_PIN_SET;
}

/* 每次傳輸都先交換 5 位元組標頭：
 *   我們送 {0x0A 寫 / 0x0B 讀, 0, 0, 0, 0}
 *   模組回 {0x02 就緒, 可寫入位元組數(2), 待讀取位元組數(2)}
 * 模組平常在睡覺，CS 拉低才會醒，所以第一次常常回「還沒就緒」，放開 CS 再試一次就好。 */
static int spi_write(const uint8_t *data, uint16_t len)
{
    static const uint8_t head[5] = { 0x0A, 0, 0, 0, 0 };
    uint8_t resp[5];
    int ret;

    cs(1);
    HAL_SPI_TransmitReceive(&hspi, (uint8_t *)head, resp, 5, 20);
    if (resp[0] != SPI_READY)
        ret = -1;
    else if (resp[1] < len)
        ret = -2;                       /* 模組的接收緩衝區不夠大 */
    else
        ret = HAL_SPI_TransmitReceive(&hspi, (uint8_t *)data, sink_buf, len, 50) == HAL_OK ? 0 : -3;
    cs(0);
    return ret;
}

static int spi_read(uint8_t *buf, uint16_t max)
{
    static const uint8_t head[5] = { 0x0B, 0, 0, 0, 0 };
    uint8_t resp[5];
    uint16_t n = 0;

    cs(1);
    HAL_SPI_TransmitReceive(&hspi, (uint8_t *)head, resp, 5, 20);
    if (resp[0] == SPI_READY) {
        n = (uint16_t)(resp[3] | (resp[4] << 8));
        if (n > max)
            n = max;
        if (n > 0 && HAL_SPI_TransmitReceive(&hspi, ff_buf, buf, n, 50) != HAL_OK)
            n = 0;
    }
    cs(0);
    return n;
}

static void spin_us(uint32_t us)
{
    uint32_t t0 = micros();
    while ((uint32_t)(micros() - t0) < us) { }
}

/* 一個 HCI 事件：指令回應交給正在等的 hci_send_req()，其餘交給應用層 */
static void handle_event(uint8_t evt, const uint8_t *d, uint8_t len)
{
    struct hci_request *r = pending.req;

    if (evt == EVT_CMD_COMPLETE && len >= 3) {
        /* numcmd(1) opcode(2) 回傳參數... */
        uint16_t op = (uint16_t)(d[1] | (d[2] << 8));
        if (r && !pending.done && op == pending.opcode) {
            uint16_t n = (uint16_t)(len - 3);
            if (n > r->rlen)
                n = r->rlen;
            r->rlen = n;
            if (r->rparam && n)
                memcpy(r->rparam, d + 3, n);
            pending.done = 1;
        }
    } else if (evt == EVT_CMD_STATUS && len >= 4) {
        /* status(1) numcmd(1) opcode(2) */
        uint16_t op = (uint16_t)(d[2] | (d[3] << 8));
        if (r && !pending.done && op == pending.opcode) {
            if (r->rparam && r->rlen)
                *(uint8_t *)r->rparam = d[0];
            pending.done = 1;
        }
    } else {
        ble_on_event(evt, d, len);
    }
}

void ble_poll(void)
{
    int n = spi_read(rx_buf, RX_MAX);
    const uint8_t *p = rx_buf;

    /* 一次讀到的資料裡可能接著好幾個事件：{0x04, 事件碼, 長度, 內容...} */
    while (n >= 3 && p[0] == HCI_EVENT_PKT) {
        int total = 3 + p[2];
        if (total > n)
            break;
        handle_event(p[1], p + 3, p[2]);
        p += total;
        n -= total;
    }
}

/* ST 的 ACI 函式都透過這個函式送指令並等回應 */
int32_t hci_send_req(struct hci_request *r, uint8_t async)
{
    (void)async;
    uint8_t pkt[4 + 255];
    uint16_t opcode = (uint16_t)((r->ocf & 0x03ff) | (r->ogf << 10));

    configASSERT(osThreadGetId() == th_ble);
    if (r->clen > 255)
        return -1;
    pkt[0] = HCI_COMMAND_PKT;
    pkt[1] = (uint8_t)opcode;
    pkt[2] = (uint8_t)(opcode >> 8);
    pkt[3] = (uint8_t)r->clen;
    if (r->clen)
        memcpy(pkt + 4, r->cparam, r->clen);

    pending.req = r;
    pending.opcode = opcode;
    pending.done = 0;

    uint32_t t0 = HAL_GetTick();
    int tries = 0;
    while (spi_write(pkt, (uint16_t)(4 + r->clen)) != 0) {
        if (HAL_GetTick() - t0 > WRITE_TIMEOUT_MS) {
            pending.req = NULL;
            return -1;
        }
        if (++tries < 8)
            spin_us(300);               /* 等模組醒來 */
        else
            osDelay(1);
    }

    t0 = HAL_GetTick();
    while (!pending.done) {
        if (!ble_irq_pending()) {
            osThreadFlagsWait(BLE_FLAG_IRQ, osFlagsWaitAny, 2);
            if (!ble_irq_pending()) {
                if (HAL_GetTick() - t0 > CMD_TIMEOUT_MS) {
                    pending.req = NULL;
                    return -1;
                }
                continue;
            }
        }
        ble_poll();
    }
    pending.req = NULL;
    return 0;
}
