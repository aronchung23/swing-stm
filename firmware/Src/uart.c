/* uart.c - 中斷驅動的環形緩衝區 UART，主迴圈不會被傳輸卡住 */
#include "uart.h"
#include "app.h"
#include "uart_ring.h"
#include "main.h"

#ifdef RACKET_WIFI
#define RX_SIZE 256u  /* one USB provisioning frame */
#else
#define RX_SIZE 64u
#endif

static UART_HandleTypeDef huart;
static uart_tx_ring_t tx;
static volatile uint8_t  rx_buf[RX_SIZE];
static volatile uint16_t rx_head, rx_tail;
static volatile int rx_wakeup;

void uart_enable_rx_wakeup(void)
{
    rx_wakeup = 1;  /* 只有通訊任務開始執行後，中斷才呼叫 RTOS */
}

void uart_init(void)
{
    huart.Instance = DISCOVERY_COM1;
    huart.Init.BaudRate = UART_BAUD;
    huart.Init.WordLength = UART_WORDLENGTH_8B;
    huart.Init.StopBits = UART_STOPBITS_1;
    huart.Init.Parity = UART_PARITY_NONE;
    huart.Init.Mode = UART_MODE_TX_RX;
    huart.Init.HwFlowCtl = UART_HWCONTROL_NONE;
    huart.Init.OverSampling = UART_OVERSAMPLING_16;
    huart.Init.OneBitSampling = UART_ONE_BIT_SAMPLE_DISABLE;
    huart.AdvancedInit.AdvFeatureInit = UART_ADVFEATURE_NO_INIT;
    BSP_COM_Init(COM1, &huart);

    SET_BIT(DISCOVERY_COM1->CR1, USART_CR1_RXNEIE);
    HAL_NVIC_SetPriority(DISCOVERY_COM1_IRQn, 5, 0);
    HAL_NVIC_EnableIRQ(DISCOVERY_COM1_IRQn);
}

int uart_write(const char *data, unsigned len, int telemetry)
{
    if (!uart_ring_write(&tx, data, len, telemetry ? UART_EVENT_RESERVE : 0))
        return 0;
    SET_BIT(DISCOVERY_COM1->CR1, USART_CR1_TXEIE);
    return 1;
}

int uart_getc(void)
{
    if (rx_head == rx_tail)
        return -1;
    uint8_t c = rx_buf[rx_tail];
    rx_tail = (uint16_t)((rx_tail + 1u) & (RX_SIZE - 1u));
    return c;
}

void uart_irq_handler(void)
{
    USART_TypeDef *u = DISCOVERY_COM1;
    uint32_t isr = u->ISR;

    if (isr & USART_ISR_RXNE) {
        uint8_t c = (uint8_t)u->RDR;
        uint16_t next = (uint16_t)((rx_head + 1u) & (RX_SIZE - 1u));
        if (next != rx_tail) {
            int was_empty = rx_head == rx_tail;
            rx_buf[rx_head] = c;
            rx_head = next;
            if (was_empty && rx_wakeup) osThreadFlagsSet(th_comm, COMM_FLAG_RX);
        }
    }
    if (isr & (USART_ISR_ORE | USART_ISR_FE | USART_ISR_NE))
        u->ICR = USART_ICR_ORECF | USART_ICR_FECF | USART_ICR_NCF;

    if ((isr & USART_ISR_TXE) && (u->CR1 & USART_CR1_TXEIE)) {
        if (tx.head != tx.tail) {
            u->TDR = tx.bytes[tx.tail];
            tx.tail = (uint16_t)((tx.tail + 1u) & (UART_TX_SIZE - 1u));
        } else {
            CLEAR_BIT(u->CR1, USART_CR1_TXEIE);
        }
    }
}
