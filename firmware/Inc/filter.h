/*
 * filter.h - 6 軸 Q15 定點 FIR 低通濾波
 *
 * 感測器輸出本來就是 int16，直接當 Q15 處理，整條濾波不需要浮點。
 * 8-tap、Hamming 窗、fs=208Hz、截止頻率約 25Hz（-3.7dB），60Hz 處 -24dB。
 */
#ifndef FILTER_H
#define FILTER_H

#include <stdint.h>

#define FILTER_CHANNELS 6
#define FILTER_TAPS     8

void filter_init(void);
/* in/out 順序：gyro xyz, acc xyz（原始 LSB） */
void filter_process(const int16_t in[FILTER_CHANNELS], int16_t out[FILTER_CHANNELS]);

/* 量測四種實作處理一筆 6 軸資料的時間 (ns)：
 *   sym = 手寫對稱 Q15（實際使用）, symf = 同樣寫法改用 float（對照組）,
 *   q15 = CMSIS-DSP arm_fir_q15, f32 = CMSIS-DSP arm_fir_f32 */
void filter_benchmark(uint32_t *sym_ns, uint32_t *symf_ns, uint32_t *q15_ns, uint32_t *f32_ns);

/* 補充量測 (ns / 一筆 6 軸)：direct = 不用對稱的直接型整數 FIR；
 * pipe_int / pipe_flt = 「濾波 + 存 int16 給 DTW + 轉物理單位」整段，用整數 FIR / 浮點 FIR；
 * pipe_ff = 浮點 FIR 且 DTW 緩衝區也存 float（全浮點架構） */
void filter_benchmark_extra(uint32_t *direct_ns, uint32_t *pipe_int_ns, uint32_t *pipe_flt_ns,
                            uint32_t *pipe_ff_ns);

#endif
