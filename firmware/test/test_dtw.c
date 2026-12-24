/*
 * dtw.c 的單元測試（在 PC 上跑）：
 *   gcc -O2 -Wall -I../Inc test_dtw.c ../Src/dtw.c -lm -o test_dtw && ./test_dtw
 *
 * 用合成的「揮拍」驗證：同一種動作就算快慢、力道不同、帶雜訊也認得出來，
 * 沒看過的動作會被拒絕，定點版與浮點版結果一致。
 */
#include "dtw.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;
#define CHECK(cond, ...) do { \
    int ok_ = (cond); if (!ok_) failures++; \
    printf("  %s ", ok_ ? "ok:  " : "FAIL:"); printf(__VA_ARGS__); printf("\n"); } while (0)

static float frand(void) { return (float)rand() / (float)RAND_MAX; }          /* 0..1 */
static float noise(float amp) { return (frand() * 2.0f - 1.0f) * amp; }

/* 一種動作 = 每個軸上兩個高斯脈衝（引拍 + 揮拍）。時間以「揮拍結束前幾秒」表示。 */
typedef struct { float t1, a1, t2, a2, w; } axis_t;
typedef struct { axis_t ax[3]; } gesture_t;

static const gesture_t G[5] = {
    /* 1 高手：主要繞 X 軸，前面有反向引拍 */
    { { { 0.20f, -0.35f, 0.05f,  1.00f, 0.035f }, { 0.12f, 0.20f, 0.04f, -0.25f, 0.04f }, { 0.10f, 0.10f, 0.05f, 0.15f, 0.05f } } },
    /* 2 低手：X 軸方向相反，Z 軸有明顯分量 */
    { { { 0.22f,  0.30f, 0.05f, -0.90f, 0.040f }, { 0.10f, 0.10f, 0.05f,  0.10f, 0.05f }, { 0.15f, -0.2f, 0.05f, 0.60f, 0.04f } } },
    /* 3 平抽：主要繞 Z 軸 */
    { { { 0.10f,  0.10f, 0.05f,  0.15f, 0.050f }, { 0.15f, 0.15f, 0.05f, -0.20f, 0.05f }, { 0.20f, -0.3f, 0.05f, 1.00f, 0.035f } } },
    /* 4 反手：Z 軸方向相反，加上 Y 軸轉動 */
    { { { 0.12f, -0.10f, 0.05f,  0.20f, 0.050f }, { 0.18f, -0.3f, 0.05f,  0.70f, 0.04f }, { 0.20f, 0.30f, 0.05f, -0.9f, 0.035f } } },
    /* 5 沒教過的動作：只繞 Y 軸甩 */
    { { { 0.15f,  0.05f, 0.05f, -0.05f, 0.050f }, { 0.20f, 0.40f, 0.06f, -1.0f, 0.03f }, { 0.10f, 0.05f, 0.05f, 0.05f, 0.05f } } },
};

/* 產生一次揮拍的原始波形。stretch：動作快慢（1 = 標準），peak_lsb：力道，noise_lsb：雜訊 */
static void make_raw(const gesture_t *g, float stretch, float peak_lsb, float noise_lsb,
                     int16_t raw[DTW_RAW_LEN][DTW_DIM])
{
    for (int i = 0; i < DTW_RAW_LEN; i++) {
        float t_before_end = (float)(DTW_RAW_LEN - 1 - i) / 208.0f;
        for (int d = 0; d < 3; d++) {
            const axis_t *a = &g->ax[d];
            float x1 = (t_before_end - a->t1 * stretch) / (a->w * stretch);
            float x2 = (t_before_end - a->t2 * stretch) / (a->w * stretch);
            float v = a->a1 * expf(-0.5f * x1 * x1) + a->a2 * expf(-0.5f * x2 * x2);
            raw[i][d] = (int16_t)(v * peak_lsb + noise(noise_lsb));
        }
    }
}

static void make_seq(const gesture_t *g, float stretch, float peak, float nz, dtw_seq_t *out)
{
    int16_t raw[DTW_RAW_LEN][DTW_DIM];
    make_raw(g, stretch, peak, nz, raw);
    dtw_normalize(raw, out);
}

