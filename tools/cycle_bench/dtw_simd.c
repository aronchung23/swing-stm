/* DTW 的 SIMD 版：三軸先打包成一個 32 位元字，USADA8 一個指令算完三軸的 |a-b| 再加總 */
#include <stdint.h>
#include "stm32l4xx.h"
#include "bench.h"
#include "dtw.h"
#define INF 0x3FFFFFFFu
NOINLINE void dtw_pack(const dtw_seq_t *s, uint32_t w[DTW_LEN])
{ for (int i = 0; i < DTW_LEN; i++)
    w[i] = ((uint8_t)s->v[i][0] | (uint32_t)(uint8_t)s->v[i][1] << 8 | (uint32_t)(uint8_t)s->v[i][2] << 16) ^ 0x808080u; }
NOINLINE uint32_t dtw_simd(const uint32_t *a, const uint32_t *b, uint32_t abandon)
{
    uint32_t row0[DTW_LEN + 1], row1[DTW_LEN + 1];
    uint32_t *prev = row0, *cur = row1;
    for (int j = 0; j <= DTW_LEN; j++) prev[j] = INF;
    prev[0] = 0;
    for (int i = 0; i < DTW_LEN; i++) {
        int j0 = i - DTW_BAND, j1 = i + DTW_BAND;
        if (j0 < 0) j0 = 0;
        if (j1 > DTW_LEN - 1) j1 = DTW_LEN - 1;
        uint32_t pa = a[i], row_min = INF, left = INF, diag = prev[j0];
        cur[j0] = INF;
        for (int j = j0; j <= j1; j++) {
            uint32_t up = prev[j + 1], m = diag;
            if (up < m) m = up;
            if (left < m) m = left;
            m = __USADA8(pa, b[j], m);
            cur[j + 1] = left = m;
            diag = up;
            if (m < row_min) row_min = m;
        }
        if (j1 + 2 <= DTW_LEN) cur[j1 + 2] = INF;
        if (row_min > abandon) return DTW_ABANDONED;
        uint32_t *t = prev; prev = cur; cur = t;
    }
    return prev[DTW_LEN];
}
