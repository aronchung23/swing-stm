#pragma once
#include "app.h"

osThreadId_t wifi_create(void);
int wifi_usb_char(int c);
int wifi_streaming(void);
int wifi_raw_streaming(void);
void wifi_post(const msg_t *msg);
int app_format_msg(char line[112], const msg_t *msg);

/* 黃燈：不亮 = 還沒有網路設定，快閃 = 正在加入網路，亮著每秒暗一下 = 網路好了、還沒找到電腦的遊戲，恆亮 = 可以打了 */
typedef enum { WIFI_LIGHT_OFF, WIFI_LIGHT_BLINK, WIFI_LIGHT_SEARCH, WIFI_LIGHT_ON } wifi_light_t;
wifi_light_t wifi_light(void);
