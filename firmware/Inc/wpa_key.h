/* wpa_key.h - 由 Wi-Fi 名稱和密碼算出 WPA2 金鑰 */
#pragma once
#include <stdint.h>

void wpa_key(const char *ssid, const char *password, uint8_t key[32]);
