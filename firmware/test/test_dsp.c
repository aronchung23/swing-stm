/*
 * test_dsp.c - 在 PC 上用合成訊號測試 dsp.c
 * 編譯：gcc -O2 -I../Inc test_dsp.c ../Src/dsp.c -lm -o test_dsp
 */
#include "dsp.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>

#define FS 208.0f
#define DT (1.0f / FS)
#define PI 3.14159265f

static int failures = 0;
#define CHECK(cond, ...) do { \
    if (!(cond)) { failures++; printf("  FAIL: "); printf(__VA_ARGS__); printf("\n"); } \
    else { printf("  ok:   "); printf(__VA_ARGS__); printf("\n"); } } while (0)

static float noise(float amp)
{
    return amp * ((float)rand() / RAND_MAX * 2.0f - 1.0f);
}

/* ---- 1. 靜止時零偏校正 ---- */
static void test_bias(void)
{
    printf("[bias] 靜止 3 秒，真實零偏 (0.5, -1.2, 0.3) dps\n");
    bias_t b;
    bias_init(&b);
    int updates = 0;
    for (int i = 0; i < (int)(3 * FS); i++) {
        vec3_t g = { 0.5f + noise(0.2f), -1.2f + noise(0.2f), 0.3f + noise(0.2f) };
        updates += bias_update(&b, g, 1.0f + noise(0.003f));
    }
    CHECK(b.calibrated && updates >= 2, "已校正 (更新 %d 次)", updates);
    CHECK(fabsf(b.bias.x - 0.5f) < 0.05f && fabsf(b.bias.y + 1.2f) < 0.05f &&
          fabsf(b.bias.z - 0.3f) < 0.05f,
          "零偏估計 (%.3f, %.3f, %.3f)", b.bias.x, b.bias.y, b.bias.z);

    printf("[bias] 手持晃動時不應更新\n");
    bias_init(&b);
    updates = 0;
    for (int i = 0; i < (int)(3 * FS); i++) {
        float t = i * DT;
        vec3_t g = { 8.0f * sinf(2 * PI * 1.5f * t), 5.0f * cosf(2 * PI * 0.7f * t), noise(1.0f) };
        updates += bias_update(&b, g, 1.0f + 0.05f * sinf(2 * PI * 2.0f * t));
    }
    CHECK(updates == 0 && !b.calibrated, "晃動中沒有誤校正");
    for (int i = 0; i < 2*BIAS_WINDOW; ++i)
        bias_update(&b, (vec3_t){0,0,45}, 1.0f);
    CHECK(!b.calibrated, "等速旋轉不會被學成零偏");
}

/* ---- 2. 姿態融合 ---- */
static void test_ahrs(void)
{
    printf("[ahrs] 靜止傾斜 30 度：推算出的重力方向應與量測一致\n");
    ahrs_t a;
    ahrs_init(&a);
    float tilt = 30.0f * PI / 180.0f;
    vec3_t acc = { 0.0f, sinf(tilt), cosf(tilt) };
    vec3_t zero = { 0, 0, 0 };
    for (int i = 0; i < (int)(1 * FS); i++)
        ahrs_update(&a, zero, acc, DT);
    vec3_t up = quat_rotate(a.q, acc);     /* 量到的重力轉到世界座標應為 +Z */
    CHECK(fabsf(up.x) < 0.01f && fabsf(up.y) < 0.01f && fabsf(up.z - 1.0f) < 0.01f,
          "世界座標重力 (%.3f, %.3f, %.3f)", up.x, up.y, up.z);

    printf("[ahrs] 平放，繞 Z 軸以 90 dps 轉 1 秒：yaw 應為 90 度\n");
    ahrs_init(&a);
    vec3_t flat = { 0, 0, 1 };
    ahrs_update(&a, zero, flat, DT);
    vec3_t spin = { 0, 0, 90.0f };
    for (int i = 0; i < (int)FS; i++)
        ahrs_update(&a, spin, flat, DT);
    vec3_t fwd = quat_rotate(a.q, (vec3_t){ 1, 0, 0 });
    float yaw = atan2f(fwd.y, fwd.x) * 180.0f / PI;
    CHECK(fabsf(yaw - 90.0f) < 1.0f, "yaw = %.2f 度", yaw);

    printf("[ahrs] 揮拍中加速度達 5g：不應把姿態拉歪\n");
    ahrs_init(&a);
    ahrs_update(&a, zero, flat, DT);
    vec3_t big = { 5.0f, 0, 0 };
    for (int i = 0; i < (int)(0.3f * FS); i++)
        ahrs_update(&a, zero, big, DT);
    up = quat_rotate(a.q, flat);
    CHECK(fabsf(up.z - 1.0f) < 0.001f, "姿態維持 (up.z = %.4f)", up.z);
}

