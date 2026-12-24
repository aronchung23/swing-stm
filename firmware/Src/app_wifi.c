/* One Wi-Fi worker owns SPI3. USB stays available for setup.
 *
 * 插電到開打：
 *   1. flash 有記著的網路？ 沒有：READY，等 USB 送設定來。
 *   2. 選網路：順序是使用者排的（例如 手機 → 實驗室 → 家裡），掃描後加入附近最優先的那個。
 *      上次就是用第一個的話，不掃描直接加入，省 3 秒。
 *   3. 加入並取得位址：手機熱點很快，直接跟它要；給得慢的路由器用上次的位址，再問它「還是我的嗎」。
 *   4. 找電腦：先問上次那台，再廣播。遊戲開著就會回答，換了 IP 也找得到 → ONLINE。
 *   這個網路裡找不到電腦 → 照順序換下一個看得到的，一圈一圈找。加入失敗 → 先在原地再試一次，再不行才換。
 *
 * 跟電腦的約定（UDP 8767）：板子送 "W?,<uid>,<n>\n"，電腦原封不動換成 "W!" 送回來。
 * 連上以後每 2 秒問一次，6 秒沒有回音就回到第 4 步，不用離開網路。
 */
#include "app_wifi.h"
#include "main.h"
#include "store.h"
#include "uart.h"
#include "wpa_key.h"
#include "es_wifi.h"
#include "es_wifi_io.h"
#include "FreeRTOS.h"
#include "task.h"
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <stdatomic.h>

#define WIFI_PORT        8767
#define AT_TIMEOUT_MS    1000    /* 一般指令一兩毫秒就回，最多等這麼久 */
#define JOIN_FIXED_MS    4000    /* 帶著上次的位址加入：順利的話 0.7～2.5 秒，不順利要 8 秒，不如重來（12/22 實測 30 次） */
#define JOIN_DHCP_MS     30000   /* 模組自己向路由器要位址，家裡和實驗室要 5～23 秒 */
#define JOIN_QUICK_MS    6000    /* 手機熱點 0.7～3.6 秒就給（12/23 實測 20 次） */
#define QUICK_DHCP_MS    4500    /* 這麼快就要到位址的，下次照樣用要的，不必記住再確認：iPhone 常常不回答確認，白等 2 秒又要重來 */
#define SCAN_MS          8000
#define CONFIRM_MS       2000    /* 剛加入的 0.1～0.6 秒路由器還不理我們，所以一直問 */
#define PC_CHECK_MS      2000
#define PC_GONE_MS       6000
#define GIVE_UP_MS       3000    /* 連續這麼久都送不出去才重連 */
#define SEARCH_SHORT_MS  6000    /* 還認得別的網路時，在這個網路找電腦找多久 */
#define SEARCH_STAY_MS   20000   /* 附近只有這一個，或剛剛還在的電腦不見了（多半是重開遊戲）：多等一下，再看看別的網路出現了沒 */
#define SEARCH_LONG_MS   60000   /* 只認得這一個：找這麼久還沒有，也從頭加入一次，免得模組卡在奇怪的狀態 */
#define RETRY_MS         3000
#define JOIN_TRIES       2       /* 加入偶爾會失敗，馬上再試比掃描快 3 秒。連續這麼多次才掃描、換下一個看得到的 */
#define NO_IP_TRIES      3       /* 加入了卻沒拿到位址：網路確定在，多試一次 */
#define MENU_WAIT_MS     60000   /* 列完網路清單後，等使用者選多久 */
#define SEND_HEAD        8u      /* "S3=0123\r" */
#define DHCP_BYTES       300u

/* USB 送來的一件事 */
typedef struct {
    enum { USE_NETWORK, KEEP_NETWORK, USE_ADDRESS, LIST_NETWORKS, FORGET } what;
    uint8_t pc[4], raw;
    char ssid[33], password[64];
} config_t;
static atomic_uint send_raw;
static osMessageQueueId_t configs, samples;
enum wifi_phase { INIT, READY, JOINING, ONLINE, RETRY, MODULE_ERROR,
                  CHECK_AP, AP_SEEN, AP_UNSEEN, SOCKET_ERROR, JOIN_ERROR, MENU_READY, NO_IP, SEARCHING };
static volatile enum wifi_phase phase;
static volatile uint32_t dropped;
static uint32_t sequence;
/* One-packet redundancy at the same transmit rate. Keep only the previous
 * original payload, never a recursive copy or data from a previous join. */
static char previous[8 * 112];

/* 以下只有 Wi-Fi 執行緒會碰 */
static wifi_saved_t known;              /* 記著的網路，照優先順序。跟 flash 裡的一樣，只差可能少了失效的位址 */
static wifi_net_t   fresh;              /* USB 剛送來、還沒連成功過的網路。連上才會進 known 和 flash */
static int          have_fresh;
static uint32_t     renew_every, renew_at;     /* 用上次的位址時要自己續租。0 = 模組自己會管 */
static uint8_t      send_to[4];         /* 現在 socket 的對象 */
static _Alignas(4) char reply[10000];   /* 模組的回應。最長的是掃描結果：一個網路約 85 個字，放得下 110 個以上 */
static volatile unsigned menu_count;    /* 掃描後 reply 裡有幾個名稱，一個接一個、各以 0 結尾 */

