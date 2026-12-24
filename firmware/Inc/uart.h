/* uart.h - USART1（接到 ST-Link 虛擬 COM port）中斷式收發 */
#ifndef UART_H
#define UART_H

#define UART_BAUD 460800

void uart_init(void);
void uart_enable_rx_wakeup(void);
/* 非阻塞整包寫入；成功回 1，空間不足回 0。 */
int uart_write(const char *data, unsigned len, int telemetry);
/* 讀一個收到的位元組，沒有資料回傳 -1 */
int  uart_getc(void);
void uart_irq_handler(void);

#endif