/* ---- 3. 揮拍偵測 ---- */
/* 產生高斯形狀的角速度脈衝（繞 Y 軸），回傳偵測到的次數 */
typedef struct { float t_center, peak, width; } pulse_t;

static float g_last_peak;      /* 最後一次事件的峰值 */
static int   g_last_age;       /* 最後一次事件的 age_ms */

static int run_swing(const pulse_t *p, int np, float dur, float noise_amp,
                     float *first_peak, float *first_latency_ms)
{
    ahrs_t a;
    swing_t s;
    ahrs_init(&a);
    swing_init(&s);
    vec3_t flat = { 0, 0, 1 };
    ahrs_update(&a, (vec3_t){ 0, 0, 0 }, flat, DT);
    int hits = 0;
    for (int i = 0; i < (int)(dur * FS); i++) {
        float t = i * DT, w = 0;
        for (int k = 0; k < np; k++) {
            float d = (t - p[k].t_center) / p[k].width;
            w += p[k].peak * expf(-0.5f * d * d);
        }
        if (w > 2000.0f) w = 2000.0f;          /* 感測器飽和 */
        if (w < -2000.0f) w = -2000.0f;
        vec3_t g = { noise(noise_amp), w + noise(noise_amp), noise(noise_amp) };
        swing_event_t ev;
        ahrs_update(&a, g, flat, DT);
        if (swing_update(&s, g, 1.0f, &a, (uint32_t)(t * 1000), &ev) & SWING_EVENT) {
            g_last_age = ev.age_ms;
            if (hits == 0) {
                if (first_peak) *first_peak = ev.peak_dps;
                if (first_latency_ms) *first_latency_ms = (t - p[0].t_center) * 1000.0f;
            }
            g_last_peak = ev.peak_dps;
            hits++;
        }
    }
    return hits;
}

static int paired_swings(float t2, float speed, float cosine)
{
    ahrs_t a;
    swing_t s;
    ahrs_init(&a);
    swing_init(&s);
    int hits = 0;
    for (unsigned i = 0; i < 3 * FS; ++i) {
        float t = i * DT;
        float d1 = (t - 1.0f) / 0.04f, d2 = (t - t2) / 0.05f;
        float v1 = 1266 * expf(-0.5f*d1*d1), v2 = speed * expf(-0.5f*d2*d2);
        vec3_t g = {v1 + v2*cosine, v2*sqrtf(1-cosine*cosine), 0};
        swing_event_t ev;
        hits += !!(swing_update(&s, g, 1, &a, (uint32_t)(t*1000), &ev) & SWING_EVENT);
    }
    return hits;
}

