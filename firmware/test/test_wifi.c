/*
 * test_wifi.c - 在電腦上跑真正的 Wi-Fi 韌體，對手是一顆假的 ISM43362
 *
 * 受測程式都是原檔：app_wifi.c（連線流程）、wifi_spi.c（SPI 傳輸層）、store.c（flash）、wpa_key.c（金鑰）。
 * 假的是 RTOS（虛擬時間）、HAL、Wi-Fi 模組，和模組另一頭的路由器、電腦。模組模擬到腳位這一層：DATARDY 什麼時候高低、
 * NSS 放開才開始處理指令、回應沒讀完就送下一個指令會出錯。所以順序寫錯，這裡就會卡住。
 *
 * 每個情境都從開機開始，照時間表插拔 USB、關路由器、讓模組當掉，看電腦收到什麼。
 */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN          /* 不要 winsock.h：它的 SOCKET_ERROR 跟韌體的狀態同名 */
#include <windows.h>
#endif
#include <assert.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../Src/app_wifi.c"

/* ==================== 虛擬時間 ==================== */
static uint64_t now_us, end_us;
static jmp_buf scenario_over;
static void step(uint32_t us);

uint32_t micros(void) { step(1); return (uint32_t)now_us; }
uint32_t osKernelGetTickCount(void) { return (uint32_t)(now_us / 1000u); }
uint32_t HAL_GetTick(void) { step(1); return (uint32_t)(now_us / 1000u); }

/* 等到 cond 成立或逾時。等待期間 CPU 是睡著的，記下來跟忙等比 */
static uint64_t asleep_us;
static int sleep_until(int (*cond)(void *), void *arg, uint32_t ms)
{
    uint64_t deadline = ms == osWaitForever ? UINT64_MAX : now_us + (uint64_t)ms * 1000u;
    while (!cond(arg)) {
        if (now_us >= deadline) return 0;
        step(10);
        asleep_us += 10;
    }
    return 1;
}

/* ==================== 假 RTOS ==================== */
struct fake_queue { uint32_t size, capacity, count, head; uint8_t *data; };
struct fake_sem { uint32_t count, max; };

osMessageQueueId_t osMessageQueueNew(uint32_t count, uint32_t size, const void *attr)
{
    (void)attr;
    struct fake_queue *q = calloc(1, sizeof *q);
    q->size = size; q->capacity = count; q->data = calloc(count, size);
    return q;
}
osStatus_t osMessageQueuePut(osMessageQueueId_t q, const void *msg, uint8_t prio, uint32_t timeout)
{
    (void)prio; assert(timeout == 0);
    if (q->count == q->capacity) return osErrorResource;
    memcpy(q->data + (q->head + q->count) % q->capacity * q->size, msg, q->size);
    q->count++;
    return osOK;
}
static int queue_filled(void *q) { return ((struct fake_queue *)q)->count > 0; }
osStatus_t osMessageQueueGet(osMessageQueueId_t q, void *msg, uint8_t *prio, uint32_t timeout)
{
    (void)prio;
    if (!sleep_until(queue_filled, q, timeout)) return osErrorTimeout;
    memcpy(msg, q->data + q->head * q->size, q->size);
    q->head = (q->head + 1) % q->capacity; q->count--;
    return osOK;
}
uint32_t osMessageQueueGetCount(osMessageQueueId_t q) { return q->count; }
uint32_t osMessageQueueGetSpace(osMessageQueueId_t q) { return q->capacity - q->count; }

osSemaphoreId_t osSemaphoreNew(uint32_t max, uint32_t initial, const void *attr)
{
    (void)attr;
    struct fake_sem *s = calloc(1, sizeof *s);
    s->max = max; s->count = initial;
    return s;
}
static int sem_given(void *s) { return ((struct fake_sem *)s)->count > 0; }
osStatus_t osSemaphoreAcquire(osSemaphoreId_t s, uint32_t timeout)
{
    if (!sleep_until(sem_given, s, timeout)) return osErrorTimeout;
    s->count--;
    return osOK;
}
osStatus_t osSemaphoreRelease(osSemaphoreId_t s)
{
    if (s->count >= s->max) return osErrorResource;
    s->count++;
    return osOK;
}
static int mutex_held;
osMutexId_t osMutexNew(const void *attr) { (void)attr; return &mutex_held; }
osStatus_t osMutexAcquire(osMutexId_t m, uint32_t t) { (void)t; assert(m == &mutex_held && !mutex_held); mutex_held = 1; return osOK; }
osStatus_t osMutexRelease(osMutexId_t m) { assert(m == &mutex_held && mutex_held); mutex_held = 0; return osOK; }
osThreadId_t osThreadNew(osThreadFunc_t f, void *arg, const osThreadAttr_t *attr) { (void)arg; (void)attr; return (void *)f; }
osThreadId_t th_ui = "ui";
static unsigned light_updates;
uint32_t osThreadFlagsSet(osThreadId_t t, uint32_t flags) { assert(t == th_ui && flags == UI_FLAG_WIFI); light_updates++; return flags; }
static int never(void *x) { (void)x; return 0; }
osStatus_t osDelay(uint32_t ms) { sleep_until(never, NULL, ms); return osOK; }

/* ==================== 假 flash：對映到真正的位址，store.c 不用改 ==================== */
#define FLASH_MAP 0x080F0000u
static int flash_unlocked, power_cut_after = -1;
static unsigned erases[256];
static uint8_t *flash_at(uint32_t address) { return (uint8_t *)(uintptr_t)address; }
HAL_StatusTypeDef HAL_FLASH_Unlock(void) { flash_unlocked = 1; return HAL_OK; }
HAL_StatusTypeDef HAL_FLASH_Lock(void) { flash_unlocked = 0; return HAL_OK; }
HAL_StatusTypeDef HAL_FLASHEx_Erase(FLASH_EraseInitTypeDef *e, uint32_t *error)
{
    (void)error;
    assert(flash_unlocked && mutex_held && e->Banks == FLASH_BANK_2 && e->NbPages == 1 && e->Page >= 254);
    memset(flash_at(0x08080000u + e->Page * 2048u), 0xFF, 2048);
    erases[e->Page]++;
    step(22000);
    return HAL_OK;
}
HAL_StatusTypeDef HAL_FLASH_Program(uint32_t type, uint32_t address, uint64_t data)
{
    assert(type == FLASH_TYPEPROGRAM_DOUBLEWORD && flash_unlocked && address % 8 == 0);
    static const uint64_t erased = UINT64_MAX;
    assert(memcmp(flash_at(address), &erased, 8) == 0);          /* 沒擦過不能寫 */
    if (power_cut_after == 0) longjmp(scenario_over, 1);         /* 寫到一半斷電 */
    if (power_cut_after > 0) power_cut_after--;
    memcpy(flash_at(address), &data, 8);
    step(82);
    return HAL_OK;
}