#ifdef RACKET_BUSY_WAIT
/* 對照組：ST 範例的忙等驅動。只用來量改動前後的 CPU 使用率，平常不編這個 */
extern SPI_HandleTypeDef hspi;  /* provided by ST's es_wifi_io.c */
void SPI3_IRQHandler(void) { HAL_SPI_IRQHandler(&hspi); }
void EXTI1_IRQHandler(void)
{
    if (__HAL_GPIO_EXTI_GET_IT(GPIO_PIN_1)) {
        __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_1);
        SPI_WIFI_ISR();
    }
}
#endif

static void count_dropped(unsigned count)
{
    taskENTER_CRITICAL();
    dropped += count;
    taskEXIT_CRITICAL();
}

static void set_phase(enum wifi_phase now)
{
    phase = now;
    osThreadFlagsSet(th_ui, UI_FLAG_WIFI);      /* 黃燈跟著變 */
}

int wifi_streaming(void) { return phase == ONLINE; }
int wifi_raw_streaming(void) { return wifi_streaming() && atomic_load(&send_raw); }

wifi_light_t wifi_light(void)
{
    switch (phase) {
    case ONLINE:                 return WIFI_LIGHT_ON;
    case SEARCHING:              return WIFI_LIGHT_SEARCH;
    case READY: case MENU_READY: return WIFI_LIGHT_OFF;      /* 還沒有網路設定 */
    default:                     return WIFI_LIGHT_BLINK;    /* 正在連 */
    }
}

void wifi_post(const msg_t *m)
{
    if (!wifi_streaming() || (m->type == MSG_RAW && !wifi_raw_streaming())) return;
    int telemetry = m->type == MSG_RAW || m->type == MSG_POSE;
    if ((telemetry && osMessageQueueGetSpace(samples) <= 4) ||
        osMessageQueuePut(samples, m, 0, 0) != osOK) count_dropped(1);
}

