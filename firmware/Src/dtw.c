/* dtw.c - DTW 揮拍辨識，說明見 dtw.h */
#include "dtw.h"
#include <string.h>

#define INF 0x3FFFFFFFu

static inline int32_t iabs(int32_t x) { return x < 0 ? -x : x; }

void dtw_normalize(const int16_t raw[DTW_RAW_LEN][DTW_DIM], dtw_seq_t *out)
{
    int32_t tmp[DTW_LEN][DTW_DIM];
    int32_t peak = DTW_MIN_PEAK;

    for (int i = 0; i < DTW_LEN; i++) {
        for (int d = 0; d < DTW_DIM; d++) {
            int32_t s = 0;
            for (int k = 0; k < DTW_DECIM; k++)
                s += raw[i * DTW_DECIM + k][d];
            s /= DTW_DECIM;
            tmp[i][d] = s;
            if (iabs(s) > peak)
                peak = iabs(s);
        }
    }
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++)
            out->v[i][d] = (int8_t)(tmp[i][d] * 127 / peak);
}

/*
 * D(i,j) = cost(i,j) + min( D(i-1,j), D(i-1,j-1), D(i,j-1) )，只算 |i-j| <= DTW_BAND 的格子。
 * 只需要前一列，所以用兩個一維陣列輪流當「前一列 / 這一列」。
 * 陣列索引是 j+1，第 0 格代表「還沒開始」。
 */
uint32_t dtw_distance(const dtw_seq_t *a, const dtw_seq_t *b, uint32_t abandon)
{
    uint32_t row0[DTW_LEN + 1], row1[DTW_LEN + 1];
    uint32_t *prev = row0, *cur = row1;

    for (int j = 0; j <= DTW_LEN; j++)
        prev[j] = INF;
    prev[0] = 0;

    for (int i = 0; i < DTW_LEN; i++) {
        int j0 = i - DTW_BAND, j1 = i + DTW_BAND;
        if (j0 < 0) j0 = 0;
        if (j1 > DTW_LEN - 1) j1 = DTW_LEN - 1;
        const int8_t *pa = a->v[i];
        uint32_t row_min = INF;

        cur[j0] = INF;                               /* 帶子左邊界外 */
        for (int j = j0; j <= j1; j++) {
            const int8_t *pb = b->v[j];
            uint32_t cost = (uint32_t)(iabs(pa[0] - pb[0]) + iabs(pa[1] - pb[1]) + iabs(pa[2] - pb[2]));
            uint32_t m = prev[j];                    /* 對角：兩邊各前進一步 */
            if (prev[j + 1] < m) m = prev[j + 1];    /* 上方 */
            if (cur[j] < m) m = cur[j];              /* 左方 */
            m += cost;
            cur[j + 1] = m;
            if (m < row_min) row_min = m;
        }
        if (j1 + 2 <= DTW_LEN)
            cur[j1 + 2] = INF;                       /* 帶子右邊界外（下一列會讀到） */
        if (row_min > abandon)
            return DTW_ABANDONED;                    /* 這一列最小值都超過了，後面只會更大 */

        uint32_t *t = prev; prev = cur; cur = t;
    }
    return prev[DTW_LEN];
}

float dtw_distance_f32(const dtw_seq_t *a, const dtw_seq_t *b)
{
    const float inf = 1e30f;
    float row0[DTW_LEN + 1], row1[DTW_LEN + 1];
    float *prev = row0, *cur = row1;

    for (int j = 0; j <= DTW_LEN; j++)
        prev[j] = inf;
    prev[0] = 0.0f;

    for (int i = 0; i < DTW_LEN; i++) {
        int j0 = i - DTW_BAND, j1 = i + DTW_BAND;
        if (j0 < 0) j0 = 0;
        if (j1 > DTW_LEN - 1) j1 = DTW_LEN - 1;
        float a0 = a->v[i][0], a1 = a->v[i][1], a2 = a->v[i][2];

        cur[j0] = inf;
        for (int j = j0; j <= j1; j++) {
            float d0 = a0 - (float)b->v[j][0], d1 = a1 - (float)b->v[j][1], d2 = a2 - (float)b->v[j][2];
            float cost = (d0 < 0 ? -d0 : d0) + (d1 < 0 ? -d1 : d1) + (d2 < 0 ? -d2 : d2);
            float m = prev[j];
            if (prev[j + 1] < m) m = prev[j + 1];
            if (cur[j] < m) m = cur[j];
            cur[j + 1] = m + cost;
        }
        if (j1 + 2 <= DTW_LEN)
            cur[j1 + 2] = inf;
        float *t = prev; prev = cur; cur = t;
    }
    return prev[DTW_LEN];
}

/* ---------------- 全浮點對照組（效能量測用） ---------------- */
static void normalize_f_core(float tmp[DTW_LEN][DTW_DIM], dtw_seqf_t *out)
{
    float peak = (float)DTW_MIN_PEAK;
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++) {
            float a = tmp[i][d] < 0.0f ? -tmp[i][d] : tmp[i][d];
            if (a > peak) peak = a;
        }
    float inv = 1.0f / peak;
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++)
            out->v[i][d] = tmp[i][d] * inv;
}

void dtw_normalize_f_i16(const int16_t raw[DTW_RAW_LEN][DTW_DIM], dtw_seqf_t *out)
{
    float tmp[DTW_LEN][DTW_DIM];
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++)
            tmp[i][d] = (float)(raw[2 * i][d] + raw[2 * i + 1][d]) * 0.5f;
    normalize_f_core(tmp, out);
}

