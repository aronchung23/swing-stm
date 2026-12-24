/*
 * app_dsp.c - 訊號處理執行緒
 *
 * 每筆取樣：
 *   1. Q15 定點 FIR 低通（雜訊抑制）
 *   2. 陀螺儀零偏追蹤（漂移消除）
 *   3. Mahony 姿態融合 -> 四元數
 *   4. CUSUM + 峰值偵測 -> 揮拍事件
 *   5. 揮拍當下用前 0.3 秒的角速度波形做 DTW，辨識是哪一種揮拍（或錄成新樣板）
 * 結果包成訊息丟進 q_tx，由通訊執行緒送出。
 */
#include "app.h"
#ifdef RACKET_WIFI
#include "app_wifi.h"
#endif
#include "dsp.h"
#include "filter.h"
#include "imu.h"
#include "dtw.h"
#include "store.h"
#include <string.h>

#define POSE_DIVIDER 4      /* 208Hz / 4 = 52Hz 姿態更新 */
#define REST_WINDOWS 20     /* 20 consecutive stationary one-second windows */

static int16_t q2i(float v)
{
    return (int16_t)(v * 10000.0f + (v >= 0.0f ? 0.5f : -0.5f));
}

static int16_t clamp16(float v)
{
    if (v > 32767.0f) return 32767;
    if (v < -32768.0f) return -32768;
    return (int16_t)v;
}

/* ---------------- 揮拍種類辨識 (DTW) ---------------- */
/* Leave room for samples between the actual peak and its confirmation. */
#define RING_LEN (DTW_RAW_LEN + (SWING_MAX_RISE_MS * IMU_ODR_HZ / 1000) + 2)
static int16_t     ring[RING_LEN][DTW_DIM];
static int         ring_pos;
static dtw_store_t tpl_store;                     /* 樣板：只有這個執行緒會讀寫，不需要鎖 */
static uint8_t     train_class;                   /* 非 0：下一次揮拍要錄成這一類的樣板 */
static uint8_t     undo_class;                    /* Only the latest unsaved capture can be undone. */
static uint8_t     tpl_saved = 1;                 /* RAM 裡的樣板跟 flash 裡的是否一致 */

static void publish_classes(void)
{
    unsigned mask = 0;
    for (int c = 0; c < DTW_CLASSES; ++c)
        if (tpl_store.count[c]) mask |= 1u << c;
    app_set_trained_mask(mask);
}

static void post_train_status(uint32_t t_ms)
{
    publish_classes();
    msg_t m = { .type = MSG_TRAIN, .n = 8, .t_ms = t_ms };
    m.v[0] = train_class;
    for (int c = 0; c < DTW_CLASSES; c++)
        m.v[1 + c] = tpl_store.count[c];
    m.v[5] = tpl_saved;
    m.v[6] = (int16_t)(g_perf_dtw_fix_us > 32767 ? 32767 : g_perf_dtw_fix_us);
    m.v[7] = (int16_t)(g_perf_dtw_f32_us > 32767 ? 32767 : g_perf_dtw_f32_us);
    app_post(&m);
}

/* 把環形緩衝區攤平成由舊到新，正規化成一筆 DTW 序列 */
static void capture_window(dtw_seq_t *seq, unsigned after_peak)
{
    static int16_t lin[DTW_RAW_LEN][DTW_DIM];
    if (after_peak > RING_LEN - DTW_RAW_LEN) after_peak = RING_LEN - DTW_RAW_LEN;
    int start = ring_pos + RING_LEN - DTW_RAW_LEN - (int)after_peak;
    for (int i = 0; i < DTW_RAW_LEN; i++) {
        const int16_t *src = ring[(start + i) % RING_LEN];
        lin[i][0] = src[0];
        lin[i][1] = src[1];
        lin[i][2] = src[2];
    }
    dtw_normalize(lin, seq);
}

/* 確定是一次揮拍時呼叫：錄製模式就存成樣板，否則做辨識並送出 G 封包。
 * seq 是偵測到峰值那一刻擷取的波形；age_ms 是峰值到現在過了多久。 */
