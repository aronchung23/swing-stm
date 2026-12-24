/* 浮點版的公平對照：|x| 改用 fabsf()，編出來是一個 VABS 指令，不用比較 */
#include <math.h>
#include <stdint.h>
#include "bench.h"
#include "dtw.h"
#define BODY(A0,A1,A2,B0,B1,B2) \
    const float inf = 1e30f; float row0[DTW_LEN + 1], row1[DTW_LEN + 1]; float *prev = row0, *cur = row1; \
    for (int j = 0; j <= DTW_LEN; j++) prev[j] = inf; prev[0] = 0.0f; \
    for (int i = 0; i < DTW_LEN; i++) { \
        int j0 = i - DTW_BAND, j1 = i + DTW_BAND; if (j0 < 0) j0 = 0; if (j1 > DTW_LEN - 1) j1 = DTW_LEN - 1; \
        float a0 = A0, a1 = A1, a2 = A2; cur[j0] = inf; \
        for (int j = j0; j <= j1; j++) { \
            float cost = fabsf(a0 - (float)(B0)) + fabsf(a1 - (float)(B1)) + fabsf(a2 - (float)(B2)); \
            float m = prev[j]; if (prev[j + 1] < m) m = prev[j + 1]; if (cur[j] < m) m = cur[j]; cur[j + 1] = m + cost; } \
        if (j1 + 2 <= DTW_LEN) cur[j1 + 2] = inf; float *t = prev; prev = cur; cur = t; } \
    return prev[DTW_LEN];
NOINLINE float vabs_dtw_i8(const dtw_seq_t *a, const dtw_seq_t *b) { BODY(a->v[i][0],a->v[i][1],a->v[i][2],b->v[j][0],b->v[j][1],b->v[j][2]) }
NOINLINE float vabs_dtw_f(const dtw_seqf_t *a, const dtw_seqf_t *b) { BODY(a->v[i][0],a->v[i][1],a->v[i][2],b->v[j][0],b->v[j][1],b->v[j][2]) }