/* ==================== 假模組、路由器、電腦 ==================== */
enum { HOME, LAB, PHONE, CAFE, GYM, ROUTERS };
#define ROUTER(name, k, sub, ms) { .ssid = name, .key = k, .subnet = sub, .gives = 50, .lease = 86400, .dhcp_ms = ms }
static const struct router {
    char ssid[33]; const char *key; int subnet;
    int on, hidden, gives;                                       /* gives：給這支球拍的位址最後一碼 */
    enum { ACK, NAK, SILENT } manners;                           /* 續租時怎麼回答 */
    unsigned lease, dhcp_ms;                                     /* 租期幾秒；給位址要多久 */
} factory[ROUTERS] = {                                           /* 金鑰由 Python 的 hashlib 算出，不是用受測的程式算的 */
    ROUTER("home",  "c4c5b44ebb507f6c8b10ea42eb30521465c1cc000e432748fa9f87eb68b63cc1", 0, 9000),
    ROUTER("lab",   "a5fded246d267f4cc327224fb8f1e12fe2cda52178858af0f22ac805d10aef3b", 20, 9000),
    ROUTER("phone\",A", "dfcd2fd0aedff5685d2dcc62b4e28fb8dceff8b27b1dadbbd9b762d0129d2e75", 43, 1200),
    ROUTER("cafe",  "24093c376c75d502acc3305d48aaa0b6d6a3246f9ee8919455fcaf1c6caf3abe", 60, 9000),
    ROUTER("gym",   "32094f908b976147693497b56ee35fc55cd8adf977f21614ade4a998c4f80a53", 70, 9000),
};
static struct router routers[ROUTERS];
static struct { int powered, nss, ready, exti;
    enum { OFF, BOOT, WAIT_COMMAND, WORKING, WORKING_FOREVER, ANSWERING, SETTLING } state;
    uint64_t due, ready_falls;                                   /* 收到指令後，DATARDY 要幾微秒才會變低 */
    uint8_t in[1200]; unsigned in_len;
    char out[20000]; unsigned out_len, out_pos;
    char ssid[33], key[65], ip[16], mask[16], gateway[16];
    int dhcp, retries, joined, no_ip, asleep, sel, read_ms; uint64_t joined_us, mute_until;   /* joined：第幾個路由器 + 1 */
    struct { int open, local, port, timeout, read_size; char remote[16]; char box[700]; unsigned box_len; uint64_t box_at; char from[16]; } sock[2];
} mod;
static int hang_next, late_next, cs_broken, silent_ap, no_ip, slow_next;   /* no_ip：接下來幾次加入，路由器不給位址 */
static int refuse_next, kick_next;                               /* 接下來幾次：加入失敗；加入 0.8 秒後就被踢掉 */
static char tour[200];                                           /* 依序加入過哪些網路，記第一個字母 */
static unsigned crowd, mine_first;                               /* 附近還有幾個不相干的網路，排在自己的前面還是後面 */
static uint64_t dead_until;                                      /* 這之前模組怎麼重置都不會醒 */
static unsigned commands, sends, resets, scans, joins, dhcp_joins, renewals;
static uint64_t send_cost_us = 2500;

/* 電腦：在哪個網路、位址最後一碼、遊戲開著嗎、打招呼每幾次漏答一次。
 * deaf：聽不到別人的廣播（12/23 在手機熱點上實測），連帶回答不了 ARP，球拍直接找它也送不到，除非它先來找球拍。
 * reaches：電腦會自己去找安靜的球拍（pc/wifi_reach.py）：0.5 秒內送 ARP，3 秒還沒聲音就用廣播喊「W!」 */
static struct { int net, host, open, deaf_every, deaf, reaches; unsigned hellos; uint64_t heard, shouted; } desk;
static struct { unsigned count, hits, gaps, bytes; uint64_t first, last, longest; uint32_t seq; int started; char ip[16]; } pc;
static void pc_receive(const char *data, unsigned len)
{
    unsigned long uid, seq, drops, stamp, copies;
    char text[1100];
    desk.heard = now_us;
    assert(len < sizeof text && len <= 1024 && data[len - 1] == '\n');
    memcpy(text, data, len); text[len] = 0;
    if (text[0] == 'W' && text[1] == '?') {
        unsigned n;
        assert(sscanf(text, "W?,%lx,%u\n", &uid, &n) == 2 && uid == 0x78396912ul);
        if (desk.deaf_every && ++desk.hellos % desk.deaf_every == 0) return;
        text[1] = '!';
        memcpy(mod.sock[0].box, text, len); mod.sock[0].box_len = len; mod.sock[0].box_at = now_us + 30000;
        sprintf(mod.sock[0].from, "192.168.%d.%d", routers[desk.net].subnet, desk.host);
        return;
    }
    assert(sscanf(text, "W2,%lx,%lu,%lu,%lu,%lu\n", &uid, &seq, &drops, &stamp, &copies) == 5);
    assert(uid == 0x78396912ul && copies <= 8);
    unsigned lines = 0;
    for (char *p = strchr(text, '\n') + 1; *p; p = strchr(p, '\n') + 1) {
        assert(strchr("QHGLIBCTR", *p) && p[1] == ',');
        if (*p == 'H' && lines < 99) pc.hits++;
        lines++;
    }
    assert(lines > copies && lines - copies <= 8);
    if (pc.started && seq != pc.seq + 1) pc.gaps++;
    if (pc.started && now_us - pc.last > pc.longest) pc.longest = now_us - pc.last;
    if (!pc.started) pc.first = now_us;
    pc.started = 1; pc.seq = (uint32_t)seq; pc.last = now_us; pc.count++; pc.bytes += len;
    strcpy(pc.ip, mod.sock[0].remote);
}

/* 路由器收到續租：封包格式要對，剛加入的 0.3 秒不理人 */
static void router_receive(struct router *r, const uint8_t *d, unsigned len)
{
    unsigned a[4]; char want[16];
    assert(len == 300 && d[0] == 1 && d[1] == 1 && d[2] == 6 && !memcmp(d + 28, "\x02\x00\x00\x00\x00\x01", 6));
    assert(!memcmp(d + 236, "\x63\x82\x53\x63\x35\x01\x03", 7));
    assert(sscanf(mod.ip, "%u.%u.%u.%u", a, a+1, a+2, a+3) == 4);
    for (int i = 0; i < 4; i++) assert(d[12+i] == a[i]);
    if (now_us - mod.joined_us < 300000 || r->manners == SILENT) return;
    sprintf(want, "192.168.%d.%d", r->subnet, r->gives);
    int ok = r->manners == ACK && !strcmp(want, mod.ip);
    uint8_t *b = (uint8_t *)mod.sock[1].box;
    memset(b, 0, 300); memcpy(b, d, 240); b[0] = 2;
    uint8_t opt[] = { 53,1,ok ? 5 : 6, 0, 51,4,(uint8_t)(r->lease>>24),(uint8_t)(r->lease>>16),(uint8_t)(r->lease>>8),(uint8_t)r->lease, 255 };
    memcpy(b + 240, opt, sizeof opt);
    mod.sock[1].box_len = 300; mod.sock[1].box_at = now_us + 9000;
    if (ok) renewals++;
}

static void deliver(const uint8_t *data, unsigned len)
{
    if (!mod.joined || silent_ap) return;
    struct router *r = &routers[mod.joined - 1];
    if (!r->on || mod.asleep) return;
    char at[16];
    int all = !strcmp(mod.sock[mod.sel].remote, "255.255.255.255");
    if (mod.sel == 1) { assert(all && mod.sock[1].local == 68 && mod.sock[1].port == 67); router_receive(r, data, len); return; }
    assert(mod.sock[0].local == 8767 && mod.sock[0].port == 8767);
    sprintf(at, "192.168.%d.%d", routers[desk.net].subnet, desk.host);
    int arrives = desk.deaf ? !all && desk.reaches && now_us - mod.joined_us > 500000 : 1;
    if (desk.open && desk.net == mod.joined - 1 && arrives && (all || !strcmp(at, mod.sock[0].remote))) pc_receive((const char *)data, len);
}