static uint32_t gesture_on_swing(uint32_t t_ms, const dtw_seq_t *seq, uint16_t age_ms)
{
    if (train_class) {
        if (dtw_store_add(&tpl_store, train_class, seq) == 0) {
            undo_class = train_class;
            tpl_saved = 0;
        }
        train_class = 0;
        post_train_status(t_ms);
        return 0;
    }

    uint16_t score[DTW_CLASSES];
    uint32_t t0 = micros();
    int cls = dtw_classify(&tpl_store, seq, score);
    uint32_t us = micros() - t0;

    uint16_t best = DTW_NO_SCORE, second = DTW_NO_SCORE;
    for (int c = 0; c < DTW_CLASSES; c++) {
        if (score[c] < best) { second = best; best = score[c]; }
        else if (score[c] < second) second = score[c];
    }
    msg_t m = { .type = MSG_GESTURE, .n = 9, .t_ms = t_ms };
    m.v[0] = (int16_t)cls;
    m.v[1] = best == DTW_NO_SCORE ? -1 : (int16_t)best;
    m.v[2] = second == DTW_NO_SCORE ? -1 : (int16_t)second;
    for (int c = 0; c < DTW_CLASSES; c++)
        m.v[3 + c] = score[c] == DTW_NO_SCORE ? -1 : (int16_t)score[c];
    m.v[7] = (int16_t)(us > 32767 ? 32767 : us);
    m.v[8] = (int16_t)(age_ms > 32767 ? 32767 : age_ms);
    app_post(&m);
    return us;
}

static void post_latency(int probe, uint32_t sample, uint32_t start, uint32_t dtw_us, uint32_t t_ms)
{
    uint32_t ready = micros();
    uint32_t fields[] = {start - sample, ready - start, dtw_us, ready};
    msg_t m = { .type = MSG_LATENCY, .n = 9, .t_ms = t_ms };
    m.v[0] = (int16_t)probe;
    for (unsigned i = 0; i < 4; ++i) {
        m.v[1 + 2*i] = (int16_t)fields[i];
        m.v[2 + 2*i] = (int16_t)(fields[i] >> 16);
    }
    app_post(&m);
}

static void gesture_command(uint8_t c, uint32_t t_ms)
{
    // UART reserves lowercase d for drop counters. D works on both paths.
    if (c == 'D') c = 'd';
    if (c >= '0' && c <= '0' + DTW_CLASSES) {
        train_class = (uint8_t)(c - '0');
    } else if (c == 'y') {
        if (!train_class && undo_class && tpl_store.count[undo_class - 1]) {
            uint8_t i = undo_class - 1;
            memset(&tpl_store.tpl[i][--tpl_store.count[i]], 0, sizeof(dtw_seq_t));
            dtw_store_update(&tpl_store);
            undo_class = 0;
        }
    } else if (c >= 'a' && c < 'a' + DTW_CLASSES) {
        train_class = undo_class = 0;
        dtw_store_clear_class(&tpl_store, c - 'a' + 1);
        tpl_saved = 0;
    } else if (c == 'Z') {
        train_class = undo_class = 0;
        dtw_store_clear(&tpl_store);
        tpl_saved = 0;
    } else if (c == 'W') {
        /* 擦除一頁 flash 要二十幾毫秒，這段時間取樣執行緒照常把資料排進佇列，不會掉 */
        tpl_saved = store_save(&tpl_store) == 0;
        if (tpl_saved) undo_class = 0;
    } else if (c == 'x') {
        dtw_seq_t seq;
        capture_window(&seq, 0);
        gesture_on_swing(t_ms, &seq, 0);
        return;
    } else if (c != 't') {
        return;
    }
    post_train_status(t_ms);
}

