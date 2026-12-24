/* 在電腦上核對：DTW 的 SIMD 版和韌體正在用的整數版，結果要一模一樣。做法見上一層的 README.md */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "dtw.h"
void dtw_pack(const dtw_seq_t *, uint32_t *); uint32_t dtw_simd(const uint32_t *, const uint32_t *, uint32_t);
static uint64_t r = 88172645463325252ull; static uint32_t rnd(void) { r ^= r << 13; r ^= r >> 7; r ^= r << 17; return (uint32_t)(r >> 16); }
int main(void) {
    unsigned long n = 0, bad = 0, ab = 0; dtw_seq_t a, b; uint32_t wa[DTW_LEN], wb[DTW_LEN];
    for (int kind = 0; kind < 3; kind++) for (int t = 0; t < 100000; t++) {
        for (int d = 0; d < DTW_DIM; d++) { int va = (int)(rnd() % 255) - 127, vb = (int)(rnd() % 255) - 127;
            for (int i = 0; i < DTW_LEN; i++) {
                if (kind == 0) { va = (int)(rnd() % 256) - 128; vb = (int)(rnd() % 256) - 128; }                  /* 完全亂數，含 -128 */
                else { va += (int)(rnd() % 41) - 20; vb = kind == 1 ? vb + (int)(rnd() % 41) - 20 : va + (int)(rnd() % 21) - 10;   /* 平滑；第三種是兩段很像 */
                       if (va > 127) va = 127; if (va < -128) va = -128; if (vb > 127) vb = 127; if (vb < -128) vb = -128; }
                a.v[i][d] = (int8_t)va; b.v[i][d] = (int8_t)vb; } }
        dtw_pack(&a, wa); dtw_pack(&b, wb);
        uint32_t full = dtw_distance(&a, &b, DTW_ABANDONED - 1u);
        uint32_t lim[3] = { DTW_ABANDONED - 1u, full, full ? full / 2 : 0 };                                      /* 不設門檻、剛好、會提早放棄 */
        for (int k = 0; k < 3; k++) { uint32_t x = dtw_distance(&a, &b, lim[k]), y = dtw_simd(wa, wb, lim[k]); n++; if (x != y) bad++; if (x == DTW_ABANDONED) ab++; } }
    printf("比對 %lu 次，不同 %lu 次（其中提早放棄 %lu 次）\n", n, bad, ab); return bad != 0; }