/* 電腦主動喊「我在這裡」：模組收得到電腦的廣播 */
static void desk_step(void)
{
    if (!desk.reaches || !desk.open || desk.net != mod.joined - 1 || !routers[desk.net].on || mod.asleep || now_us < mod.joined_us) return;
    uint64_t quiet = desk.heard > mod.joined_us ? desk.heard : mod.joined_us;
    if (now_us - quiet < 3000000 || now_us - desk.shouted < 2500000 || !mod.sock[0].open) return;
    desk.shouted = now_us;
    mod.sock[0].box_len = (unsigned)sprintf(mod.sock[0].box, "W!,78396912,0\n"); mod.sock[0].box_at = now_us;
    sprintf(mod.sock[0].from, "192.168.%d.%d", routers[desk.net].subnet, desk.host);
}

static void respond(const char *body, uint64_t cost)
{
    mod.out_len = (unsigned)snprintf(mod.out, sizeof mod.out, "\r\n%s\r\nOK\r\n> ", body);
    if (mod.out_len & 1) mod.out[mod.out_len++] = 0x15;
    mod.out_pos = 0;
    mod.state = WORKING;
    mod.due = now_us + cost;
}

static void execute(void)
{
    mod.in[mod.in_len] = 0;
    static char big[20000];
    char *c = (char *)mod.in, body[700] = "";
    big[0] = 0;
    commands++;
    char *cr = strchr(c, '\r');
    assert(cr);                                                  /* 每個指令都要以 \r 結尾 */
    if (hang_next) { hang_next = 0; mod.state = WORKING_FOREVER; return; }
    if (strncmp(c, "S3=", 3) != 0) *cr = 0;
    if (!strcmp(c, "F0")) {
        scans++;
        for (unsigned k = 0; k < crowd && !mine_first; ++k)
            sprintf(big + strlen(big), "%s#%03u,\"Neighbour %u\",11:22:33:44:55:66,-70,54.0,Infrastructure,WPA2 AES,2.4GHz,1", k ? "\r\n" : "", k + 1, k);
        for (unsigned k = 0; k < 2 * ROUTERS; ++k) {                 /* 每個網路有兩台基地台 */
            struct router *r = &routers[k % ROUTERS];
            if (r->on && !r->hidden)
                sprintf(big + strlen(big), "%s#%03u,\"%s\",22:33:44:55:66:77,-50,54.0,Infrastructure,WPA2 AES,2.4GHz,6", big[0] ? "\r\n" : "", 100 + k, r->ssid);
        }
        for (unsigned k = 0; k < crowd && mine_first; ++k)
            sprintf(big + strlen(big), "\r\n#%03u,\"Neighbour %u\",11:22:33:44:55:66,-70,54.0,Infrastructure,WPA2 AES,2.4GHz,1", 200 + k, k);
        respond(big, 2800000);
    } else if (!strncmp(c, "C1=", 3)) { snprintf(mod.ssid, sizeof mod.ssid, "%s", c + 3); respond("", 1000);
    } else if (!strncmp(c, "C2=", 3)) { assert(strlen(c) == 67); strcpy(mod.key, c + 3); respond("", 1000);
    } else if (!strcmp(c, "C3=3") || !strcmp(c, "CB=1")) { respond("", 1000);
    } else if (!strcmp(c, "C4=0") || !strcmp(c, "C4=1")) { mod.dhcp = c[3] == '1'; respond("", 1000);
    } else if (!strncmp(c, "C6=", 3)) { strcpy(mod.ip, c + 3); respond("", 1000);
    } else if (!strncmp(c, "C7=", 3)) { strcpy(mod.mask, c + 3); respond("", 1000);
    } else if (!strncmp(c, "C8=", 3)) { strcpy(mod.gateway, c + 3); respond("", 1000);
    } else if (!strcmp(c, "Z5")) { respond("02:00:00:00:00:01", 1000);
    } else if (!strcmp(c, "C0")) {
        joins++; dhcp_joins += mod.dhcp;
        int in_range = 0;
        mod.joined = 0; mod.asleep = 0;
        for (int k = 0; k < ROUTERS; ++k)
            if (routers[k].on && !strcmp(mod.ssid, routers[k].ssid)) { in_range = 1; if (!strcmp(mod.key, routers[k].key)) mod.joined = k + 1; }
        if (strlen(tour) + 1 < sizeof tour) strncat(tour, mod.ssid, 1);
        if (refuse_next && mod.joined) { refuse_next--; mod.joined = 0; }
        uint64_t cost = slow_next ? 8000000 : mod.dhcp && mod.joined ? routers[mod.joined - 1].dhcp_ms * 1000u : 1200000;
        if (slow_next) slow_next--;
        if (mod.joined) {
            if (mod.dhcp) {
                struct router *r = &routers[mod.joined - 1];
                r->manners = ACK;                                    /* 正式要過位址，之後續租就會答應 */
                sprintf(mod.ip, "192.168.%d.%d", r->subnet, r->gives);
                sprintf(mod.gateway, "192.168.%d.1", r->subnet); strcpy(mod.mask, "255.255.255.0");
                mod.mute_until = now_us + cost + 400000;
                if (no_ip) { no_ip--; mod.no_ip = 1; strcpy(mod.ip, "0.0.0.0"); }
            }
            mod.joined_us = now_us + cost;
            snprintf(body, sizeof body, "[JOIN   ] %s,%s,0,0", mod.ssid, mod.ip); respond(body, cost);
        } else {
            mod.out_len = (unsigned)snprintf(mod.out, sizeof mod.out, "\r\n[JOIN   ] %s\r\n[JOIN   ] Failed\r\nERROR: Unknown Error\r\nUsage\r\n> ", mod.ssid);
            if (mod.out_len & 1) mod.out[mod.out_len++] = 0x15;
            mod.out_pos = 0; mod.state = WORKING; mod.due = now_us + (in_range ? 11000000 : 14300000);
        }
    } else if (!strcmp(c, "C?")) {
        snprintf(body, sizeof body, "%s,%s,3,%d,0,%s,%s,%s,8.8.8.8,8.8.4.4,1,0,0,US,1", mod.ssid, mod.key, mod.dhcp, mod.ip, mod.mask, mod.gateway);
        respond(body, 1000);
    } else if (!strcmp(c, "P0=0") || !strcmp(c, "P0=1")) { mod.sel = c[3] - '0'; respond("", 1000);
    } else if (!strcmp(c, "P1=1")) { respond("", 1000);
    } else if (!strncmp(c, "P2=", 3)) { assert(!mod.sock[mod.sel].open); mod.sock[mod.sel].local = atoi(c + 3); respond("", 1000);
    } else if (!strncmp(c, "P4=", 3)) { mod.sock[mod.sel].port = atoi(c + 3); respond("", 1000);
    } else if (!strncmp(c, "P3=", 3)) { assert(strlen(c) < 19); strcpy(mod.sock[mod.sel].remote, c + 3); respond("", 1000);
    } else if (!strcmp(c, "P6=1")) {
        assert(mod.joined && !mod.sock[mod.sel].open);
        assert(strcmp(mod.sock[mod.sel].remote, "255.255.255.255"));  /* 真的模組會拒絕 */
        mod.sock[mod.sel].open = 1; respond("", 5000);
    } else if (!strcmp(c, "P6=0")) { mod.sock[mod.sel].open = 0; mod.sock[mod.sel].box_len = 0; respond("", 1000);
    } else if (!strcmp(c, "P?")) {
        snprintf(body, sizeof body, "1,%s,8767,%s,%d,0,0,1", mod.sock[mod.sel].from, mod.sock[mod.sel].remote, mod.sock[mod.sel].port); respond(body, 1000);
    } else if (!strcmp(c, "S2=200")) { mod.sock[mod.sel].timeout = 200; respond("", 1000);
    } else if (!strcmp(c, "R1=600")) { mod.sock[mod.sel].read_size = 600; respond("", 1000);
    } else if (!strncmp(c, "R2=", 3)) { mod.read_ms = atoi(c + 3); respond("", 1000);
    } else if (!strcmp(c, "R0")) {
        assert(mod.sock[mod.sel].open && mod.sock[mod.sel].read_size && mod.read_ms);
        unsigned len = mod.sock[mod.sel].box_len;
        uint64_t at = mod.sock[mod.sel].box_at;
        if (len && at <= now_us + mod.read_ms * 1000u) {
            memcpy(mod.out, "\r\n", 2); memcpy(mod.out + 2, mod.sock[mod.sel].box, len); memcpy(mod.out + 2 + len, "\r\nOK\r\n> ", 8);
            mod.out_len = len + 10;
            if (mod.out_len & 1) mod.out[mod.out_len++] = 0x15;
            mod.out_pos = 0; mod.state = WORKING; mod.due = at > now_us + 1000 ? at : now_us + 1000;
            mod.sock[mod.sel].box_len = 0;
        } else respond("", mod.read_ms * 1000u);
    } else if (!strcmp(c, "CS")) { respond(mod.joined && routers[mod.joined-1].on && !mod.asleep && !cs_broken ? "1" : "0", 1000);
    } else if (!strncmp(c, "S3=", 3)) {
        unsigned want = (unsigned)atoi(c + 3);
        assert(c[7] == '\r' && want >= 1 && want <= 1024);
        assert(mod.in_len == 8 + want + (want & 1));             /* 長度跟標頭說的一樣，奇數補一個位元組 */
        assert(mod.sock[mod.sel].open && mod.sock[mod.sel].timeout);     /* 沒先設 P0 / S2 就只送 S3 是錯的 */
        if (mod.no_ip || now_us < mod.mute_until) { respond("-1\r\nERROR: Unknown Error\r\nUsage", 1000); return; }
        sends++;
        deliver((uint8_t *)c + 8, want);
        snprintf(body, sizeof body, "%u", want);
        respond(body, late_next ? 1400000 : send_cost_us);
        late_next = 0;
    } else {
        fprintf(stderr, "模組不認得的指令：%.40s\n", c);
        abort();
    }
}