void dtw_normalize_f_f32(const float raw[DTW_RAW_LEN][DTW_DIM], dtw_seqf_t *out)
{
    float tmp[DTW_LEN][DTW_DIM];
    for (int i = 0; i < DTW_LEN; i++)
        for (int d = 0; d < DTW_DIM; d++)
            tmp[i][d] = (raw[2 * i][d] + raw[2 * i + 1][d]) * 0.5f;
    normalize_f_core(tmp, out);
}

float dtw_distance_ff(const dtw_seqf_t *a, const dtw_seqf_t *b)
{
    const float inf = 1e30f;
    float row0[DTW_LEN + 1], row1[DTW_LEN + 1];
    float *prev = row0, *cur = row1;

    for (int j = 0; j <= DTW_LEN; j++)
        prev[j] = inf;
    prev[0] = 0.0f;

    for (int i = 0; i < DTW_LEN; i++) {
        int j0 = i - DTW_BAND, j1 = i + DTW_BAND;
        if (j0 < 0) j0 = 0;
        if (j1 > DTW_LEN - 1) j1 = DTW_LEN - 1;
        float a0 = a->v[i][0], a1 = a->v[i][1], a2 = a->v[i][2];

        cur[j0] = inf;
        for (int j = j0; j <= j1; j++) {
            float d0 = a0 - b->v[j][0], d1 = a1 - b->v[j][1], d2 = a2 - b->v[j][2];
            float cost = (d0 < 0 ? -d0 : d0) + (d1 < 0 ? -d1 : d1) + (d2 < 0 ? -d2 : d2);
            float m = prev[j];
            if (prev[j + 1] < m) m = prev[j + 1];
            if (cur[j] < m) m = cur[j];
            cur[j + 1] = m + cost;
        }
        if (j1 + 2 <= DTW_LEN)
            cur[j1 + 2] = inf;
        float *t = prev; prev = cur; cur = t;
    }
    return prev[DTW_LEN];
}

void dtw_store_clear(dtw_store_t *s)
{
    memset(s, 0, sizeof *s);
    dtw_store_update(s);
}

void dtw_store_update(dtw_store_t *s)
{
    for (int c = 0; c < DTW_CLASSES; c++) {
        int n = s->count[c] > DTW_PER_CLASS ? DTW_PER_CLASS : s->count[c];
        uint32_t radius = 0, second = 0;
        for (int k = 0; k < n && n >= 2; k++) {
            uint32_t nn = INF;
            for (int m = 0; m < n; m++) {
                if (m == k)
                    continue;
                uint32_t d = dtw_distance(&s->tpl[c][k], &s->tpl[c][m], nn);
                if (d < nn)
                    nn = d;
            }
            if (nn >= radius) {
                second = radius;
                radius = nn;
            } else if (nn > second) second = nn;
        }
        /* One accidental recording must not open the rejection gate for
         * the whole class. With 3+ samples trim the largest NN distance. */
        if (n >= 3) radius = second;
        uint32_t lim = (uint32_t)dtw_score(radius) * DTW_REJECT_NUM / DTW_REJECT_DEN;
        s->limit[c] = (uint16_t)(lim < DTW_REJECT_MIN ? DTW_REJECT_MIN : lim);
    }
}

void dtw_store_clear_class(dtw_store_t *s, int cls)
{
    if (cls >= 1 && cls <= DTW_CLASSES) {
        s->count[cls - 1] = 0;
        dtw_store_update(s);
    }
}

int dtw_store_add(dtw_store_t *s, int cls, const dtw_seq_t *q)
{
    if (cls < 1 || cls > DTW_CLASSES || s->count[cls - 1] >= DTW_PER_CLASS)
        return -1;
    s->tpl[cls - 1][s->count[cls - 1]++] = *q;
    dtw_store_update(s);
    return 0;
}

int dtw_classify(const dtw_store_t *s, const dtw_seq_t *q, uint16_t score[DTW_CLASSES])
{
    int best_cls = 0;
    uint32_t best = INF;
    unsigned supported = 0;

    for (int c = 0; c < DTW_CLASSES; c++) {
        uint32_t cmin = INF, next = INF;
        int n = s->count[c] > DTW_PER_CLASS ? DTW_PER_CLASS : s->count[c];
        for (int k = 0; k < n; k++) {
            uint32_t d = dtw_distance(q, &s->tpl[c][k], n >= 3 ? next : cmin);
            if (d < cmin) {
                next = cmin;
                cmin = d;
            } else if (d < next) next = d;
        }
        /* Retain the nearest distance for the UI. Require support from one
         * other example before accepting an isolated nearest neighbour. */
        score[c] = cmin == INF ? DTW_NO_SCORE : dtw_score(cmin);
        if (n >= 3 && dtw_score(next) > s->limit[c]) continue;
        supported |= 1u << c;
        if (cmin < best) {
            best = cmin;
            best_cls = c + 1;
        }
    }
    if (best_cls == 0 || dtw_score(best) > s->limit[best_cls - 1])
        return 0;
    /* A tie or a near-tie between two classes is not a reliable label.
     * Still report the distances so training can show where they overlap. */
    for (int c = 0; c < DTW_CLASSES; c++)
        if ((supported & (1u << c)) && c + 1 != best_cls && score[c] != DTW_NO_SCORE &&
            score[c] * 9u <= dtw_score(best) * 10u)
            return 0;
    return best_cls;
}
