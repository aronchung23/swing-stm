/*
 * store.h - 斷電也要留著的資料，存在 MCU 內建 flash 的最後兩頁（各 2 KB）
 *
 *   bank 2 第 255 頁 0x080FF800：DTW 樣板
 *   bank 2 第 254 頁 0x080FF000：記著的 Wi-Fi 網路（v24 起一個，v25 起四個），插任何電源都能自己連
 *
 * 程式在 bank 1，擦寫 bank 2 時照常執行；重新燒錄韌體也不會蓋到這兩頁。
 * v25 起只存由密碼算出來的金鑰，不存密碼。但金鑰沒有加密，拿到板子又有 ST-Link 的人讀得出來，
 * 有了它就能加入那個網路。歸還或借出板子前先清掉：
 *   tools\python.cmd tools\wifi_setup.py COM6 --forget
 */
#ifndef STORE_H
#define STORE_H

#include <stdint.h>
#include "dtw.h"

typedef struct {
    char    ssid[33];
    uint8_t key[32];                        /* WPA2 金鑰，見 wpa_key.c */
    uint8_t pc[4];                          /* 上次在這個網路找到的電腦，全 0 = 還沒找到過 */
    uint8_t ip[4], mask[4], gateway[4];     /* 上次路由器給的位址。ip 全 0 = 每次重新要：
                                             * gateway 有值是這個路由器給得很快（手機熱點），全 0 是還不知道 */
} wifi_net_t;

#define WIFI_NETWORKS 4
typedef struct {
    uint8_t    count : 4,                   /* 記著幾個 */
               last  : 4;                   /* 上次在第幾個找到電腦（v25 沒有這一欄，那 4 個位元都是 0） */
    wifi_net_t net[WIFI_NETWORKS];          /* 順序就是優先順序，由使用者決定：最後從 USB 設定的排最前面 */
} wifi_saved_t;

void store_init(void);                     /* 建立執行緒之前呼叫一次 */

int store_load(dtw_store_t *out);          /* 1 = 讀到有效資料，0 = 沒有存過或資料損毀 */
int store_save(const dtw_store_t *in);     /* 0 = 成功（寫完會讀回來比對） */

int store_wifi_load(wifi_saved_t *out);
int store_wifi_save(const wifi_saved_t *in);
int store_wifi_clear(void);

#endif