/* ==================== USB 設定（Comm 執行緒） ==================== */
static int digit(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static int unhex(const char *s, uint8_t *out, size_t capacity, int is_text)
{
    size_t n = strlen(s);
    if (!n || n % 2 || n / 2 > capacity) return -1;
    for (size_t i = 0; i < n / 2; ++i) {
        int a = digit(s[2*i]), b = digit(s[2*i+1]);
        if (a < 0 || b < 0) return -1;
        out[i] = (uint8_t)(16*a+b);
        if (is_text && (out[i] < 32 || out[i] == 127)) return -1;
    }
    return (int)(n/2);
}

/* 還在加入舊網路時收到新設定，等它結束再一起處理。滿了就丟最舊的 */
static int queue_config(const config_t *cfg)
{
    config_t old;
    if (osMessageQueuePut(configs, cfg, 0, 0) == osOK) return 1;
    osMessageQueueGet(configs, &old, NULL, 0);
    return osMessageQueuePut(configs, cfg, 0, 0) == osOK;
}

/* @<電腦位址>/<名稱>/<密碼>[/raw]  加入這個網路（都是十六進位）。連上才記住，並排到最優先
 * @<電腦位址>/<名稱>/<密碼>/keep   先記住、排到最優先，人不用在那裡（v26 起）
 * @<電腦位址>                      先去這個位址找電腦（v25 自己會找，留給舊的電腦程式用）
 * @list                            離開網路、列出附近的網路（再用 ? 讀）
 * @forget                          清掉 flash 裡所有的網路 */
static int configure(char *frame)
{
    config_t cfg = {0};
    char *ssid = strchr(frame, '/');
    if (!ssid) {
        if (strcmp(frame, "forget") == 0) cfg.what = FORGET;
        else if (strcmp(frame, "list") == 0) cfg.what = LIST_NETWORKS;
        else if (unhex(frame, cfg.pc, 4, 0) == 4) cfg.what = USE_ADDRESS;
        else return 0;
        return queue_config(&cfg);
    }
    *ssid++ = 0;
    char *pw = strchr(ssid, '/');
    if (!pw) return 0;
    *pw++ = 0;
    /* Optional suffix is outside the hex-encoded password. */
    char *option = strchr(pw, '/');
    if (option) {
        if (strcmp(option, "/raw") == 0) cfg.raw = 1;
        else if (strcmp(option, "/keep") == 0) cfg.what = KEEP_NETWORK;
        else return 0;
        *option = 0;
    }
    return unhex(frame, cfg.pc, 4, 0) == 4 &&
           unhex(ssid, (uint8_t *)cfg.ssid, 32, 1) > 0 &&
           unhex(pw, (uint8_t *)cfg.password, 63, 1) >= 8 &&
           queue_config(&cfg);
}

/* Local USB picker only. The Comm task remains the sole UART writer.
 * Never emit SSIDs in UDP, heartbeats or application logs. */
static void print_menu(void)
{
    static const char hex[] = "0123456789abcdef";
    const char *name = reply;
    for (unsigned i = 0; i < menu_count; ++i, name += strlen(name) + 1) {
        char line[80] = "V,ssid,";
        unsigned n = 7;
        for (const char *p = name; *p && n < sizeof(line)-2; ++p) {
            uint8_t v = (uint8_t)*p;
            line[n++] = hex[v >> 4];
            line[n++] = hex[v & 15];
        }
        line[n++] = '\n';
        for (int wait = 0; !uart_write(line, n, 0) && wait < 50; ++wait) osDelay(2);   /* 網路多的時候等前面的送完 */
    }
    menu_count = 0;
    set_phase(READY);
    uart_write("V,end\n", 6, 0);
}

int wifi_usb_char(int c)
{
    static char frame[208];
    static int used = -1;
    if (used < 0 && c == '?') {
        if (phase == MENU_READY) {
            print_menu();
        } else if (phase != ONLINE && phase != INIT && phase != CHECK_AP) {
            /* 有存設定的板子開機後會一直試著連，不會停在 READY；到了新地方照樣要能列網路 */
            config_t request = { .what = LIST_NETWORKS };
            if (osMessageQueuePut(configs,&request,0,0) == osOK)
                uart_write("V,checking\n", 11, 0);
        }
    } else if (c == '~') {
        used = -1;
        static const char *const names[] = {"init","ready","joining","online","retry","module-error",
                                             "checking","ap-seen","no-known-ap","socket-error","join-error","menu-ready",
                                             "no-ip","searching"};
        char line[60];
        int n = snprintf(line, sizeof line, "V,%08lX,%s,%lu\n",
                         (unsigned long)app_board_uid(), names[phase], (unsigned long)dropped);
        uart_write(line, (unsigned)n, 0);
    } else if (c == '@') used = 0;
    else if (used < 0) return 0;
    else if (c == '\n') {
        int ok = 0;
        if (used < (int)sizeof frame) {
            frame[used] = 0;
            ok = configure(frame);
        }
        memset(frame, 0, sizeof frame);
        used = -1;
        const char *answer = ok ? "V,queued\n" : "V,invalid\n";
        uart_write(answer, strlen(answer), 0);
    } else if (used < (int)sizeof frame) frame[used++] = (char)c;
    return 1;
}

/* ==================== 跟模組說話 ====================
 * SPI3 只有這個執行緒在用。回應留在 reply[]，回傳 1 = 模組回了 OK。
 * 結尾才是模組說的話：前面可能是別人送來的封包，裡面什麼都可能有 */
static int exchange(const char *data, unsigned length, uint32_t wait)
{
    reply[0] = 0;
    if (SPI_WIFI_SendData((const uint8_t *)data, (uint16_t)length, AT_TIMEOUT_MS) != (int16_t)length) return 0;
    int n = SPI_WIFI_ReceiveData((uint8_t *)reply, sizeof reply - 2, wait);
    if (n < 0) n = 0;
    reply[n] = 0;
    while (n && reply[n-1] == 0x15) n--;                        /* 填充字元：奇數長度補一個，DATARDY 晚變低時還會多幾個 */
    return n >= 8 && memcmp(reply + n - 8, "\r\nOK\r\n> ", 8) == 0;
}

static int ask(const char *format, ...)
{
    _Alignas(4) char text[96];
    va_list args;
    va_start(args, format);
    int n = vsnprintf(text, sizeof text - 1, format, args);
    va_end(args);
    text[n++] = '\r';
    return exchange(text, (unsigned)n, AT_TIMEOUT_MS);
}

static int ask_address(const char *what, const uint8_t a[4]) { return ask("%s=%u.%u.%u.%u", what, a[0], a[1], a[2], a[3]); }
static int is_set(const uint8_t a[4]) { return a[0] | a[1] | a[2] | a[3]; }

/* frame 的前 8 個位元組留給 "S3=0123\r"，後面是封包，一次送完 */
static int send_frame(char *frame, unsigned length)
{
    char head[16];
    snprintf(head, sizeof head, "S3=%04u\r", length);
    memcpy(frame, head, SEND_HEAD);
    return exchange(frame, SEND_HEAD + length, AT_TIMEOUT_MS) && strncmp(reply, "\r\n-1", 4) != 0;
}

/* 換一個對象。模組不准對廣播位址「開」socket，開好了再換卻可以（12/22 實測） */
static int aim(const uint8_t to[4])
{
    if (memcmp(send_to, to, 4) == 0) return 1;
    if (!ask_address("P3", to)) return 0;
    memcpy(send_to, to, 4);
    return 1;
}

/* 模組還在網路上嗎？ 1 = 在，0 = 不在，-1 = 沒有回答 */
static int link_up(void)
{
    if (!ask("CS")) return -1;                                  /* 回應是 "\r\n1\r\nOK\r\n> " */
    return reply[2] == '1';
}

/* 列出附近的網路，名稱留在 reply[]（不重複）。一行是：#001,"名稱",11:22:33:44:55:66,-70,…
 * ST 的函式只留前 10 個、超過 2000 個字就失敗，人多的地方會漏掉自己的網路 */
static int scan(void)
{
    menu_count = 0;
    /* 網路多到放不下時，前面收到的照樣能用 */
    if (!exchange("F0\r", 3, SCAN_MS) && !strstr(reply, "\n#")) return 0;
    char *out = reply, *line = strstr(reply, "\n#");
    unsigned count = 0;
    while (line) {
        char *next = strstr(line + 1, "\n#"), *name = strstr(line + 1, ",\""), *end;
        if (next) {
            *next = 0;
            if (name > next) name = NULL;
        }
        if (name) {
            name += 2;
            for (end = name; (end = strstr(end, "\",")) != NULL; ++end)      /* 名稱裡也可能有 ", */
                if (end[4] == ':' && end[7] == ':' && end[10] == ':') break;
            if (end && end > name && end - name <= 32) {
                *end = 0;
                const char *p = reply;
                unsigned k = 0;
                for (; k < count && strcmp(p, name) != 0; ++k) p += strlen(p) + 1;
                if (k == count) {
                    size_t n = (size_t)(end - name) + 1;
                    memmove(out, name, n);                      /* 一定比原本那一行短，不會蓋到還沒看的 */
                    out += n;
                    count++;
                }
            }
        }
        line = next;
    }
    menu_count = count;
    return 1;
}

static int visible(const char *ssid)
{
    const char *p = reply;
    for (unsigned k = 0; k < menu_count; ++k, p += strlen(p) + 1)
        if (strcmp(p, ssid) == 0) return 1;
    return 0;
}

/* ==================== 加入網路、確認位址 ==================== */
static int join(const wifi_net_t *net, int patient)
{
    char key[65];
    int fixed = is_set(net->ip);
    uint32_t limit = fixed ? JOIN_FIXED_MS : is_set(net->gateway) ? JOIN_QUICK_MS : JOIN_DHCP_MS;
    if (patient && limit != JOIN_DHCP_MS) limit *= 3;
    for (int i = 0; i < 32; ++i) snprintf(key + 2*i, 3, "%02x", net->key[i]);
    if (!(ask("C1=%s", net->ssid) && ask("C2=%s", key) && ask("C3=3") && ask("CB=1") && ask("C4=%d", !fixed))) return 0;
    if (fixed && !(ask_address("C6", net->ip) && ask_address("C7", net->mask) && ask_address("C8", net->gateway))) return 0;
    return exchange("C0\r", 3, limit) && !strstr(reply, "Failed");
}

/* 路由器給的位址。模組沒拿到位址，加入網路照樣回 OK（12/22 實測 10 次有 4 次）。
 * "名稱,金鑰,加密,DHCP,版本,IP,遮罩,閘道,…"：名稱裡可能有逗號，所以找第一個後面格式對的逗號 */
static int read_address(wifi_net_t *net)
{
    unsigned a[12];
    if (!ask("C?")) return 0;
    for (const char *p = reply; (p = strchr(p, ',')) != NULL; ++p) {
        if (sscanf(p, ",%*u,%*u,%*u,%u.%u.%u.%u,%u.%u.%u.%u,%u.%u.%u.%u", a, a+1, a+2, a+3, a+4, a+5, a+6, a+7,
                   a+8, a+9, a+10, a+11) != 12) continue;
        for (int i = 0; i < 4; ++i) {
            net->ip[i] = (uint8_t)a[i];
            net->mask[i] = (uint8_t)a[4+i];
            net->gateway[i] = (uint8_t)a[8+i];
        }
        return is_set(net->ip);
    }
    return 0;
}

/* 自己跟路由器續租（DHCP REQUEST，RFC 2131 的 REBINDING）：ciaddr 填現在的位址，用廣播送。
 * 借用模組的第二個 socket，呼叫完要再用 P0=0 選回第一個 */
enum lease { LEASE_SILENT, LEASE_OK, LEASE_REFUSED };
static enum lease renew(const wifi_net_t *net, uint32_t limit)
{
    static _Alignas(4) char frame[SEND_HEAD + DHCP_BYTES];
    static const uint8_t options[] = { 0x63,0x82,0x53,0x63, 53,1,3, 55,3,1,3,51, 255 };
    uint8_t *d = (uint8_t *)frame + SEND_HEAD;
    unsigned mac[6];
    enum lease result = LEASE_SILENT;
    if (!ask("Z5") || sscanf(reply + 2, "%x:%x:%x:%x:%x:%x", mac, mac+1, mac+2, mac+3, mac+4, mac+5) != 6) return result;
    memset(frame, 0, sizeof frame);
    d[0] = 1; d[1] = 1; d[2] = 6;                               /* 請求、乙太網路、MAC 6 個位元組 */
    uint32_t ticket = micros() ^ app_board_uid();
    memcpy(d + 4, &ticket, 4);
    memcpy(d + 12, net->ip, 4);
    for (int i = 0; i < 6; ++i) d[28+i] = (uint8_t)mac[i];
    memcpy(d + 236, options, sizeof options);

    uint32_t start = osKernelGetTickCount();
    if (ask("P0=1") && ask("P1=1") && ask("P2=68") && ask_address("P3", net->gateway) && ask("P4=67") && ask("P6=1") &&
        ask("S2=200") && ask("R1=600") && ask("R2=100") && ask("P3=255.255.255.255")) {
        do {
            if (!send_frame(frame, DHCP_BYTES)) { osDelay(50); continue; }
            memset(reply, 0, 700);                              /* 舊的內容不能被當成這次的回答 */
            if (!ask("R0")) continue;
            const uint8_t *r = (const uint8_t *)reply + 2;      /* 前面有 "\r\n" */
            if (r[0] != 2 || memcmp(r + 4, &ticket, 4) != 0) continue;
            uint32_t seconds = 0;
            int type = 0;
            for (unsigned i = 240; i < 580 && r[i] != 255; i += r[i] ? 2u + r[i+1] : 1u) {
                if (r[i] == 53) type = r[i+2];
                if (r[i] == 51) seconds = (uint32_t)r[i+2] << 24 | (uint32_t)r[i+3] << 16 | (uint32_t)r[i+4] << 8 | r[i+5];
            }
            if (type == 5) {
                result = LEASE_OK;
                if (seconds > 86400) seconds = 86400;
                renew_every = seconds * 500;                    /* 租期過一半就續 */
                renew_at = osKernelGetTickCount() + renew_every;
            } else if (type == 6) result = LEASE_REFUSED;
        } while (result == LEASE_SILENT && osKernelGetTickCount() - start < limit);
    }
    ask("P6=0");
    return result;
}

/* 記在第幾個。沒有記著 = known.count */
static unsigned place_of(const char *ssid)
{
    unsigned k = 0;
    while (k < known.count && strcmp(known.net[k].ssid, ssid) != 0) k++;
    return k;
}

/* 從 USB 設定的：排到最前面。滿了就擠掉最後一個 */
static void put_first(const wifi_net_t *net)
{
    unsigned at = place_of(net->ssid);
    if (at == WIFI_NETWORKS) at--;
    else if (at == known.count) known.count++;
    memmove(&known.net[1], &known.net[0], at * sizeof known.net[0]);
    known.net[0] = *net;
    known.last = 0;
}

/* 跟 flash 裡的不同才寫，重連幾次、在幾個網路之間找電腦都不會磨耗 flash */
static void save_known(void)
{
    static wifi_saved_t old;
    if (!store_wifi_load(&old) || memcmp(&old, &known, sizeof known) != 0) store_wifi_save(&known);
}

/* 真的連上了，記下這次的位址。順序不變：順序是使用者排的，連到別的網路不能打亂它 */
static void remember(const wifi_net_t *net, int found_pc)
{
    if (have_fresh && strcmp(fresh.ssid, net->ssid) == 0) put_first(net);
    else known.net[place_of(net->ssid)] = *net;
    have_fresh = 0;
    if (found_pc) known.last = place_of(net->ssid);
    save_known();
}

/* 記著的位址不能用了，下次加入時重新向路由器要，等久一點也沒關係 */
static void forget_address(const char *ssid)
{
    unsigned k = place_of(ssid);
    if (k < known.count) { memset(known.net[k].ip, 0, 4); memset(known.net[k].gateway, 0, 4); }
    if (have_fresh && strcmp(fresh.ssid, ssid) == 0) { memset(fresh.ip, 0, 4); memset(fresh.gateway, 0, 4); }
}

/* ==================== 找電腦 ==================== */
static int say_hello(const uint8_t to[4])
{
    static unsigned count;
    static _Alignas(4) char frame[SEND_HEAD + 32];
    int n = snprintf(frame + SEND_HEAD, 32, "W?,%08lX,%u\n", (unsigned long)app_board_uid(), ++count);
    return aim(to) && send_frame(frame, (unsigned)n);
}

/* 有人回答嗎？最多等 R2 毫秒。晚到的回答也算 */
static int heard_hello(void)
{
    char want[16];
    snprintf(want, sizeof want, "W!,%08lX,", (unsigned long)app_board_uid());
    return ask("R0") && strncmp(reply + 2, want, 12) == 0;
}

static int open_socket(const wifi_net_t *net)
{
    memcpy(send_to, net->gateway, 4);
    return ask("P0=0") && ask("P1=1") && ask("P2=%d", WIFI_PORT) && ask_address("P3", net->gateway) &&
           ask("P4=%d", WIFI_PORT) && ask("P6=1") && ask("S2=200") && ask("R1=600");
}

enum link_result { LINK_FAILED, LINK_NO_IP, LINK_NEW_ADDRESS, LINK_LOST, PC_NOT_HERE, PC_GONE, PC_FOUND, NEW_CONFIG };
static enum link_result find_pc(wifi_net_t *net, uint32_t limit)
{
    static const uint8_t everyone[4] = { 255, 255, 255, 255 };
    uint32_t start = osKernelGetTickCount();
    int seen_up = 0;
    ask("P0=0");
    ask("R2=100");
    for (;;) {
        for (int k = is_set(net->pc) ? 0 : 1; k < 2; ++k) {
            if (osMessageQueueGetCount(configs)) return NEW_CONFIG;
            unsigned a[4];
            if (!say_hello(k ? everyone : net->pc) || !heard_hello()) continue;
            /* 第二欄是最近一個封包的寄件人 */
            if (!ask("P?") || sscanf(reply + 2, "%*u,%u.%u.%u.%u", a, a+1, a+2, a+3) != 4) continue;
            for (int i = 0; i < 4; ++i) net->pc[i] = (uint8_t)a[i];
            if (is_set(net->pc)) return PC_FOUND;
        }
        int up = link_up();
        if (up > 0) seen_up = 1;                /* 剛加入時的「不在」不可靠，回答過「在」之後才算數 */
        if (up < 0 || (up == 0 && seen_up)) return LINK_LOST;
        uint32_t waited = osKernelGetTickCount() - start;
        if (waited >= limit) return PC_NOT_HERE;
        osDelay(waited < 5000 ? 100 : 800);
    }
}

/* 一直送到斷線、電腦不見了、或收到新設定 */
static enum link_result stream(const wifi_net_t *net)
{
    static _Alignas(4) char frame[SEND_HEAD + 1024];
    static char payload[8 * 112];
    char *const packet = frame + SEND_HEAD;
    const size_t capacity = sizeof frame - SEND_HEAD;
    unsigned prev_len = 0, prev_count = 0;
    int prepared = 0, waiting = 0;
    int cs_works = link_up() > 0;               /* 萬一這版模組韌體永遠回「不在」，就別相信它 */
    uint32_t asked = osKernelGetTickCount(), heard = asked, good = asked;

    while (osMessageQueueGetCount(configs) == 0) {
        msg_t m;
        uint32_t now = osKernelGetTickCount();
        /* 模組離開網路後，對「送出」照樣回成功，所以要電腦回答才算數。挑佇列空的時候問，不擋住揮拍 */
        if (prepared && osMessageQueueGetCount(samples) == 0) {
            if (waiting && heard_hello()) {
                waiting = 0;
                heard = now;
            }
            if (now - asked >= PC_CHECK_MS) {
                if (waiting) {
                    if (link_up() == 0 && cs_works) return LINK_LOST;
                    if (now - heard >= PC_GONE_MS) return PC_GONE;
                }
                asked = now;
                waiting = 1;
                say_hello(net->pc);
            }
            if (renew_every && (int32_t)(now - renew_at) >= 0) {
                enum lease lease = renew(net, 100);
                if (lease == LEASE_REFUSED) return LINK_NEW_ADDRESS;
                if (lease == LEASE_SILENT) renew_at = now + 30000;
                prepared = 0;
            }
        }
        if (osMessageQueueGet(samples, &m, NULL, 1000) != osOK) continue;
        unsigned count = 0, length = 0;
        /* At most 8 messages per datagram, up to 8 ms to gather a batch. */
        uint32_t end = osKernelGetTickCount() + (atomic_load(&send_raw) ? 8 : 0);
        do {
            app_latency_dequeued(&m);
            length += app_format_msg(payload+length, &m);
            count++;
            /* Flush hits and buttons immediately. Even without raw data
             * keep G + H together so a UDP loss can't shift peak time. */
            if (m.type == MSG_HIT || m.type == MSG_BUTTON) break;
            if (m.type == MSG_GESTURE && count < 8) end = osKernelGetTickCount()+2;
            int32_t remaining = (int32_t)(end-osKernelGetTickCount());
            if (count == 8 || remaining <= 0) break;
            if (osMessageQueueGet(samples, &m, NULL, (uint32_t)remaining) != osOK) break;
        } while (1);
        if (length + prev_len + 64 > capacity) prev_len = prev_count = 0;
        int n = snprintf(packet, 64, "W2,%08lX,%lu,%lu,%lu,%u\n",
                         (unsigned long)app_board_uid(), (unsigned long)sequence++,
                         (unsigned long)dropped, (unsigned long)osKernelGetTickCount(), prev_count);
        memcpy(packet+n, payload, length);
        memcpy(packet+n+length, previous, prev_len);
        n += length + prev_len;
        memcpy(previous, payload, length);
        prev_len = length;
        prev_count = count;
        /* 這些設定會留在模組裡，所以只在剛連上（或失敗後）設一次，平常每包只要一個 S3 */
#ifdef RACKET_BUSY_WAIT
        prepared = 0;
#endif
        if (!prepared) prepared = ask("P0=0") && ask("S2=200") && ask("R2=1");
        if (!(prepared && aim(net->pc) && send_frame(frame, (unsigned)n))) {
            prepared = 0;
            count_dropped(count);
            /* 剛連上的一小段時間，模組對「送出」會立刻回 -1（12/22 實測），不能數兩次就當作斷線 */
            if (osKernelGetTickCount() - good >= GIVE_UP_MS) return LINK_LOST;
            osDelay(50);
        } else {
            good = osKernelGetTickCount();
        }
    }
    return NEW_CONFIG;
}

/* ==================== 流程 ==================== */
static enum link_result run_link(const wifi_net_t *want, uint32_t search_ms, int patient)
{
    static wifi_net_t net;
    net = *want;                                /* remember() 會重排 known */
    renew_every = 0;
    int fixed = is_set(net.ip);
    uint32_t quick_ms = is_set(net.gateway) ? JOIN_QUICK_MS : QUICK_DHCP_MS;    /* 本來就快的，偶爾慢一點還是算快 */
    uint32_t start = osKernelGetTickCount();
    if (!join(&net, patient)) {
        set_phase(JOIN_ERROR);
        return LINK_FAILED;
    }
    int quick = osKernelGetTickCount() - start < quick_ms;
    if (fixed) {
        if (renew(&net, CONFIRM_MS) != LEASE_OK) return LINK_NEW_ADDRESS;
    } else {
        if (!read_address(&net)) {
            set_phase(NO_IP);
            return LINK_NO_IP;
        }
        if (quick) memset(net.ip, 0, 4);
    }
    remember(&net, 0);
    if (!open_socket(&net)) {
        set_phase(SOCKET_ERROR);
        return LINK_FAILED;
    }
    for (int found = 0;; found = 1) {
        set_phase(SEARCHING);
        enum link_result result = find_pc(&net, search_ms);
        if (result == LINK_LOST && !found) return LINK_FAILED;      /* 剛加入就斷了，等於沒加入 */
        if (result != PC_FOUND) return result;
        remember(&net, 1);
        set_phase(ONLINE);
        result = stream(&net);
        set_phase(RETRY);
        msg_t old;
        while (osMessageQueueGet(samples, &old, NULL, 0) == osOK) count_dropped(1);
        if (result != PC_GONE) return result;
        if (search_ms < SEARCH_STAY_MS) search_ms = SEARCH_STAY_MS;
    }
}

/* 等 USB 送設定來，最多等 wait 毫秒。一次送來好幾筆就一起處理。回傳有沒有新的事 */
static int take_config(uint32_t wait)
{
    static config_t got;
    int news = 0;
    while (osMessageQueueGet(configs, &got, NULL, wait) == osOK) {
        news = 1;
        wait = 0;
        if (got.what == LIST_NETWORKS) {        /* 列完多等一下，讓使用者選 */
            set_phase(CHECK_AP);
            if (!scan() && SPI_WIFI_Init(ES_WIFI_INIT) == 0) scan();    /* 剛放棄加入的話，模組還在忙那件事 */
            set_phase(MENU_READY);
            wait = known.count || have_fresh ? MENU_WAIT_MS : osWaitForever;
        } else if (got.what == FORGET) {
            store_wifi_clear();
            memset(&known, 0, sizeof known);
            have_fresh = 0;
        } else if (got.what == USE_ADDRESS) {
            if (have_fresh) memcpy(fresh.pc, got.pc, 4);
            else if (known.count) memcpy(known.net[known.last].pc, got.pc, 4);
        } else {
            static wifi_net_t net;
            memset(&net, 0, sizeof net);
            strcpy(net.ssid, got.ssid);
            wpa_key(got.ssid, got.password, net.key);
            unsigned k = place_of(net.ssid);                    /* 記著，密碼也一樣：位址可以沿用 */
            if (k < known.count && memcmp(known.net[k].key, net.key, 32) == 0) net = known.net[k];
            if (is_set(got.pc)) memcpy(net.pc, got.pc, 4);
            if (got.what == KEEP_NETWORK) {
                put_first(&net);
                save_known();
            } else {
                fresh = net;
                have_fresh = 1;
                atomic_store(&send_raw, got.raw);
            }
            memset(&got, 0, sizeof got);
        }
    }
    return news;
}

static unsigned net_count(void) { return known.count + (unsigned)have_fresh; }
static const wifi_net_t *net_at(unsigned k) { return have_fresh ? k ? &known.net[k-1] : &fresh : &known.net[k]; }
static unsigned index_of(const char *ssid)
{
    unsigned k = 0;
    while (k + 1 < net_count() && strcmp(net_at(k)->ssid, ssid) != 0) k++;
    return k;
}

/* 掃描，從第 from 個開始照優先順序找一個在附近的。-1 = 認得的都不在附近 */
static int choose(unsigned from, unsigned misses, int *seen)
{
    unsigned count = net_count();
    set_phase(CHECK_AP);
    int scanned = scan();
    *seen = 1;
    for (unsigned k = 0; scanned && k < count; ++k)
        if (visible(net_at((from + k) % count)->ssid)) {
            set_phase(AP_SEEN);
            return (int)((from + k) % count);
        }
    *seen = 0;
    if (scanned) set_phase(AP_UNSEEN);
    return !scanned ? (int)from : misses % 3 == 2 ? (int)(misses / 3 % count) : -1;   /* 隱藏的網路掃不到，偶爾輪流直接試 */
}

static void wifi_worker(void *arg)
{
    (void)arg;
    /* Deselection is required even though the BLE worker is absent. */
    __HAL_RCC_GPIOD_CLK_ENABLE();
    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_GPIOA_CLK_ENABLE();
    HAL_GPIO_WritePin(GPIOA, GPIO_PIN_8, GPIO_PIN_RESET);
    GPIO_InitTypeDef ble_reset = {.Pin=GPIO_PIN_8,.Mode=GPIO_MODE_OUTPUT_PP,.Pull=GPIO_NOPULL};
    HAL_GPIO_Init(GPIOA, &ble_reset);
    GPIO_InitTypeDef pin = {.Pin=GPIO_PIN_13,.Mode=GPIO_MODE_OUTPUT_PP,.Pull=GPIO_NOPULL};
    HAL_GPIO_WritePin(GPIOD, pin.Pin, GPIO_PIN_SET);
    HAL_GPIO_Init(GPIOD, &pin);
    pin.Pin = GPIO_PIN_5;
    HAL_GPIO_WritePin(GPIOB, pin.Pin, GPIO_PIN_SET);
    HAL_GPIO_Init(GPIOB, &pin);

    have_fresh = 0;
    if (!store_wifi_load(&known)) memset(&known, 0, sizeof known);

    unsigned from = 0;                      /* 從第幾個網路找起 */
    int direct = known.last == 0;           /* 不掃描，直接加入 from。開機時：上次就是用最優先的那個 */
    int seen = 1;                           /* 掃描看得到它。還沒掃描過就先當作在 */
    unsigned fails = 0, misses = 0;         /* 在同一個網路連續失敗幾次；連續幾輪沒有加入成功 */
    char empty[33] = "";                    /* 剛剛在這個網路從頭找到尾，電腦不在 */
    for (;;) {
        /* 每次加入前都把模組硬體重置：它當掉時所有指令都逾時，只有重置救得回來 */
        if (SPI_WIFI_Init(ES_WIFI_INIT) != 0) {
            set_phase(MODULE_ERROR);
            osDelay(RETRY_MS);
            continue;
        }
        while (!net_count()) {
            set_phase(READY);
            take_config(osWaitForever);
            from = fails = misses = 0;
            direct = seen = 1;
        }
        uint32_t wait = 0;
        int pick = direct ? (int)from : choose(from, misses, &seen);
        if (pick < 0) {
            from = 0;
            misses++;
            wait = RETRY_MS;
        } else {
            char ssid[33];
            strcpy(ssid, net_at((unsigned)pick)->ssid);
            uint32_t search_ms = net_count() == 1 ? SEARCH_LONG_MS : strcmp(ssid, empty) == 0 ? SEARCH_STAY_MS : SEARCH_SHORT_MS;
            if (direct) set_phase(JOINING);
            enum link_result result = run_link(net_at((unsigned)pick), search_ms, misses && seen);
            from = index_of(ssid);              /* 新網路連上以後併進 known，號碼可能變了 */
            direct = 1;
            if (result != LINK_FAILED) seen = 1;
            switch (result) {
            case LINK_FAILED:
            case LINK_NO_IP:
                if (++fails < (!seen ? 1 : result == LINK_NO_IP ? NO_IP_TRIES : JOIN_TRIES)) break;
                /* 看得到，放寬時間還是不行：別再執著上次的位址，照一般的方式加入。看不到就只是不在，位址留著 */
                if (misses++ && seen) forget_address(ssid);
                fails = direct = 0;
                from++;
                break;
            case LINK_NEW_ADDRESS:              /* 名稱、密碼都對，馬上再來一次 */
                forget_address(ssid);
                break;
            case PC_NOT_HERE:                   /* 換下一個看得到的。只認得這一個就不用掃描 */
                strcpy(empty, ssid);
                direct = net_count() == 1;
                fails = misses = 0;
                from++;
                break;
            default:                            /* 剛剛還通：先回同一個 */
                fails = misses = 0;
            }
            from %= net_count();
        }
        if (take_config(wait)) {
            from = fails = misses = 0;
            direct = seen = 1;
            empty[0] = 0;
        }
    }
}

osThreadId_t wifi_create(void)
{
    configs = osMessageQueueNew(WIFI_NETWORKS, sizeof(config_t), NULL);
    samples = osMessageQueueNew(64, sizeof(msg_t), NULL);
    configASSERT(configs && samples);
    static const osThreadAttr_t attr = {.name="wifi",.priority=osPriorityBelowNormal,.stack_size=4096};
    return osThreadNew(wifi_worker, NULL, &attr);
}