void EXTI1_IRQHandler(void);
static void raise_ready(void)
{
    mod.ready = 1;
    mod.exti = 1;
    EXTI1_IRQHandler();
}

static void module_step(void)
{
    if (mod.ready_falls && now_us >= mod.ready_falls) { mod.ready = 0; mod.ready_falls = 0; }
    if (kick_next && mod.joined && !mod.asleep && now_us > mod.joined_us + 800000) { kick_next--; mod.asleep = 1; }
    desk_step();
    if (now_us < mod.due) return;
    if (mod.state == BOOT) {
        memcpy(mod.out, "\x15\x15\r\n> ", 6); mod.out_len = 6; mod.out_pos = 0;
        mod.state = ANSWERING; raise_ready();
    } else if (mod.state == WORKING) { mod.state = ANSWERING; raise_ready();
    } else if (mod.state == SETTLING) { mod.state = WAIT_COMMAND; mod.in_len = 0; raise_ready(); }
}

/* 腳位：PE8 重置、PE0 NSS、PE1 DATARDY */
GPIO_TypeDef fake_gpio[5];
void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *init) { (void)port; (void)init; }
void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pin, GPIO_PinState level)
{
    if (port != GPIOE) return;
    if (pin == GPIO_PIN_8) {
        if (!level) {
            int nss_level = mod.nss;
            memset(&mod, 0, sizeof mod);
            mod.nss = nss_level;
            resets++;
        } else if (!mod.powered && now_us >= dead_until) { mod.powered = 1; mod.state = BOOT; mod.due = now_us + 300000; }
    }
    if (pin == GPIO_PIN_0) {
        int was = mod.nss;
        mod.nss = level;
        if (was == 0 && level == 1) {                            /* 放開 NSS */
            if (mod.state == WAIT_COMMAND && mod.in_len) { mod.ready_falls = now_us + 5; execute(); }
            else if (mod.state == ANSWERING && mod.out_pos >= mod.out_len) { mod.state = SETTLING; mod.due = now_us + 200; }
        }
    }
}
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin)
{
    assert(port == GPIOE && pin == GPIO_PIN_1);
    step(1);
    return mod.ready ? GPIO_PIN_SET : GPIO_PIN_RESET;
}
int fake_exti_pending(uint32_t pin) { return pin == GPIO_PIN_1 && mod.exti; }
void fake_exti_clear(uint32_t pin) { (void)pin; mod.exti = 0; }

/* SPI：10 MHz，一個 word 1.6 微秒 */
static SPI_HandleTypeDef *bus;
static uint64_t dma_due;
static unsigned dma_transfers, dma_broken, rx_broken;
HAL_StatusTypeDef HAL_SPI_Init(SPI_HandleTypeDef *h) { bus = h; return HAL_OK; }
HAL_StatusTypeDef HAL_SPI_DeInit(SPI_HandleTypeDef *h) { (void)h; return HAL_OK; }
HAL_StatusTypeDef HAL_SPI_Abort(SPI_HandleTypeDef *h) { (void)h; dma_due = 0; return HAL_OK; }
HAL_StatusTypeDef HAL_DMA_Init(DMA_HandleTypeDef *h) { assert(h->Instance == DMA2_Channel2 && h->Init.Request == DMA_REQUEST_3); return HAL_OK; }
void HAL_DMA_IRQHandler(DMA_HandleTypeDef *h) { (void)h; HAL_SPI_TxCpltCallback(bus); }
extern void DMA2_Channel2_IRQHandler(void);

static void clock_in(const uint8_t *data, uint16_t words)
{
    assert(mod.nss == 0 && mod.state == WAIT_COMMAND && mod.ready);   /* 模組準備好、有選取才能送 */
    assert(mod.in_len + 2u * words < sizeof mod.in);
    memcpy(mod.in + mod.in_len, data, 2u * words);
    mod.in_len += 2u * words;
}
HAL_StatusTypeDef HAL_SPI_Transmit(SPI_HandleTypeDef *h, const uint8_t *data, uint16_t words, uint32_t timeout)
{
    (void)timeout; assert(h == bus && !dma_due);
    clock_in(data, words);
    step(2u * words);
    return HAL_OK;
}
HAL_StatusTypeDef HAL_SPI_Transmit_DMA(SPI_HandleTypeDef *h, const uint8_t *data, uint16_t words)
{
    assert(h == bus && !dma_due && ((uintptr_t)data & 1) == 0);
    clock_in(data, words);
    dma_transfers++;
    dma_due = now_us + 2u * words;
    return HAL_OK;
}
HAL_StatusTypeDef HAL_SPI_Receive(SPI_HandleTypeDef *h, uint8_t *data, uint16_t words, uint32_t timeout)
{
    (void)timeout; assert(h == bus && words == 1 && mod.nss == 0);
    if (rx_broken && --rx_broken == 0) return HAL_ERROR;
    /* DATARDY 有時晚一點才變低，會多讀到幾個填充字元（12/22 在真的板子上碰到） */
    if (mod.state == ANSWERING && mod.out_pos == mod.out_len) { memcpy(data, "\x15\x15", 2); if (++mod.out_pos > mod.out_len) mod.ready = 0; mod.out_pos = mod.out_len + 1; step(2); return HAL_OK; }
    if (mod.state == WAIT_COMMAND) { memcpy(data, "\x15\x15", 2); step(2); return HAL_OK; }   /* 還在等指令時去讀，只讀得到填充字元 */
    assert(mod.state == ANSWERING && mod.out_pos < mod.out_len);     /* 回應還沒好就去讀是錯的 */
    memcpy(data, mod.out + mod.out_pos, 2);
    mod.out_pos += 2;
    static unsigned answers;
    if (mod.out_pos >= mod.out_len && ++answers % 5) mod.ready = 0;      /* 每 5 次有一次晚變低 */
    step(2);
    return HAL_OK;
}

