#ifndef UART_RING_H
#define UART_RING_H

#include <stdint.h>

#define UART_TX_SIZE 2048u
#define UART_EVENT_RESERVE 224u   /* 兩條最長 ASCII 行，供辨識和揮拍等事件使用 */

typedef struct {
    volatile uint16_t head, tail;
    volatile uint8_t bytes[UART_TX_SIZE];
} uart_tx_ring_t;

/* 單一任務寫 head，只有 TX 中斷寫 tail。完成整行後才發布新的 head。 */
static inline int uart_ring_write(uart_tx_ring_t *r, const char *data, unsigned len, unsigned reserve)
{
    unsigned head = r->head;
    unsigned free_bytes = (r->tail - head - 1u) & (UART_TX_SIZE - 1u);
    if (len > free_bytes || reserve > free_bytes - len)
        return 0;
    for (unsigned i = 0; i < len; ++i) {
        r->bytes[head] = (uint8_t)data[i];
        head = (head + 1u) & (UART_TX_SIZE - 1u);
    }
    r->head = (uint16_t)head;
    return 1;
}
#endif