int main(void)
{
    srand(3);
    dtw_seq_t a, b;
    static dtw_store_t store;

    printf("[normalize] 只看形狀，不看力道\n");
    make_seq(&G[0], 1.0f, 8000.0f, 0.0f, &a);
    make_seq(&G[0], 1.0f, 20000.0f, 0.0f, &b);
    int maxabs = 0, diff = 0;
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < 3; d++) {
            if (abs(a.v[i][d]) > maxabs) maxabs = abs(a.v[i][d]);
            if (abs(a.v[i][d] - b.v[i][d]) > diff) diff = abs(a.v[i][d] - b.v[i][d]);
        }
    CHECK(maxabs >= 120 && maxabs <= 127, "最大分量縮放到 %d (目標 127)", maxabs);
    CHECK(diff <= 2, "力道差 2.5 倍，正規化後最大差 %d", diff);
    int16_t quiet[DTW_RAW_LEN][DTW_DIM];
    for (int i = 0; i < DTW_RAW_LEN; i++)
        for (int d = 0; d < 3; d++) quiet[i][d] = (int16_t)noise(60.0f);
    dtw_normalize(quiet, &a);
    maxabs = 0;
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < 3; d++) if (abs(a.v[i][d]) > maxabs) maxabs = abs(a.v[i][d]);
    CHECK(maxabs < 8, "靜止時的雜訊不會被放大 (最大 %d)", maxabs);

    printf("[distance] 性質\n");
    make_seq(&G[0], 1.0f, 12000.0f, 0.0f, &a);
    CHECK(dtw_distance(&a, &a, DTW_ABANDONED) == 0, "跟自己的距離 = 0");
    make_seq(&G[0], 1.25f, 12000.0f, 0.0f, &b);
    uint32_t warped = dtw_distance(&a, &b, DTW_ABANDONED);
    uint32_t direct = 0;
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < 3; d++) direct += (uint32_t)abs(a.v[i][d] - b.v[i][d]);
    CHECK(warped < direct / 2, "動作放慢 25%%：DTW 距離 %u，逐點比對 %u（DTW 會對齊時間軸）",
          (unsigned)dtw_score(warped), (unsigned)(direct / DTW_LEN));
    make_seq(&G[2], 1.0f, 12000.0f, 0.0f, &b);
    uint32_t other = dtw_distance(&a, &b, DTW_ABANDONED);
    CHECK(other > warped * 4, "不同動作的距離 %u 遠大於同動作 %u", (unsigned)dtw_score(other), (unsigned)dtw_score(warped));
    CHECK(dtw_distance(&a, &b, other / 4) == DTW_ABANDONED, "超過門檻會提早放棄");
    float f = dtw_distance_f32(&a, &b);
    CHECK(fabsf(f - (float)other) < 0.5f, "定點 %u 與浮點 %.1f 結果相同", (unsigned)other, f);

    printf("[store] 樣板管理\n");
    dtw_store_clear(&store);
    uint16_t score[DTW_CLASSES];
    CHECK(dtw_classify(&store, &a, score) == 0 && score[0] == DTW_NO_SCORE, "沒有樣板：回傳 0");
    int added = 0;
    for (int k = 0; k < DTW_PER_CLASS + 2; k++)
        if (dtw_store_add(&store, 1, &a) == 0) added++;
    CHECK(added == DTW_PER_CLASS && dtw_store_add(&store, 0, &a) < 0 && dtw_store_add(&store, 5, &a) < 0,
          "每類最多 %d 個，類別編號要在 1..%d", DTW_PER_CLASS, DTW_CLASSES);
    dtw_store_clear_class(&store, 1);
    CHECK(store.count[0] == 0, "可以單獨清掉一類");
    dtw_store_add(&store, 1, &a);
    dtw_store_add(&store, 2, &a);
    CHECK(dtw_classify(&store, &a, score) == 0, "兩類距離相同，不硬猜第一類");
    dtw_store_clear(&store);
    dtw_store_add(&store, 1, &a);
    dtw_store_add(&store, 1, &a);
    dtw_store_add(&store, 1, &b);
    CHECK(store.limit[0] == DTW_REJECT_MIN && dtw_classify(&store, &b, score) == 0 &&
          dtw_classify(&store, &a, score) == 1, "孤立的誤錄樣板不擴大門檻，也不能單獨決定類別");
    for (int i = 0; i < 3; i++) dtw_store_add(&store, 2, &b);
    CHECK(dtw_classify(&store, &b, score) == 2, "有同類支持的動作不受其他類孤立誤錄影響");

    printf("[classify] 每類錄 %d 個樣板（快慢、力道各不相同），再用 400 次新的揮拍測試\n", DTW_PER_CLASS);
    dtw_store_clear(&store);
    for (int c = 0; c < DTW_CLASSES; c++)
        for (int k = 0; k < DTW_PER_CLASS; k++) {
            make_seq(&G[c], 0.85f + 0.3f * frand(), 6000.0f + 14000.0f * frand(), 300.0f, &a);
            dtw_store_add(&store, c + 1, &a);
        }
    int correct = 0, total = 0, worst_same = 0, best_other = 9999;
    for (int n = 0; n < 400; n++) {
        int c = n % DTW_CLASSES;
        make_seq(&G[c], 0.75f + 0.5f * frand(), 5000.0f + 20000.0f * frand(), 500.0f, &a);
        int got = dtw_classify(&store, &a, score);
        total++;
        if (got == c + 1) correct++;
        if (score[c] > worst_same) worst_same = score[c];
        for (int o = 0; o < DTW_CLASSES; o++)
            if (o != c && score[o] < best_other) best_other = score[o];
    }
    CHECK(correct == total, "辨識正確 %d / %d", correct, total);
    CHECK(worst_same < store.limit[0] && best_other > worst_same,
          "同類最差距離 %d；異類最近距離 %d；自動算出的拒絕門檻 %d / %d / %d / %d", worst_same, best_other,
          store.limit[0], store.limit[1], store.limit[2], store.limit[3]);

    int rejected = 0;
    for (int n = 0; n < 100; n++) {
        make_seq(&G[4], 0.8f + 0.4f * frand(), 6000.0f + 14000.0f * frand(), 500.0f, &a);
        if (dtw_classify(&store, &a, score) == 0) rejected++;
    }
    CHECK(rejected >= 95, "沒教過的動作 100 次中有 %d 次被拒絕", rejected);

    printf("\n%s (%d 項失敗)\n", failures ? "有測試失敗" : "全部通過", failures);
    return failures ? 1 : 0;
}