/* ==================== 板子其他部分：姿態、心跳、揮拍、USB ==================== */
static char usb[4096]; static unsigned usb_len;
int uart_write(const char *data, unsigned len, int telemetry)
{
    (void)telemetry; assert(usb_len + len < sizeof usb);
    memcpy(usb + usb_len, data, len); usb_len += len; usb[usb_len] = 0;
    return 1;
}
uint32_t app_board_uid(void) { return 0x78396912u; }
void app_latency_dequeued(msg_t *m) { (void)m; }
int app_format_msg(char line[112], const msg_t *m)
{
    static const char letters[] = "QHBCRIPGTL";
    int n = m->type == MSG_INFO ? snprintf(line, 112, "I,78396912,26") :
                                  snprintf(line, 112, "%c,%lu", letters[m->type], (unsigned long)m->t_ms);
    for (int i = 0; i < m->n && n < 104; i++) n += snprintf(line + n, 112 - (size_t)n, ",%d", m->v[i]);
    line[n++] = '\n';
    return n;
}

static void type_usb(const char *text) { usb_len = 0; usb[0] = 0; for (; *text; ++text) assert(wifi_usb_char(*text) || *text == '\n'); }
static const char *phase_name(void) { type_usb("~"); char *p = strchr(usb + 2, ',') + 1; *strchr(p, ',') = 0; return p; }

static uint64_t next_pose, next_info, next_hit;
static unsigned hits_made;
static void (*script)(uint32_t ms);
static uint64_t next_script;
static void step(uint32_t us)
{
    static int nested;
    now_us += us;
    if (nested) return;
    nested = 1;
    if (now_us >= end_us) { nested = 0; longjmp(scenario_over, 1); }
    module_step();
    if (dma_due && now_us >= dma_due) { dma_due = 0; if (dma_broken) dma_broken--; else DMA2_Channel2_IRQHandler(); }
    if (now_us >= next_pose) {
        next_pose += 19231;                                      /* 52 Hz */
        msg_t m = { .type = MSG_POSE, .n = 6, .t_ms = osKernelGetTickCount(), .v = {9999,-9999,9999,-9999,2000,16000} };
        wifi_post(&m);
    }
    if (now_us >= next_info) {
        next_info += 1000000;
        msg_t m = { .type = MSG_INFO, .n = 7, .t_ms = osKernelGetTickCount(), .v = {1,208,0,0,55,0,240} };
        wifi_post(&m);
    }
    if (now_us >= next_hit) {
        next_hit += 1700000;
        msg_t g = { .type = MSG_GESTURE, .n = 9, .t_ms = osKernelGetTickCount(), .v = {1,20,60,20,60,70,80,2700,30} };
        msg_t h = { .type = MSG_HIT, .n = 9, .t_ms = osKernelGetTickCount(), .v = {1500,-900,800,700,9999,1,2,3,9000} };
        if (phase == ONLINE) hits_made++;
        wifi_post(&g); wifi_post(&h);
    }
    if (script && now_us >= next_script) { next_script += 1000; script((uint32_t)(now_us / 1000)); }
    nested = 0;
}

/* 開機跑 seconds 秒。flash 保留，其他都重來 */
static void boot(double seconds, void (*events)(uint32_t))
{
    phase = INIT; dropped = 0; sequence = 0;
    memset(previous, 0, sizeof previous); menu_count = 0; have_fresh = 0;
    memset(&mod, 0, sizeof mod); mod.nss = 1;
    memset(&pc, 0, sizeof pc);
    now_us = 0; end_us = (uint64_t)(seconds * 1e6);
    next_pose = next_info = next_script = 0; next_hit = 500000; hits_made = 0;
    dma_due = 0; dma_broken = rx_broken = 0; asleep_us = 0; mutex_held = 0; flash_unlocked = 0;
    hang_next = late_next = silent_ap = no_ip = slow_next = refuse_next = kick_next = 0;
    tour[0] = 0; desk.hellos = 0; desk.heard = desk.shouted = 0;
    commands = sends = resets = scans = joins = dhcp_joins = renewals = dma_transfers = 0;
    script = events; usb_len = 0; power_cut_after = -1;
    configs->count = samples->count = 0;
    if (!setjmp(scenario_over)) wifi_worker(NULL);
}

/* ==================== 情境 ==================== */
#define PC1 "@c0a80014/686f6d65/70617373776f7264\n"              /* 192.168.0.20 home password */
#define PC1_WRONG "@c0a80014/686f6d65/77726f6e6770617373\n"
static unsigned failed;
#define CHECK(x) do { if (!(x)) { printf("  不符 %s:%d  %s\n", __FILE__, __LINE__, #x); failed++; } } while (0)

static wifi_saved_t saved(void) { wifi_saved_t s; memset(&s, 0, sizeof s); store_wifi_load(&s); return s; }
static int saved_is(const char *names)                           /* 存著的網路，最優先的在前 */
{
    char all[160] = ""; wifi_saved_t s = saved();
    for (unsigned k = 0; k < s.count; ++k) { strcat(all, k ? "|" : ""); strcat(all, s.net[k].ssid); }
    return !strcmp(all, names);
}
static int alive(void) { return pc.started && now_us - pc.last < 100000; }
static void go(int net, int host) { for (int k = 0; k < ROUTERS; ++k) routers[k].on = k == net; desk.net = net; desk.host = host; desk.open = 1; }

