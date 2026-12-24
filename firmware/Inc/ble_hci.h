/*
 * ble_hci.h - 板上 BLE 模組 SPBTLE-RF (BlueNRG-MS) 的 SPI 傳輸層
 *
 * 模組本身跑完整的 BLE 協定堆疊，MCU 透過 SPI3 送 ACI/HCI 指令、收事件：
 *   SPI3  SCK=PC10 MISO=PC11 MOSI=PC12   CS=PD13   IRQ=PE6（高電位＝模組有資料要給我們）   RESET=PA8
 *
 * 指令的封包格式沿用 ST 的 ble_core（bluenrg_*_aci.c），它們只需要我們提供 hci_send_req()。
 * 所有函式都只能在 BLE 執行緒裡呼叫（一次只會有一個指令在等回應，所以不需要鎖）。
 */
#ifndef BLE_HCI_H
#define BLE_HCI_H

#include <stdint.h>

void ble_hw_init(void);            /* GPIO、SPI3、EXTI */
void ble_hw_reset(void);           /* 拉 RESET 腳重開模組 */
int  ble_irq_pending(void);        /* 模組是否有事件等著被讀 */
void ble_poll(void);               /* 讀一次 SPI，把裡面的事件交給 ble_on_event() */

/* 非同步事件（連線、斷線、對方寫入特徵值...）。在 ble_poll() 或等待指令回應時被呼叫，
 * 裡面不可以再送指令，只能記下狀態，讓執行緒主迴圈處理。由 app_ble.c 實作。 */
void ble_on_event(uint8_t evt, const uint8_t *data, uint8_t len);

#endif
