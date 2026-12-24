/* store.c - 樣板與 Wi-Fi 設定的 flash 儲存，說明見 store.h */
#include "store.h"
#include "main.h"
#include "wpa_key.h"
#include "cmsis_os2.h"
#include <string.h>

#define PAGE_BYTES   2048u
#define PAGE_ADDR(p) (0x08080000u + (p) * PAGE_BYTES)       /* bank 2 */
#define TPL_PAGE     255u
#define WIFI_PAGE    254u
#define TPL_MAGIC    0x31575444u            /* "DTW1" */
#define WIFI_MAGIC   0x32464957u            /* "WIF2" */
#define WIFI1_MAGIC  0x31464957u            /* "WIF1"：v24 的格式，只有一個網路 */

/* sum = data 每個位元組的總和，用來發現寫到一半斷電之類的損毀 */
typedef struct { uint32_t magic, sum; dtw_store_t  data; } tpl_record_t;
typedef struct { uint32_t magic, sum; wifi_saved_t data; } wifi_record_t;
typedef struct { uint8_t pc[4]; char ssid[33], password[64]; } wifi1_saved_t;
typedef struct { uint32_t magic, sum; wifi1_saved_t data; } wifi1_record_t;

/* flash 一次要寫 8 位元組（doubleword），所以用 union 讓緩衝區對齊並補滿到 8 的倍數 */
static union {
    tpl_record_t  tpl;
    wifi_record_t wifi;
    uint64_t      dw[(sizeof(tpl_record_t) + 7u) / 8u];
} buf;

_Static_assert(sizeof buf <= PAGE_BYTES, "record does not fit in one flash page");
_Static_assert(sizeof(wifi_record_t) <= sizeof(tpl_record_t), "buf is sized by the template record");

/* DSP 執行緒存樣板、Wi-Fi 執行緒存網路設定，共用 buf 和 flash 控制器 */
static osMutexId_t mtx_flash;

void store_init(void)
{
    mtx_flash = osMutexNew(NULL);
}

static uint32_t checksum(const void *data, uint32_t bytes)
{
    const uint8_t *p = data;
    uint32_t s = 0;
    for (uint32_t i = 0; i < bytes; i++)
        s += p[i];
    return s;
}

/* 擦掉一頁，寫進 buf 的前 bytes 個位元組，再讀回來比對。bytes = 0 就只擦。0 = 成功 */
static int write_page(uint32_t page, uint32_t bytes)
{
    FLASH_EraseInitTypeDef erase = {
        .TypeErase = FLASH_TYPEERASE_PAGES, .Banks = FLASH_BANK_2, .Page = page, .NbPages = 1 };
    uint32_t page_error = 0;
    int ret = 0;

    HAL_FLASH_Unlock();
    __HAL_FLASH_CLEAR_FLAG(FLASH_FLAG_ALL_ERRORS);
    if (HAL_FLASHEx_Erase(&erase, &page_error) != HAL_OK) {
        ret = -1;
    } else {
        for (uint32_t k = 0; k < (bytes + 7u) / 8u; k++) {
            if (HAL_FLASH_Program(FLASH_TYPEPROGRAM_DOUBLEWORD, PAGE_ADDR(page) + 8u * k, buf.dw[k]) != HAL_OK) {
                ret = -2;
                break;
            }
        }
    }
    HAL_FLASH_Lock();

    if (ret == 0 && memcmp((const void *)PAGE_ADDR(page), &buf, bytes) != 0)
        ret = -3;
    return ret;
}

/* ---------------- DTW 樣板 ---------------- */
int store_load(dtw_store_t *out)
{
    const tpl_record_t *r = (const tpl_record_t *)PAGE_ADDR(TPL_PAGE);

    if (r->magic != TPL_MAGIC || r->sum != checksum(&r->data, sizeof r->data))
        return 0;
    for (int c = 0; c < DTW_CLASSES; c++)
        if (r->data.count[c] > DTW_PER_CLASS)
            return 0;
    *out = r->data;
    return 1;
}

int store_save(const dtw_store_t *in)
{
    osMutexAcquire(mtx_flash, osWaitForever);
    memset(&buf, 0xFF, sizeof buf);
    buf.tpl.magic = TPL_MAGIC;
    buf.tpl.data = *in;
    buf.tpl.sum = checksum(in, sizeof *in);
    int ret = write_page(TPL_PAGE, sizeof buf.tpl);
    osMutexRelease(mtx_flash);
    return ret;
}

/* ---------------- Wi-Fi 設定 ---------------- */
/* v24 存的設定直接沿用，更新韌體後不用重新輸入密碼。要算金鑰，約半秒 */
static int load_wifi1(wifi_saved_t *out)
{
    const wifi1_record_t *r = (const wifi1_record_t *)PAGE_ADDR(WIFI_PAGE);

    if (r->magic != WIFI1_MAGIC || r->sum != checksum(&r->data, sizeof r->data))
        return 0;
    if (!r->data.ssid[0] || !memchr(r->data.ssid, 0, sizeof r->data.ssid) ||
        !memchr(r->data.password, 0, sizeof r->data.password))
        return 0;
    memset(out, 0, sizeof *out);
    out->count = 1;
    strcpy(out->net[0].ssid, r->data.ssid);
    memcpy(out->net[0].pc, r->data.pc, 4);
    wpa_key(r->data.ssid, r->data.password, out->net[0].key);
    return 1;
}

int store_wifi_load(wifi_saved_t *out)
{
    const wifi_record_t *r = (const wifi_record_t *)PAGE_ADDR(WIFI_PAGE);

    if (r->magic != WIFI_MAGIC || r->sum != checksum(&r->data, sizeof r->data))
        return load_wifi1(out);
    if (!r->data.count || r->data.count > WIFI_NETWORKS || r->data.last >= r->data.count)
        return 0;
    for (unsigned k = 0; k < r->data.count; k++)
        if (!r->data.net[k].ssid[0] || !memchr(r->data.net[k].ssid, 0, sizeof r->data.net[k].ssid))
            return 0;
    *out = r->data;
    return 1;
}

int store_wifi_save(const wifi_saved_t *in)
{
    osMutexAcquire(mtx_flash, osWaitForever);
    memset(&buf, 0xFF, sizeof buf);
    buf.wifi.magic = WIFI_MAGIC;
    buf.wifi.data = *in;
    buf.wifi.sum = checksum(in, sizeof *in);
    int ret = write_page(WIFI_PAGE, sizeof buf.wifi);
    memset(&buf, 0, sizeof buf);            /* RAM 裡不多留一份金鑰 */
    osMutexRelease(mtx_flash);
    return ret;
}

int store_wifi_clear(void)
{
    osMutexAcquire(mtx_flash, osWaitForever);
    int ret = write_page(WIFI_PAGE, 0);
    osMutexRelease(mtx_flash);
    return ret;
}
