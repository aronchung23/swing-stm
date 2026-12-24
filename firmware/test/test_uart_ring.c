#include "uart_ring.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(void)
{
    uart_tx_ring_t ring = {0};
    char block[UART_TX_SIZE];
    memset(block, 'r', sizeof block);
    unsigned bulk = UART_TX_SIZE - 1 - UART_EVENT_RESERVE;
    assert(uart_ring_write(&ring, block, bulk, UART_EVENT_RESERVE));
    assert(!uart_ring_write(&ring, "R\n", 2, UART_EVENT_RESERVE));
    assert(ring.head == bulk);
    assert(uart_ring_write(&ring, block, UART_EVENT_RESERVE - 2, 0));
    assert(!uart_ring_write(&ring, "H,9\n", 4, 0));
    assert(ring.head == UART_TX_SIZE - 3 && ring.bytes[ring.head] == 0);
    assert(uart_ring_write(&ring, "G\n", 2, 0));  /* 恰好填滿 */
    assert(!uart_ring_write(&ring, "H\n", 2, 0));
    ring.tail = 4;                               /* ISR 送走 4 bytes */
    assert(uart_ring_write(&ring, "H,9\n", 4, 0));
    assert(ring.head == 3 && ring.bytes[UART_TX_SIZE-1] == 'H');
    assert(ring.bytes[0] == ',' && ring.bytes[1] == '9' && ring.bytes[2] == '\n');
    puts("UART whole-line admission, reserve, full ring, wrap: OK");
    return 0;
}