static void test_swing(void)
{
    float peak, lat;

    printf("[swing] 一次正常揮拍 (峰值 1200 dps)\n");
    pulse_t one[] = { { 1.0f, 1200.0f, 0.04f } };
    int n = run_swing(one, 1, 2.0f, 5.0f, &peak, &lat);
    CHECK(n == 1, "偵測到 %d 次", n);
    CHECK(fabsf(peak - 1200.0f) < 60.0f, "峰值 %.0f dps", peak);
    CHECK(lat >= 0.0f && lat < 30.0f, "峰值後 %.1f ms 送出事件", lat);

    printf("[swing] 小動作 (峰值 250 dps) 不應觸發\n");
    pulse_t small[] = { { 1.0f, 250.0f, 0.05f } };
    n = run_swing(small, 1, 2.0f, 5.0f, NULL, NULL);
    CHECK(n == 0, "偵測到 %d 次", n);

    printf("[swing] 手持晃動雜訊 (±80 dps) 不應觸發\n");
    n = run_swing(NULL, 0, 5.0f, 80.0f, NULL, NULL);
    CHECK(n == 0, "偵測到 %d 次", n);

    printf("[swing] 揮拍後收拍 (反向 400 dps) 只算一次\n");
    pulse_t follow[] = { { 1.0f, 1200.0f, 0.04f }, { 1.2f, -400.0f, 0.05f } };
    n = run_swing(follow, 2, 2.5f, 5.0f, NULL, NULL);
    CHECK(n == 1, "偵測到 %d 次", n);
    pulse_t rebound[] = { { 1.0f, 1300.0f, 0.04f }, { 1.2f, -720.0f, 0.04f } };
    n = run_swing(rebound, 2, 2.5f, 5.0f, NULL, NULL);
    CHECK(n == 1, "強拍後 200 ms 的反向收拍 720 dps 不重複發送");

    pulse_t reset[] = {{1, 1200, .04f}, {1.60f, -710, .05f}, {2.1f, 1300, .04f}};
    n = run_swing(reset, 3, 3, 2, NULL, NULL);
    CHECK(n == 2 && g_last_peak > 1250, "600 ms 後回位不計，下一拍仍能觸發");
    reset[1].peak = 480;
    reset[1].t_center = 1.83f;
    n = run_swing(reset, 2, 3, 2, NULL, NULL);
    CHECK(n == 2, "同方向獨立輕揮仍有效");
    reset[1].peak = -850;
    n = run_swing(reset, 2, 3, 2, NULL, NULL);
    CHECK(n == 2, "反向強拍仍有效");
    reset[1].peak = -480;
    n = run_swing(reset, 2, 3, 2, NULL, NULL);
    CHECK(n == 1, "830 ms 後回位，依峰值而非通知時間排除");
    reset[1].t_center = 1.98f;
    n = run_swing(reset, 2, 3, 2, NULL, NULL);
    CHECK(n == 2, "超過回位時間的輕反手仍有效");
    pulse_t late[] = {{1, 1600, .04f}, {2.35f, -600, .13f}};
    CHECK(run_swing(late, 2, 3, 0, NULL, NULL) == 1, "慢速反向回位 1350 ms 不重複報告");
    late[1].width = .04f;
    CHECK(run_swing(late, 2, 3, 0, NULL, NULL) == 2, "同樣強度與時機的快速反手仍有效");
    late[1].width = .13f;
    late[1].t_center = 2.65f;
    CHECK(run_swing(late, 2, 3.3f, 0, NULL, NULL) == 2, "延遲 1650 ms 的獨立動作仍有效");
    CHECK(paired_swings(1.92f, 490, -.7f) == 1, "慢速斜向回位不觸發");
    CHECK(paired_swings(1.82f, 490, .1f) == 2, "橫向輕拍仍有效");
    CHECK(paired_swings(1.82f, 710, -.7f) == 2, "斜向回擊速度達前拍一半仍有效");

    printf("[swing] 輕揮 (峰值 450 dps) 也要偵測到\n");
    pulse_t light[] = { { 1.0f, 450.0f, 0.05f } };
    n = run_swing(light, 1, 2.0f, 5.0f, &peak, NULL);
    CHECK(n == 1 && fabsf(peak - 450.0f) < 40.0f, "偵測到 %d 次 (峰值 %.0f)", n, peak);

    printf("[swing] 引拍 (300 dps) 接著揮拍 (1000 dps) 只算一次\n");
    pulse_t prep[] = { { 1.0f, -300.0f, 0.06f }, { 1.25f, 1000.0f, 0.04f } };
    n = run_swing(prep, 2, 2.5f, 5.0f, &peak, NULL);
    CHECK(n == 1 && fabsf(peak - 1000.0f) < 60.0f, "偵測到 %d 次 (峰值 %.0f)", n, peak);

    printf("[swing] 大動作引拍 (500 dps) 接著揮拍 (1200 dps)：真正的揮拍不能被冷卻吃掉\n");
    pulse_t bigprep[] = { { 1.0f, -500.0f, 0.06f }, { 1.25f, 1200.0f, 0.04f } };
    n = run_swing(bigprep, 2, 2.5f, 5.0f, NULL, NULL);
    CHECK(n == 2 && fabsf(g_last_peak - 1200.0f) < 60.0f, "偵測到 %d 次，最後一次峰值 %.0f", n, g_last_peak);

    printf("[swing] 慢慢舉拍 (280 dps 持續約 0.5 秒) 緊接著揮拍：力道不能被低估\n");
    pulse_t slow[] = { { 1.0f, 280.0f, 0.2f }, { 1.35f, 1200.0f, 0.04f } };
    n = run_swing(slow, 2, 2.5f, 5.0f, &peak, NULL);
    CHECK(n == 1 && peak > 1150.0f, "偵測到 %d 次 (峰值 %.0f)", n, peak);

    printf("[swing] 大力揮拍 (1500 dps) 後 0.45 秒的回位動作 (420 dps) 不算\n");
    pulse_t recover[] = { { 1.0f, 1500.0f, 0.04f }, { 1.45f, -420.0f, 0.05f } };
    n = run_swing(recover, 2, 2.5f, 5.0f, NULL, NULL);
    CHECK(n == 1, "偵測到 %d 次", n);

    printf("[swing] 連續兩次揮拍 (間隔 0.7 秒) 算兩次\n");
    pulse_t two[] = { { 1.0f, 900.0f, 0.04f }, { 1.7f, 1100.0f, 0.04f } };
    n = run_swing(two, 2, 3.0f, 5.0f, NULL, NULL);
    CHECK(n == 2, "偵測到 %d 次", n);

    printf("[swing] 超大力揮拍 (飽和在 2000 dps) 仍算一次且不延遲\n");
    pulse_t sat[] = { { 1.0f, 3500.0f, 0.05f } };
    n = run_swing(sat, 1, 2.0f, 5.0f, &peak, &lat);
    CHECK(n == 1 && lat < 0.0f, "偵測到 %d 次，峰值 %.0f，事件在真實峰值前 %.1f ms", n, peak, -lat);

    /* ---- 以下幾種情況來自真人揮拍紀錄 (pc/logs/swings.jsonl) ---- */
    printf("[swing] 引拍 (500 dps) 後 90 ms 就是真正的揮拍 (1300 dps)：只送出真正的那一次\n");
    pulse_t whip[] = { { 1.0f, -500.0f, 0.025f }, { 1.09f, 1300.0f, 0.025f } };
    n = run_swing(whip, 2, 2.5f, 5.0f, &peak, NULL);
    CHECK(n == 1 && fabsf(peak - 1300.0f) < 80.0f, "偵測到 %d 次 (峰值 %.0f)", n, peak);

    printf("[swing] 同方向的兩段加速 (450 -> 1400 dps，相隔 80 ms)：只送出一次，峰值是後面那個\n");
    pulse_t bump[] = { { 1.0f, 450.0f, 0.02f }, { 1.08f, 1400.0f, 0.025f } };
    n = run_swing(bump, 2, 2.5f, 5.0f, &peak, NULL);
    CHECK(n == 1 && peak > 1300.0f, "偵測到 %d 次 (峰值 %.0f)", n, peak);

    printf("[swing] 引拍 (650 dps) 0.3 秒後反方向揮拍 (800 dps，不到 1.5 倍)：揮拍不能被冷卻吃掉\n");
    pulse_t rev[] = { { 1.0f, -650.0f, 0.03f }, { 1.30f, 800.0f, 0.03f } };
    n = run_swing(rev, 2, 2.5f, 5.0f, NULL, NULL);
    CHECK(n == 2 && fabsf(g_last_peak - 800.0f) < 60.0f, "偵測到 %d 次，最後一次峰值 %.0f", n, g_last_peak);

    printf("[swing] 弱的揮拍會晚一點送出，但事件裡附上「峰值是多久以前」\n");
    pulse_t weak[] = { { 1.0f, 500.0f, 0.04f } };
    n = run_swing(weak, 1, 2.0f, 5.0f, &peak, &lat);
    CHECK(n == 1 && lat > 100.0f && lat < 180.0f, "輕揮 500 dps：峰值後 %.0f ms 送出", lat);
    CHECK(abs(g_last_age - (int)lat - SWING_FILTER_DELAY_MS) <= 8, "age_ms = %d（實際 %.0f ms + 濾波延遲 %d ms）",
          g_last_age, lat, SWING_FILTER_DELAY_MS);
    n = run_swing(one, 1, 2.0f, 5.0f, &peak, &lat);
    CHECK(n == 1 && lat < 30.0f && g_last_age < 30 + SWING_FILTER_DELAY_MS, "用力揮 1200 dps：不保留，峰值後 %.0f ms 送出 (age %d)", lat, g_last_age);

    /* 韌體裡揮拍偵測吃的是濾波後（晚 3.5 筆）的角速度，姿態卻是即時的。
     * 模擬這個延遲，檢查事件記下的姿態是不是「峰值當下」的姿態。 */
    printf("[swing] 峰值當下的球拍方向：補償濾波延遲\n");
    {
        ahrs_t a;
        swing_t s;
        ahrs_init(&a);
        swing_init(&s);
        vec3_t flat = { 0, 0, 1 };
        ahrs_update(&a, (vec3_t){ 0, 0, 0 }, flat, DT);
        vec3_t hist[4] = { { 0 } };
        float angle = 0.0f, angle_at_peak = 0.0f, best = 0.0f, got = -999.0f;
        for (int i = 0; i < (int)(2.0f * FS); i++) {
            float t = i * DT, d = (t - 1.0f) / 0.04f;
            float w = 1500.0f * expf(-0.5f * d * d);            /* 繞 Y 軸，峰值 1500 dps */
            vec3_t g = { 0, w, 0 };
            /* 加速度給 3g（揮拍中），姿態就只靠陀螺儀積分 */
            ahrs_update(&a, g, (vec3_t){ 0, 0, 3.0f }, DT);
            angle += w * DT;
            if (w > best) { best = w; angle_at_peak = angle; }
            hist[i & 3] = g;
            vec3_t delayed = hist[(i + 1) & 3];                  /* 3 筆之前的角速度 */
            swing_event_t ev;
            if (swing_update(&s, delayed, 3.0f, &a, (uint32_t)(t * 1000), &ev) & SWING_EVENT) {
                vec3_t r = quat_rotate(ev.q, (vec3_t){ 0, 0, 1 });   /* 球拍軸 = 板子 Z */
                got = atan2f(r.x, r.z) * 57.29578f;                  /* 已經繞 Y 轉了幾度 */
            }
        }
        CHECK(fabsf(got - angle_at_peak) < 6.0f, "事件記下的姿態轉了 %.1f 度，真實峰值時是 %.1f 度（不補償會差 25 度）",
              got, angle_at_peak);
    }
}

static void test_pickup(void)
{
    ahrs_t a;
    ahrs_init(&a);
    for (int mode = 0; mode < 4; mode++) {
        swing_t s;
        swing_resume(&s, UINT32_MAX - 100u);
        int events = 0;
        int peak = mode == 2 ? 1300 : 550;
        int at = mode == 1 ? 400 : mode == 3 ? 2700 : 125;
        for (int t = 0; t <= at + 250; t += 5) {
            float x = t >= at && t < at + 40 ? peak : mode == 3 ? 75 : 0;
            swing_event_t ev;
            events += !!(swing_update(&s, (vec3_t){x,0,0}, 1.3f - (x == 0 ? .3f : 0),
                                     &a, UINT32_MAX - 100u + t, &ev) & SWING_EVENT);
        }
        CHECK(events == (mode != 0), "喚醒保護案例 %d，收到 %d 拍", mode, events);
    }
}

int main(void)
{
    srand(1);
    test_bias();
    test_ahrs();
    test_swing();
    test_pickup();
    printf("\n%s (%d 項失敗)\n", failures ? "有測試失敗" : "全部通過", failures);
    return failures ? 1 : 0;
}
