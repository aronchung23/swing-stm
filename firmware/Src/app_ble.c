/*
 * app_ble.c - BLE 執行緒：把球拍資料用藍牙低功耗送給電腦（不用接 USB 線）
 *
 * 角色：GAP Peripheral + GATT Server。服務採用常見的 Nordic UART Service (NUS) UUID：
 *   服務   6E400001-B5A3-F393-E0A9-E50E24DCCA9E
 *   TX 特徵 6E400003-...  Notify   板子 -> 電腦（姿態、揮拍、按鈕、心跳）
 *   RX 特徵 6E400002-...  Write    電腦 -> 板子（單一字元指令，跟 UART 一樣）
 * 廣播名稱 "Racket-<UID>"，電腦端的 bridge.py 用名稱找板子。
 *
 * 一個通知最多 20 位元組，所以不送 ASCII，改送精簡的二進位：
 *   [類型字母 1 byte] [int16 小端序 x N]         Q:6 個  H:9 個  B:1 個  C:3 個
 *   I 比較特別： 'I' [uid 4 bytes] [fw 1 byte] [int16 x 6]
 * 內容與 UART 的文字協定一一對應（少了時間戳），bridge.py 會還原成同樣的文字行。
 * 208 Hz 原始資料串流 (R) 資料量太大，只走 UART。
 *
 *   其他執行緒 --app_post()--> q_ble --+
 *                                      +--> BLE 執行緒 --SPI3--> BlueNRG-MS 模組 ~~~> 電腦
 *   模組 IRQ (PE6) --EXTI--thread flag-+
 */
#include "app.h"
#include "main.h"
#include "ble_hci.h"
#include <string.h>
#include <stdio.h>

#include "ble_status.h"
#include "link_layer.h"
#include "hci_const.h"
#include "bluenrg_aci_const.h"
#include "bluenrg_gatt_server.h"
#include "bluenrg_gap.h"
#include "bluenrg_gap_aci.h"
#include "bluenrg_gatt_aci.h"
#include "bluenrg_hal_aci.h"

#define ADV_INTERVAL_MIN      0x00A0    /* 100 ms（單位 0.625 ms） */
#define ADV_INTERVAL_MAX      0x00F0    /* 150 ms */
#define CONN_INTERVAL_MIN     6         /* 7.5 ms（單位 1.25 ms）：越短延遲越低 */
#define CONN_INTERVAL_MAX     12        /* 15 ms */
#define CONN_TIMEOUT          200       /* 2 秒沒收到就算斷線（單位 10 ms） */
#define PARAM_UPDATE_DELAY_MS 1000      /* 連上後等電腦做完服務探索再要求縮短連線間隔 */
#define NOTIFY_MAX            20
#define POSE_BACKLOG_MAX      3         /* 佇列裡積太多筆姿態就丟掉舊的，只送最新的 */

/* NUS UUID（小端序） */
#define NUS_UUID(x) { 0x9E, 0xCA, 0xDC, 0x24, 0x0E, 0xE5, 0xA9, 0xE0, 0x93, 0xF3, 0xA3, 0xB5, (x), 0x00, 0x40, 0x6E }
static const uint8_t uuid_svc[16] = NUS_UUID(0x01);
static const uint8_t uuid_rx[16]  = NUS_UUID(0x02);
static const uint8_t uuid_tx[16]  = NUS_UUID(0x03);

volatile uint8_t g_ble_state = BLE_STATE_INIT;
volatile uint8_t g_ble_interval;        /* 目前的連線間隔（單位 1.25 ms） */
volatile uint8_t g_ble_err;             /* 初始化失敗在第幾步，0 = 沒有失敗 */
volatile uint8_t g_ble_streaming;       /* 電腦已連線且訂閱通知：app_post() 看這個決定要不要複製一份給 BLE */

/* 以下只有 BLE 執行緒會讀寫（ble_on_event 也是在 BLE 執行緒裡被呼叫的） */
static uint8_t  hal_ready, connected, notify_on, need_adv, need_param;
static uint16_t conn_handle, svc_h, tx_h, rx_h;
static uint32_t t_connected;
static char     dev_name[20];
static uint8_t  dev_name_len;

static uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

static void update_state(void)
{
    g_ble_streaming = connected && notify_on;
    if (g_ble_state == BLE_STATE_INIT || g_ble_state == BLE_STATE_FAILED)
        return;
    g_ble_state = !connected ? BLE_STATE_ADVERTISING : notify_on ? BLE_STATE_STREAMING : BLE_STATE_CONNECTED;
}