/* 開機時量 DTW 比對一個樣板要多久：定點 (int8 資料、整數累加) 與浮點各跑 50 次 */
void gesture_benchmark(void)
{
    static dtw_seq_t a, b;
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++) {
            a.v[i][d] = (int8_t)(((i * 37 + d * 11) % 255) - 127);
            b.v[i][d] = (int8_t)(((i * 53 + d * 29 + 60) % 255) - 127);
        }
    const int n = 50;
    volatile uint32_t sink = 0;
    volatile float fsink = 0.0f;
    uint32_t t0 = micros();
    for (int k = 0; k < n; k++)
        sink += dtw_distance(&a, &b, DTW_ABANDONED - 1u);
    uint32_t t1 = micros();
    for (int k = 0; k < n; k++)
        fsink += dtw_distance_f32(&a, &b);
    uint32_t t2 = micros();
    g_perf_dtw_fix_us = (t1 - t0) / (uint32_t)n;
    g_perf_dtw_f32_us = (t2 - t1) / (uint32_t)n;

    /* ---- 一次揮拍的完整辨識成本：正規化 + 跟 20 個樣板全部比完（不提前放棄 = 最壞情況） ----
     * swing_int  : int16 緩衝區 → int8 序列 → 整數 DTW          （整數 FIR + 整數 DTW、浮點 FIR + 整數 DTW 共用）
     * swing_fi16 : int16 緩衝區 → float 序列 → 全浮點 DTW        （整數 FIR + 浮點 DTW）
     * swing_ff   : float 緩衝區 → float 序列 → 全浮點 DTW        （浮點 FIR + 浮點 DTW） */
    enum { NT = DTW_CLASSES * DTW_PER_CLASS, REPS = 10 };
    static int16_t    raw_i[DTW_RAW_LEN][DTW_DIM];
    static float      raw_f[DTW_RAW_LEN][DTW_DIM];
    static dtw_seq_t  tpl_i[NT], qi;
    static dtw_seqf_t tpl_f[NT], qf;
    for (int i = 0; i < DTW_RAW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++) {
            raw_i[i][d] = (int16_t)(((i * 211 + d * 97) % 9000) - 4500);
            raw_f[i][d] = (float)raw_i[i][d];
        }
    for (int t = 0; t < NT; t++)
        for (int i = 0; i < DTW_LEN; i++)
            for (int d = 0; d < DTW_DIM; d++) {
                tpl_i[t].v[i][d] = (int8_t)(((i * 53 + d * 29 + t * 17) % 255) - 127);
                tpl_f[t].v[i][d] = tpl_i[t].v[i][d] / 127.0f;
            }
    uint32_t s0 = micros();
    for (int r = 0; r < REPS; r++) {
        dtw_normalize(raw_i, &qi);
        for (int t = 0; t < NT; t++) sink += dtw_distance(&qi, &tpl_i[t], DTW_ABANDONED - 1u);
    }
    uint32_t s1 = micros();
    for (int r = 0; r < REPS; r++) {
        dtw_normalize_f_i16(raw_i, &qf);
        for (int t = 0; t < NT; t++) fsink += dtw_distance_ff(&qf, &tpl_f[t]);
    }
    uint32_t s2 = micros();
    for (int r = 0; r < REPS; r++) {
        dtw_normalize_f_f32(raw_f, &qf);
        for (int t = 0; t < NT; t++) fsink += dtw_distance_ff(&qf, &tpl_f[t]);
    }
    uint32_t s3 = micros();
    g_perf_swing_int_us  = (s1 - s0) / REPS;
    g_perf_swing_fi16_us = (s2 - s1) / REPS;
    g_perf_swing_ff_us   = (s3 - s2) / REPS;
    (void)sink; (void)fsink;
}