static void ev_provision(uint32_t ms)
{
    if (ms == 1500) { CHECK(!strcmp(phase_name(), "ready")); CHECK(wifi_light() == WIFI_LIGHT_OFF); }
    if (ms == 2000) { type_usb(PC1); CHECK(!strcmp(usb, "V,queued\n")); }
    if (ms == 4000) CHECK(wifi_light() == WIFI_LIGHT_BLINK);
}
static void ev_no_ip(uint32_t ms) { if (ms == 100) no_ip = 2; }
static void ev_wrong_password(uint32_t ms) { if (ms == 10000) type_usb(PC1_WRONG); }
static void ev_router_restart(uint32_t ms) { if (ms == 20000) routers[HOME].on = 0; if (ms == 60000) routers[HOME].on = 1; }
static void ev_kicked(uint32_t ms) { if (ms == 20000) mod.asleep = 1; }
static void ev_hang(uint32_t ms) { if (ms == 20000) hang_next = 1; }
static void ev_resend(uint32_t ms) { if (ms == 20000) type_usb(PC1); }
static void ev_new_address(uint32_t ms) { if (ms == 20000) { type_usb("@c0a80063\n"); CHECK(!strcmp(usb, "V,queued\n")); desk.host = 99; } }
static void ev_forget(uint32_t ms) { if (ms == 20000) type_usb("@forget\n"); if (ms == 29000) { CHECK(!strcmp(phase_name(), "ready")); CHECK(wifi_light() == WIFI_LIGHT_OFF); } }
static void ev_dma_lost(uint32_t ms) { if (ms == 20000) dma_broken = 1; }
static void ev_late(uint32_t ms) { if (ms == 20000 || ms == 30000) late_next = 1; }
static void ev_read_error(uint32_t ms) { if (ms == 20000) rx_broken = 4; }
static void ev_dead(uint32_t ms) { if (ms == 9000) CHECK(!strcmp(phase_name(), "module-error") && wifi_light() == WIFI_LIGHT_BLINK); }
static void ev_slow_join(uint32_t ms) { if (ms == 1) slow_next = 1; }
static void ev_refuse(uint32_t ms) { if (ms == 1) refuse_next = 1; }
static void ev_refuse_long(uint32_t ms) { if (ms == 1) refuse_next = 5; }
static void ev_kick(uint32_t ms) { if (ms == 1) kick_next = 2; }
static void ev_phone_late(uint32_t ms) { if (ms == 1) routers[PHONE].on = 0; if (ms == 30000) routers[PHONE].on = 1; }
static void ev_game_late(uint32_t ms)
{
    if (ms == 1) desk.open = 0;
    if (ms == 25000) { CHECK(!strcmp(phase_name(), "searching")); CHECK(wifi_light() == WIFI_LIGHT_SEARCH); }
    if (ms == 150000) desk.open = 1;
}
static void ev_game_restart(uint32_t ms) { if (ms == 20000) desk.open = 0; if (ms == 24000) desk.open = 1; }
static void ev_game_moves(uint32_t ms) { if (ms == 20000) desk.open = 0; if (ms == 40000) { desk.open = 1; desk.host = 77; } }
static void ev_corrected(uint32_t ms)                            /* 打錯、馬上改、又打錯、又改：以最後一次為準 */
{
    if (ms == 2000 || ms == 2200) type_usb(PC1_WRONG);
    if (ms == 2100 || ms == 2300) type_usb(PC1);
    if (ms >= 2000 && ms <= 2300 && ms % 100 == 0) CHECK(!strcmp(usb, "V,queued\n"));
}
static char list_seen[4096];
static void ev_new_place(uint32_t ms)
{
    if (ms % 500 == 0 && ms < 40000 && !list_seen[0]) {
        type_usb("?");
        if (strstr(usb, "V,end")) strcpy(list_seen, usb);
    }
    if (ms == 41000) { type_usb("@c0a81402/6c6162/6c616270617373776f7264\n"); CHECK(!strcmp(usb, "V,queued\n")); }  /* 192.168.20.2 lab */
}
static void ev_list_online(uint32_t ms)
{
    if (ms == 15000) { type_usb("?"); CHECK(usb_len == 0); }     /* 序列埠雜訊不會把比賽中的連線弄斷 */
    if (ms == 20000) type_usb("@list\n");
    if (ms > 20000 && ms % 500 == 0 && !list_seen[0]) { type_usb("?"); if (strstr(usb, "V,end")) strcpy(list_seen, usb); }
}
static void ev_bad_frames(uint32_t ms)
{
    static const char *const bad[] = { "@\n", "@home\n", "@c0a800\n", "@c0a80014/\n", "@c0a80014/686f6d65\n", "@c0a80014/686f6d65/70617373\n",
                                       "@c0a80014/686f6d65/70617373776f7264/save\n", "@c0a80014/686f6d65/70617373776f7264/keepit\n", "@forgetme\n", "@zz\n" };
    if (ms == 2000) for (unsigned i = 0; i < sizeof bad / sizeof *bad; ++i) { type_usb(bad[i]); CHECK(!strcmp(usb, "V,invalid\n")); }
}
static const char *add_frame;
static void ev_add(uint32_t ms) { if (ms == 2000) type_usb(add_frame); }
/* 一口氣教好幾個地方，人不用在那裡。最後教的最優先 */
#define KEEP_HOME  "@00000000/686f6d65/70617373776f7264/keep\n"
#define KEEP_LAB   "@00000000/6c6162/6c616270617373776f7264/keep\n"
#define KEEP_PHONE "@00000000/70686f6e65222c41/70686f6e6570617373776f7264/keep\n"
#define KEEP_CAFE  "@00000000/63616665/6361666570617373776f7264/keep\n"
static void ev_teach(uint32_t ms)
{
    static const char *const places[] = { KEEP_CAFE, KEEP_HOME, KEEP_LAB, KEEP_PHONE };
    if (ms == 2000) for (unsigned i = 0; i < 4; ++i) { type_usb(places[i]); CHECK(!strcmp(usb, "V,queued\n")); }
}
static void ev_teach_again(uint32_t ms) { if (ms == 20000) type_usb(KEEP_LAB); }

static void report(const char *name)
{
    printf("%-34s 收到 %5u 包  第一包 %5.1f 秒  最長中斷 %5.1f 秒  揮拍 %u/%u  重置 %u  加入 %u (DHCP %u)  掃描 %u\n", name, pc.count,
           pc.first / 1e6, pc.longest / 1e6, pc.hits / 2, hits_made, resets, joins, dhcp_joins, scans);
}