void ble_on_event(uint8_t evt, const uint8_t *d, uint8_t len)
{
    if (evt == EVT_DISCONN_COMPLETE) {
        connected = 0;
        notify_on = 0;
        need_adv = 1;                   /* 斷線後要重新開始廣播，電腦才連得回來 */
        g_ble_interval = 0;
    } else if (evt == EVT_LE_META_EVENT && len >= 1) {
        if (d[0] == EVT_LE_CONN_COMPLETE && len >= 19 && d[1] == 0) {
            /* subevent, status, handle(2), role, 對方位址型態, 對方位址(6), interval(2), ... */
            conn_handle = rd16(d + 2);
            g_ble_interval = (uint8_t)rd16(d + 12);
            connected = 1;
            notify_on = 0;
            need_param = 1;
            t_connected = osKernelGetTickCount();
        } else if (d[0] == EVT_LE_CONN_UPDATE_COMPLETE && len >= 10 && d[1] == 0) {
            g_ble_interval = (uint8_t)rd16(d + 4);
        }
    } else if (evt == EVT_VENDOR && len >= 2) {
        uint16_t ecode = rd16(d);
        if (ecode == EVT_BLUE_HAL_INITIALIZED) {
            hal_ready = 1;
        } else if (ecode == EVT_BLUE_GATT_ATTRIBUTE_MODIFIED && len >= 9) {
            /* ecode(2), conn(2), attr handle(2), 資料長度(1), offset(2), 資料... */
            uint16_t attr = rd16(d + 4);
            uint8_t  n = d[6];
            const uint8_t *val = d + 9;
            if (n > len - 9)
                n = (uint8_t)(len - 9);
            if (attr == tx_h + 2 && n >= 1)             /* TX 特徵的 CCCD：電腦訂閱 / 取消通知 */
                notify_on = val[0] & 1;
            else if (attr == rx_h + 1)                  /* RX 特徵的值：電腦送來的指令 */
                for (uint8_t i = 0; i < n; i++)
                    app_command(val[i]);
        }
    }
    update_state();
}

static void pump_events(void)
{
    while (ble_irq_pending())
        ble_poll();
}

static tBleStatus start_advertising(void)
{
    char local[1 + sizeof dev_name];
    local[0] = AD_TYPE_COMPLETE_LOCAL_NAME;
    memcpy(local + 1, dev_name, dev_name_len);
    return aci_gap_set_discoverable(ADV_IND, ADV_INTERVAL_MIN, ADV_INTERVAL_MAX, PUBLIC_ADDR,
                                    NO_WHITE_LIST_USE, (uint8_t)(1 + dev_name_len), local,
                                    0, NULL, CONN_INTERVAL_MIN, CONN_INTERVAL_MAX);
}

/* 要求電腦（Central）把連線間隔縮短。連線參數是 Central 決定的，Peripheral 只能提出請求。 */
static tBleStatus request_fast_connection(void)
{
    struct hci_request rq;
    uint8_t status = BLE_STATUS_TIMEOUT;
    uint8_t cp[10];
    const uint16_t v[5] = { conn_handle, CONN_INTERVAL_MIN, CONN_INTERVAL_MAX, 0, CONN_TIMEOUT };
    for (int i = 0; i < 5; i++) {
        cp[2 * i] = (uint8_t)v[i];
        cp[2 * i + 1] = (uint8_t)(v[i] >> 8);
    }
    memset(&rq, 0, sizeof rq);
    rq.ogf = OGF_VENDOR_CMD;
    rq.ocf = OCF_L2CAP_CONN_PARAM_UPDATE_REQ;
    rq.event = EVT_CMD_STATUS;
    rq.cparam = cp;
    rq.clen = sizeof cp;
    rq.rparam = &status;
    rq.rlen = 1;
    if (hci_send_req(&rq, 0) < 0)
        return BLE_STATUS_TIMEOUT;
    return status;
}