void dsp_thread(void *arg)
{
    (void)arg;
    bias_t  bias;
    ahrs_t  ahrs;
    swing_t swing;
    bias_init(&bias);
    ahrs_init(&ahrs);
    swing_init(&swing);
    if (store_load(&tpl_store))
        dtw_store_update(&tpl_store);
    else
        dtw_store_clear(&tpl_store);
    publish_classes();

    imu_raw_t s;
    uint32_t  prev_t_us = 0;
    int       have_prev = 0;
    uint32_t  div = 0;
    unsigned still_windows = 0;

    for (;;) {
        osMessageQueueGet(q_samples, &s, NULL, osWaitForever);
        uint32_t dsp_start = micros();
        ++g_dsp_count;
        if (s.resumed) {
            /* Never integrate a sleep interval or match a pre-sleep stroke.
             * Keep the learned bias, yaw reference and saved templates. */
            have_prev = 0;
            bias.n = 0;
            bias.sum = (vec3_t){0};
            still_windows = div = 0;
            filter_init();
            swing_resume(&swing, osKernelGetTickCount());
            memset(ring, 0, sizeof ring);
            ring_pos = 0;
        }

        /* 用實際時間戳算 dt，取樣間隔有抖動也不會造成積分誤差 */
        float dt = IMU_DT_NOMINAL;
        if (have_prev) {
            uint32_t d = s.t_us - prev_t_us;
            if (d > 1000u && d < 20000u)
                dt = (float)d * 1e-6f;
        }
        prev_t_us = s.t_us;
        have_prev = 1;
        /* TIM2 wraps every 71.6 min. Keep packet time in the RTOS tick
         * domain, using TIM2 for the actual queue delay and integration. */
        uint32_t t_ms = osKernelGetTickCount() - (dsp_start - s.t_us) / 1000u;

        /* 1. 定點低通：輸入輸出都是 int16 */
        int16_t in[FILTER_CHANNELS] = { s.gyro[0], s.gyro[1], s.gyro[2],
                                        s.acc[0],  s.acc[1],  s.acc[2] };
        int16_t f[FILTER_CHANNELS];
        filter_process(in, f);

        /* 濾波後的角速度留一份給 DTW 用（直接存 int16，不轉浮點） */
        ring[ring_pos][0] = f[0];
        ring[ring_pos][1] = f[1];
        ring[ring_pos][2] = f[2];
        ring_pos = (ring_pos + 1) % RING_LEN;

        uint8_t cmd;
        int probe = 0;
        /* 每筆 IMU 資料最多處理一個昂貴的命令。保留還沒處理的 FIFO 項目，
         * 讓每個探針都有自己的取樣與回報；簡單的設定與取消仍可在同一筆生效。 */
        for (unsigned n = 0; n < CMD_QUEUE_DEPTH; ++n) {
            if (osMessageQueueGet(q_cmd, &cmd, NULL, 0) != osOK) break;
            still_windows = 0;
            if (cmd == 'j' || (cmd >= '!' && cmd <= '/')) {
                probe = cmd == 'j' ? 1 : cmd;
                break;
            }
            gesture_command(cmd, t_ms);
            if (cmd == 'x' || cmd == 'W') break;
        }

        /* 轉成物理單位 */
        vec3_t gyro_raw = { s.gyro[0] * IMU_GYRO_DPS_PER_LSB, s.gyro[1] * IMU_GYRO_DPS_PER_LSB,
                            s.gyro[2] * IMU_GYRO_DPS_PER_LSB };
        vec3_t acc_raw  = { s.acc[0] * IMU_ACC_G_PER_LSB, s.acc[1] * IMU_ACC_G_PER_LSB,
                            s.acc[2] * IMU_ACC_G_PER_LSB };
        vec3_t gyro_f   = { f[0] * IMU_GYRO_DPS_PER_LSB, f[1] * IMU_GYRO_DPS_PER_LSB,
                            f[2] * IMU_GYRO_DPS_PER_LSB };
        vec3_t acc_f    = { f[3] * IMU_ACC_G_PER_LSB, f[4] * IMU_ACC_G_PER_LSB,
                            f[5] * IMU_ACC_G_PER_LSB };
        float amag = vec3_norm(acc_raw);

        /* 2. 零偏追蹤 */
        int still = bias_update(&bias, gyro_raw, amag);
        if (train_class || app_raw_mode() || !app_auto_rest() || (!bias.n && !still))
            still_windows = 0;
        else if (still && ++still_windows >= REST_WINDOWS) {
            still_windows = 0;
            osThreadFlagsSet(th_sensor, SENSOR_REST);
        }
        if (still) {
            app_set_calibrated(1);
            msg_t m = { .type = MSG_BIAS, .n = 3, .t_ms = t_ms };
            m.v[0] = clamp16(bias.bias.x * 100.0f);
            m.v[1] = clamp16(bias.bias.y * 100.0f);
            m.v[2] = clamp16(bias.bias.z * 100.0f);
            app_post(&m);
        }
        vec3_t gyro = { gyro_raw.x - bias.bias.x, gyro_raw.y - bias.bias.y,
                        gyro_raw.z - bias.bias.z };
        gyro_f.x -= bias.bias.x;
        gyro_f.y -= bias.bias.y;
        gyro_f.z -= bias.bias.z;

        /* 3. 姿態：積分用未延遲的陀螺儀，重力修正用濾波後的加速度 */
        ahrs_update(&ahrs, gyro, acc_f, dt);

        /* 4. 揮拍偵測 */
        swing_event_t ev;
        static dtw_seq_t held_seq;           /* 峰值當下擷取的波形，等確定是揮拍才拿去辨識 */
        int sw = swing_update(&swing, gyro_f, amag, &ahrs, t_ms, &ev);
        if (sw & SWING_CANDIDATE)
            capture_window(&held_seq, swing.after_peak);
        if (sw & SWING_EVENT) {
            uint32_t dtw_us = gesture_on_swing(t_ms, &held_seq, ev.age_ms);
            msg_t m = { .type = MSG_HIT, .n = 9, .t_ms = t_ms };
            m.v[0] = clamp16(ev.peak_dps);
            m.v[1] = clamp16(ev.w_world.x);
            m.v[2] = clamp16(ev.w_world.y);
            m.v[3] = clamp16(ev.w_world.z);
            m.v[4] = q2i(ev.q.w);
            m.v[5] = q2i(ev.q.x);
            m.v[6] = q2i(ev.q.y);
            m.v[7] = q2i(ev.q.z);
            m.v[8] = clamp16(ev.acc_peak_g * 1000.0f);
            app_post(&m);
            post_latency(0, s.t_us, dsp_start, dtw_us, t_ms);
            osThreadFlagsSet(th_ui, UI_FLAG_HIT);
        }
        if (probe) {
            /* j 只讀樣板，不觸發 G/H，不消耗已預約的下一次樣板錄製。 */
            static dtw_seq_t test_seq;
            uint16_t distances[DTW_CLASSES];
            capture_window(&test_seq, 0);
            uint32_t begin = micros();
            dtw_classify(&tpl_store, &test_seq, distances);
            post_latency(probe, s.t_us, dsp_start, micros() - begin, t_ms);
        }

        /* 姿態串流 */
        if (++div >= POSE_DIVIDER) {
            div = 0;
            msg_t m = { .type = MSG_POSE, .n = 6, .t_ms = t_ms };
            m.v[0] = q2i(ahrs.q.w);
            m.v[1] = q2i(ahrs.q.x);
            m.v[2] = q2i(ahrs.q.y);
            m.v[3] = q2i(ahrs.q.z);
            m.v[4] = clamp16(swing.mag_dps);
            m.v[5] = clamp16(amag * 1000.0f);
            app_post(&m);
        }

        /* 原始 / 濾波資料串流（報告畫圖用） */
        int usb_raw = app_raw_mode();
#ifdef RACKET_WIFI
        if (usb_raw || wifi_raw_streaming()) {
#else
        if (usb_raw) {
#endif
            msg_t m = { .type = MSG_RAW, .n = 10, .t_ms = t_ms };
            m.v[0] = clamp16(acc_raw.x * 1000.0f);
            m.v[1] = clamp16(acc_raw.y * 1000.0f);
            m.v[2] = clamp16(acc_raw.z * 1000.0f);
            m.v[3] = clamp16(gyro_raw.x * 10.0f);
            m.v[4] = clamp16(gyro_raw.y * 10.0f);
            m.v[5] = clamp16(gyro_raw.z * 10.0f);
            m.v[6] = clamp16((gyro_f.x + bias.bias.x) * 10.0f);
            m.v[7] = clamp16((gyro_f.y + bias.bias.y) * 10.0f);
            m.v[8] = clamp16((gyro_f.z + bias.bias.z) * 10.0f);
            m.v[9] = clamp16(swing.cusum * 100.0f);
#ifdef RACKET_WIFI
            if (!usb_raw) wifi_post(&m);
            else
#endif
            app_post(&m);
        }
    }
}