int main(void)
{
    setvbuf(stdout, NULL, _IONBF, 0);
#ifdef _WIN32
    SetConsoleOutputCP(65001);
    if (!VirtualAlloc((void *)(uintptr_t)FLASH_MAP, 0x10000, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE)) { puts("flash 位址對映失敗"); return 1; }
#else
    #error "test_wifi.c maps the flash pages with VirtualAlloc"
#endif
    memset(flash_at(FLASH_MAP), 0xFF, 0x10000);
    memcpy(routers, factory, sizeof routers);
    store_init();
    wifi_create();
    crowd = 1;
    go(HOME, 20);

    /* 樣板那一頁放一份，確認 Wi-Fi 怎麼存都不會碰到它 */
    static dtw_store_t templates, back;
    templates.count[0] = 3; templates.tpl[0][1].v[5][2] = 77;
    end_us = UINT64_MAX;
    assert(store_save(&templates) == 0);

    boot(10, NULL);                 report("新板子，沒有設定");
    CHECK(pc.count == 0 && joins == 0 && resets == 1);

    boot(2.5, ev_bad_frames);       report("USB 送來不完整的設定");
    CHECK(joins == 0 && phase == READY);

    boot(60, ev_provision);         report("第一次用 USB 設定");
    CHECK(pc.count > 2300 && pc.gaps == 0 && pc.hits >= 2 * hits_made - 2 && !strcmp(pc.ip, "192.168.0.20"));
    CHECK(pc.first < 13000000 && erases[254] == 1 && saved_is("home") && joins == 1);
    CHECK(wifi_light() == WIFI_LIGHT_ON && dropped < 20);
    CHECK(commands < sends + 180 && dma_transfers >= sends - 50);  /* 平常每包一個指令，外加每 2 秒問一次電腦 */
    printf("%-34s 每包 %.2f 個指令，Wi-Fi 執行緒 %.1f%% 的時間在睡\n", "", (double)commands / sends, 100.0 * asleep_us / now_us);
    CHECK(asleep_us > now_us * 95 / 100);

    boot(60, NULL);                 report("拔掉再插電（接行動電源）");
    CHECK(pc.count > 2900 && pc.first < 3000000 && erases[254] == 1 && dhcp_joins == 0 && scans == 0 && pc.gaps == 0);

    desk.host = 12;
    boot(30, NULL);                 report("電腦換了 IP");
    CHECK(pc.first < 3500000 && !strcmp(pc.ip, "192.168.0.12") && saved().net[0].pc[3] == 12 && erases[254] == 2);
    desk.host = 20;

    boot(170, ev_game_late);        report("先插電，150 秒後才開遊戲");
    CHECK(pc.first > 150000000 && pc.first < 153000000 && alive() && joins <= 4 && scans == 0);   /* 只認得這一個，不用掃描 */

    boot(40, ev_game_restart);      report("遊戲重開（4 秒）");
    CHECK(pc.longest < 4100000 && alive() && joins == 1);

    boot(60, ev_game_moves);        report("遊戲關 20 秒，換 IP 再開");
    CHECK(pc.longest < 22000000 && alive() && joins == 1 && !strcmp(pc.ip, "192.168.0.77"));
    desk.host = 20;

    desk.deaf_every = 2;
    boot(120, NULL);                report("打招呼有一半沒回音");
    CHECK(alive() && joins == 1 && pc.longest < 400000);
    desk.deaf_every = 0;

    boot(30, ev_slow_join);         report("加入網路碰到慢的那種");
    CHECK(pc.first < 7000000 && dhcp_joins == 0);

    routers[HOME].manners = NAK; routers[HOME].gives = 60;
    boot(40, NULL);                 report("上次的位址給了別人（拒絕）");
    CHECK(alive() && joins == 2 && dhcp_joins == 1 && saved().net[0].ip[3] == 60);
    routers[HOME].manners = SILENT; routers[HOME].gives = 61;
    boot(40, NULL);                 report("上次的位址給了別人（不回答）");
    CHECK(alive() && joins == 2 && dhcp_joins == 1 && saved().net[0].ip[3] == 61);

    routers[HOME].lease = 60;
    boot(130, NULL);                report("租期只有 60 秒，自己續");
    CHECK(alive() && joins == 1 && pc.longest < 400000 && renewals >= 4 && renewals <= 6);
    routers[HOME].lease = 86400;


    { wifi_saved_t s = saved(); memset(s.net[0].ip, 0, 4); memset(s.net[0].gateway, 0, 4); end_us = UINT64_MAX; script = NULL; store_wifi_save(&s); }
    boot(60, ev_no_ip);             report("加入成功但沒拿到 IP（兩次）");
    CHECK(alive() && joins == 3 && scans == 0);
    unsigned before = erases[254];
    boot(90, ev_wrong_password);    report("USB 送來錯的密碼");
    CHECK(alive() && saved_is("home") && erases[254] == before);  /* 自己回到好的那個 */

    boot(120, ev_router_restart);   report("路由器關 40 秒再開");
    CHECK(pc.longest < 62000000 && alive());

    boot(60, ev_kicked);            report("被踢出網路但送出照樣回 OK");
    CHECK(pc.longest < 8000000 && alive() && joins == 2);

    boot(60, ev_hang);              report("模組當掉");
    CHECK(pc.longest < 7000000 && alive() && resets == 2);

    boot(60, ev_dma_lost);          report("DMA 完成中斷掉了一次");
    CHECK(pc.longest < 300000 && alive() && joins == 1);

    boot(60, ev_late);              report("回應晚了 1.4 秒才到（兩次）");
    CHECK(pc.longest < 1600000 && alive() && joins == 1);

    boot(60, ev_read_error);        report("回應讀到一半 SPI 出錯");
    CHECK(pc.longest < 300000 && alive() && joins == 1);

    cs_broken = 1; desk.deaf_every = 2;
    boot(60, NULL);                 report("連線查詢永遠回答「不在」");
    CHECK(pc.longest < 400000 && alive() && joins == 1);
    cs_broken = 0; desk.deaf_every = 0;

    dead_until = 12000000;
    boot(60, ev_dead);              report("模組前 12 秒叫不醒");
    CHECK(pc.first < 21000000 && alive());
    dead_until = 0;

    boot(60, ev_corrected);         report("打錯密碼馬上更正");
    CHECK(alive() && saved_is("home"));

    boot(60, ev_resend);            report("比賽中重送同一組設定");
    CHECK(pc.longest < 4000000 && joins == 2 && dhcp_joins == 0);

    boot(60, ev_new_address);       report("用 USB 告訴它電腦的新位址");
    CHECK(!strcmp(pc.ip, "192.168.0.99") && pc.longest < 4000000);

    list_seen[0] = 0; crowd = 40; go(LAB, 2);
    boot(80, ev_new_place);         report("帶到新地方，附近 41 個網路");
    CHECK(strstr(list_seen, "V,ssid,6c6162\n") && strstr(list_seen, "V,ssid,4e65696768626f7572203339\n"));
    CHECK(!strcmp(pc.ip, "192.168.20.2") && saved_is("lab|home"));
    crowd = 90;
    boot(30, NULL);                 report("  附近 91 個，再插電");
    CHECK(alive() && pc.first < 3000000);

    go(HOME, 20);
    boot(60, NULL);                 report("回家：最優先的不在，換另一個");
    CHECK(alive() && pc.first < 16000000 && dhcp_joins == 0 && saved_is("lab|home") && saved().last == 1);
    boot(20, NULL);                 report("  再插電：先看最優先的在不在");
    CHECK(alive() && pc.first < 6500000 && scans == 1 && !strcmp(tour, "h"));
    crowd = 200; go(LAB, 2);
    boot(60, NULL);                 report("附近 201 個網路，放不下");
    CHECK(alive() && saved_is("lab|home") && saved().last == 0);
    go(HOME, 20); mine_first = 1;
    boot(60, NULL);                 report("  再回家，自己的在清單前面");
    CHECK(alive() && saved_is("lab|home") && pc.first < 16000000);
    crowd = 1; mine_first = 0;

    routers[HOME].key = "3c49e2ae5e32d2231bb3a7d3f52a85c631028e7bbe122e377740b1ecdb090b0b";
    add_frame = "@c0a80014/686f6d65/6e657770617373776f7264\n";      /* newpassword */
    boot(40, ev_add);               report("家裡換了密碼，重新設定");
    CHECK(alive() && saved_is("home|lab"));
    boot(20, NULL);                 report("  再插電");
    CHECK(alive() && pc.first < 3000000);

    list_seen[0] = 0;
    boot(110, ev_list_online);      report("連線中要網路清單，沒有選");
    CHECK(strstr(list_seen, "V,ssid,686f6d65\n") && pc.longest > 60000000 && alive());   /* 等 60 秒沒人選就回原本的網路 */

    routers[LAB].on = 1; desk.net = LAB; desk.host = 2;
    boot(60, NULL);                 report("兩個網路都在，電腦在另一個");
    CHECK(alive() && pc.first < 16000000 && saved_is("home|lab") && saved().last == 1);
    desk.open = 0; before = erases[254];
    boot(100, NULL);                report("  兩個都在，遊戲沒開");
    CHECK(pc.count == 0 && joins >= 5 && erases[254] == before);     /* 輪流找電腦不會一直寫 flash */

    go(PHONE, 9); routers[PHONE].hidden = 1;
    add_frame = "@c0a82b09/70686f6e65222c41/70686f6e6570617373776f7264\n";
    boot(40, ev_add);               report("隱藏的熱點，名稱有逗號和引號");
    CHECK(alive() && saved_is("phone\",A|home|lab"));
    boot(20, NULL);                 report("  再插電");
    CHECK(alive() && pc.first < 3000000);
    routers[PHONE].hidden = 0;
    go(CAFE, 9);
    add_frame = "@c0a83c09/63616665/6361666570617373776f7264\n";
    boot(40, ev_add);               report("第四個網路");
    CHECK(alive() && saved_is("cafe|phone\",A|home|lab"));
    go(GYM, 9);
    add_frame = "@c0a84609/67796d/67796d70617373776f7264\n";
    boot(40, ev_add);               report("第五個：擠掉排最後的");
    CHECK(alive() && saved_is("gym|cafe|phone\",A|home"));
    go(PHONE, 9); crowd = 200; mine_first = 1;                    /* 清單放不下，前面收到的還是要能用 */
    boot(60, NULL);                 report("  回到名稱有逗號的那個");
    CHECK(alive() && pc.first < 16000000);
    crowd = 1; mine_first = 0;
    routers[PHONE].hidden = 1;
    boot(120, NULL);                report("  排第三的變成隱藏的");
    CHECK(alive());
    routers[PHONE].hidden = 0;

    /* ---- 固定的優先順序：手機 → 實驗室 → 家裡（→ 咖啡店） ---- */
    routers[HOME].key = factory[HOME].key;
    end_us = UINT64_MAX; script = NULL; store_wifi_clear();
    before = erases[254];
    go(PHONE, 9); desk.deaf = desk.reaches = 1;                   /* 手機熱點上，電腦聽不到廣播 */
    boot(40, ev_teach);             report("一口氣教四個地方，手機最優先");
    CHECK(alive() && pc.first < 11000000 && saved_is("phone\",A|lab|home|cafe") && !strcmp(tour, "p") && erases[254] <= before + 6);
    CHECK(!saved().net[0].ip[0] && saved().net[0].gateway[0] == 192 && saved().net[0].pc[3] == 9);     /* 給位址很快：每次重新要 */
    boot(30, NULL);                 report("  再插電（熱點）");
    CHECK(alive() && pc.first < 3500000 && scans == 0 && renewals == 0 && !strcmp(tour, "p"));
    routers[PHONE].dhcp_ms = 5200;
    boot(30, NULL);                 report("  熱點這次給得慢一點");
    CHECK(alive() && pc.first < 7000000 && joins == 1 && !saved().net[0].ip[0]);    /* 照樣當它是快的 */
    routers[PHONE].dhcp_ms = 1200;
    desk.host = 10;
    boot(30, NULL);                 report("  電腦換了 IP，電腦自己來找");
    CHECK(alive() && pc.first < 8000000 && saved().net[0].pc[3] == 10);
    boot(30, ev_refuse);            report("  熱點第一次加入失敗");
    CHECK(alive() && pc.first < 10000000 && scans == 0 && !strcmp(tour, "pp"));
    boot(120, ev_refuse_long);      report("  熱點連續五次加入失敗");
    CHECK(alive() && pc.first < 90000000);
    boot(60, ev_kick);              report("  剛加入就被踢掉，兩次");
    CHECK(alive() && pc.first < 16000000);
    routers[PHONE].dhcp_ms = 9000;
    boot(110, NULL);                report("  換了一支給得慢的手機");
    CHECK(alive() && pc.first < 60000000 && saved().net[0].ip[3] == 50);            /* 改成記住位址 */
    boot(30, NULL);                 report("  再插電");
    CHECK(alive() && pc.first < 3000000 && dhcp_joins == 0 && renewals == 1);
    routers[PHONE].dhcp_ms = 1200;
    { wifi_saved_t s = saved(); memset(s.net[0].ip, 0, 4); end_us = UINT64_MAX; script = NULL; store_wifi_save(&s); }
    desk.reaches = 0;
    boot(60, NULL);                 report("  舊的電腦程式：只會等球拍來找");
    CHECK(pc.count == 0);                                         /* 12/23 實測 0/10，就是這個原因 */
    desk.reaches = 1;

    routers[LAB].on = routers[HOME].on = 1;
    desk.net = HOME; desk.host = 20; desk.deaf = 0;
    boot(90, NULL);                 report("三個都在，電腦在排第三的");
    CHECK(alive() && pc.first < 45000000 && !strncmp(tour, "plh", 3) && saved_is("phone\",A|lab|home|cafe") && saved().last == 2);
    before = erases[254];
    boot(90, NULL);                 report("  再插電：還是先試手機");
    CHECK(alive() && pc.first < 35000000 && !strcmp(tour, "plh") && erases[254] == before);
    desk.net = PHONE; desk.host = 10; desk.deaf = 1;
    boot(30, NULL);                 report("  電腦回到手機熱點");
    CHECK(alive() && pc.first < 7000000 && !strcmp(tour, "p") && saved().last == 0);
    desk.open = 0; before = erases[254];
    boot(110, NULL);                report("  三個都在，遊戲沒開");
    CHECK(pc.count == 0 && joins >= 8 && erases[254] == before);
    desk.open = 1;
    routers[HOME].on = 0;
    boot(80, ev_phone_late);        report("只有實驗室在，30 秒後才開手機熱點");
    CHECK(alive() && pc.first < 60000000 && saved().last == 0);
    routers[LAB].on = 0;
    boot(50, ev_teach_again);       report("比賽中再教一個地方：排到最前面");
    CHECK(alive() && saved_is("lab|phone\",A|home|cafe"));
    desk.deaf = desk.reaches = 0;

    /* v25 存的設定：格式相同，只是沒有「上次在第幾個找到電腦」 */
    {
        struct { uint32_t magic, sum; uint8_t data[1 + 4 * 81]; } old = { 0x32464957u, 0, { 3 } };
        wifi_saved_t now = saved();
        CHECK(sizeof(wifi_saved_t) == sizeof old.data && sizeof(wifi_net_t) == 81);
        memcpy(old.data + 1, now.net, 3 * 81);
        for (unsigned i = 0; i < sizeof old.data; ++i) old.sum += old.data[i];
        memset(flash_at(0x080FF000u), 0xFF, 2048); memcpy(flash_at(0x080FF000u), &old, sizeof old);
        CHECK(saved_is("lab|phone\",A|home") && saved().last == 0);
        go(HOME, 20);
        boot(60, NULL);             report("v25 存的設定");
        CHECK(alive() && saved_is("lab|phone\",A|home") && saved().last == 2);
    }

    boot(30, ev_forget);            report("清除設定");
    CHECK(!store_wifi_load(&(wifi_saved_t){0}) && now_us - pc.last > 5000000);
    boot(20, NULL);                 report("  之後重新插電");
    CHECK(pc.count == 0 && joins == 0 && phase == READY);

    /* v24 留下的設定：更新韌體後直接沿用 */
    {
        struct { uint32_t magic, sum; uint8_t pc[4]; char ssid[33], password[64]; } old = { 0x31464957u, 0, {192,168,0,20}, "home", "password" };
        for (const uint8_t *p = old.pc; p < old.pc + 101; ++p) old.sum += *p;
        memcpy(flash_at(0x080FF000u), &old, sizeof old);
        go(HOME, 20); routers[HOME].key = factory[HOME].key;
        boot(30, NULL);             report("v24 存的設定");
        CHECK(alive() && saved_is("home"));
        old.sum++; memset(flash_at(0x080FF000u), 0xFF, 2048); memcpy(flash_at(0x080FF000u), &old, sizeof old);
        CHECK(!store_wifi_load(&(wifi_saved_t){0}));
    }

    /* 寫 flash 寫到一半斷電：下次開機要當成沒有設定，不能拿壞資料去連 */
    end_us = UINT64_MAX; script = NULL;
    static wifi_saved_t s;
    s.count = 2; strcpy(s.net[0].ssid, "home"); strcpy(s.net[1].ssid, "lab"); memset(s.net[1].gateway, 7, 4);
    int cuts = (int)(sizeof(s) + 8 + 7) / 8;
    for (int cut = 0; cut < cuts; ++cut) {
        wifi_saved_t got;
        store_wifi_clear();
        power_cut_after = cut; mutex_held = 0;
        if (!setjmp(scenario_over)) { store_wifi_save(&s); CHECK(!"應該在寫的途中斷電"); }
        mutex_held = 0; flash_unlocked = 0; power_cut_after = -1;
        CHECK(!store_wifi_load(&got));
    }
    printf("寫設定寫到一半斷電：%d 個斷點都當成沒有設定\n", cuts);
    CHECK(store_load(&back) && !memcmp(&back, &templates, sizeof back) && erases[255] == 1);
    puts(failed ? "Wi-Fi: 有項目不符" : "Wi-Fi: OK（插電就連、照順序找網路、自己找電腦、斷線自救、清除設定、樣板不受影響）");
    return failed != 0;
}