/* 回傳 0 表示成功，否則是失敗的步驟編號（會出現在心跳封包裡，方便除錯） */
static int ble_setup(void)
{
    uint16_t gap_h, name_h, appearance_h;
    uint32_t uid = app_board_uid();
    const uint8_t addr[6] = { (uint8_t)uid, (uint8_t)(uid >> 8), (uint8_t)(uid >> 16), 0xE1, 0x80, 0x02 };

    dev_name_len = (uint8_t)snprintf(dev_name, sizeof dev_name, "Racket-%08lX", (unsigned long)uid);

    ble_hw_init();
    ble_hw_reset();
    /* 模組開機完成會送 EVT_BLUE_HAL_INITIALIZED */
    for (uint32_t t0 = osKernelGetTickCount(); !hal_ready && osKernelGetTickCount() - t0 < 1000; ) {
        if (ble_irq_pending())
            ble_poll();
        else
            osThreadFlagsWait(BLE_FLAG_IRQ, osFlagsWaitAny, 10);
    }
    if (!hal_ready)
        return 1;

    if (aci_hal_write_config_data(CONFIG_DATA_PUBADDR_OFFSET, CONFIG_DATA_PUBADDR_LEN, addr))
        return 2;
    if (aci_gatt_init())
        return 3;
    if (aci_gap_init(GAP_PERIPHERAL_ROLE, 0, dev_name_len, &gap_h, &name_h, &appearance_h))
        return 4;
    if (aci_gatt_update_char_value(gap_h, name_h, 0, dev_name_len, dev_name))
        return 5;

    /* 屬性數：服務 1 + TX（宣告、值、CCCD）3 + RX（宣告、值）2 */
    if (aci_gatt_add_serv(UUID_TYPE_128, uuid_svc, PRIMARY_SERVICE, 7, &svc_h))
        return 6;
    if (aci_gatt_add_char(svc_h, UUID_TYPE_128, uuid_tx, NOTIFY_MAX, CHAR_PROP_NOTIFY,
                          ATTR_PERMISSION_NONE, 0, 16, 1, &tx_h))
        return 7;
    if (aci_gatt_add_char(svc_h, UUID_TYPE_128, uuid_rx, NOTIFY_MAX,
                          CHAR_PROP_WRITE | CHAR_PROP_WRITE_WITHOUT_RESP, ATTR_PERMISSION_NONE,
                          GATT_NOTIFY_ATTRIBUTE_WRITE, 16, 1, &rx_h))
        return 8;

    aci_hal_set_tx_power_level(1, 4);
    if (start_advertising())
        return 9;
    return 0;
}

/* 把一則訊息編成二進位通知送出。模組的傳送緩衝區滿了（電腦收得比我們送得慢）時：
 * 姿態直接丟掉（反正下一筆馬上來），揮拍 / 按鈕這種不能掉的就等一下再試。 */
static void ble_send(const msg_t *m)
{
    uint8_t b[NOTIFY_MAX];
    int n = 0;

    b[n++] = (uint8_t)app_msg_letter(m->type);
    if (m->type == MSG_INFO) {
        uint32_t uid = app_board_uid();
        memcpy(b + n, &uid, 4);
        n += 4;
        b[n++] = FW_VERSION;
    }
    for (int i = 0; i < m->n && n + 2 <= NOTIFY_MAX; i++) {
        b[n++] = (uint8_t)m->v[i];
        b[n++] = (uint8_t)((uint16_t)m->v[i] >> 8);
    }

    int tries = m->type == MSG_POSE ? 1 : 10;
    while (tries-- > 0 && connected) {
        tBleStatus st = aci_gatt_update_char_value(svc_h, tx_h, 0, (uint8_t)n, b);
        if (st != BLE_STATUS_INSUFFICIENT_RESOURCES)
            break;
        if (tries > 0) {
            osDelay(4);
            pump_events();
        }
    }
}

void ble_thread(void *arg)
{
    (void)arg;
    msg_t m;

    int err = ble_setup();
    if (err) {
        /* BLE 起不來不影響 USB 序列埠那條路，這個執行緒就停在這裡 */
        g_ble_err = (uint8_t)err;
        g_ble_state = BLE_STATE_FAILED;
        for (;;)
            osDelay(osWaitForever);
    }
    g_ble_state = BLE_STATE_ADVERTISING;

    for (;;) {
        osThreadFlagsWait(BLE_FLAG_IRQ | BLE_FLAG_TX, osFlagsWaitAny, 100);
        pump_events();

        if (need_adv) {
            need_adv = 0;
            start_advertising();
        }
        if (connected && need_param && osKernelGetTickCount() - t_connected >= PARAM_UPDATE_DELAY_MS) {
            need_param = 0;
            request_fast_connection();
        }

        while (osMessageQueueGet(q_ble, &m, NULL, 0) == osOK) {
            if (!g_ble_streaming)
                continue;                                   /* 沒人在聽：清掉 */
            if (m.type == MSG_POSE && osMessageQueueGetCount(q_ble) > POSE_BACKLOG_MAX)
                continue;                                   /* 太舊的姿態不送了 */
            app_latency_dequeued(&m);
            ble_send(&m);
            pump_events();
        }
    }
}
