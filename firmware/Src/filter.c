/* filter.c - Q15 定點 FIR 低通，並提供與 CMSIS-DSP Q15 / 浮點版本的速度比較 */
#include "stm32l4xx.h"
#include "arm_math.h"
#include "filter.h"
#include "app.h"
#include "imu.h"

/* 係數總和 = 32768（直流增益 1.0）。由 tools/design_fir.py 產生。 */
static const q15_t coef_q15[FILTER_TAPS] = {
    149, 1315, 5300, 9620, 9620, 5300, 1315, 149
};

/*
 * 實際使用的版本：手寫的對稱 Q15 FIR。
 * 線性相位 FIR 的係數左右對稱 (h[k] == h[7-k])，先把成對的輸入相加，
 * 8 次乘法變 4 次；全部用 32-bit 整數運算，沒有函式呼叫也沒有浮點轉換。
 *   y = ( h0*(x0+x7) + h1*(x1+x6) + h2*(x2+x5) + h3*(x3+x4) ) >> 15
 * 最壞情況累加值 = 32768 * 32768 = 2^30，不會溢位 int32。
 */
typedef struct { int16_t x[FILTER_TAPS]; } fir_sym_t;

static fir_sym_t fir_sym[FILTER_CHANNELS];

static inline int16_t fir_sym_step(fir_sym_t *f, int16_t in)
{
    int16_t *x = f->x;
    x[7] = x[6]; x[6] = x[5]; x[5] = x[4]; x[4] = x[3];
    x[3] = x[2]; x[2] = x[1]; x[1] = x[0]; x[0] = in;

    int32_t acc = (int32_t)coef_q15[0] * (x[0] + x[7])
                + (int32_t)coef_q15[1] * (x[1] + x[6])
                + (int32_t)coef_q15[2] * (x[2] + x[5])
                + (int32_t)coef_q15[3] * (x[3] + x[4]);
    return (int16_t)((acc + (1 << 14)) >> 15);      /* 四捨五入 */
}

void filter_init(void)
{
    for (int i = 0; i < FILTER_CHANNELS; i++)
        for (int k = 0; k < FILTER_TAPS; k++)
            fir_sym[i].x[k] = 0;
}

void filter_process(const int16_t in[FILTER_CHANNELS], int16_t out[FILTER_CHANNELS])
{
    for (int i = 0; i < FILTER_CHANNELS; i++)
        out[i] = fir_sym_step(&fir_sym[i], in[i]);
}

/* ---------------- 定點 vs 浮點 ---------------- */
#define BENCH_ITERS 2000

/* 對照組：跟 fir_sym_step 完全相同的寫法（對稱、inline、一次一筆），只是改用 float，
 * 用來回答「Cortex-M4F 有 FPU，手寫浮點會不會比整數快」。
 * 輸入是感測器的 int16（轉成 float 是實際使用時躲不掉的成本），輸出直接留 float。 */
typedef struct { float x[FILTER_TAPS]; } fir_symf_t;

static inline float fir_symf_step(fir_symf_t *f, const float *c, float in)
{
    float *x = f->x;
    x[7] = x[6]; x[6] = x[5]; x[5] = x[4]; x[4] = x[3];
    x[3] = x[2]; x[2] = x[1]; x[1] = x[0]; x[0] = in;
    return c[0] * (x[0] + x[7]) + c[1] * (x[1] + x[6])
         + c[2] * (x[2] + x[5]) + c[3] * (x[3] + x[4]);
}

void filter_benchmark(uint32_t *sym_ns, uint32_t *symf_ns, uint32_t *q15_ns, uint32_t *f32_ns)
{
    static fir_sym_t bs[FILTER_CHANNELS];
    static fir_symf_t bsf[FILTER_CHANNELS];
    static arm_fir_instance_q15 bq[FILTER_CHANNELS];
    static q15_t sq[FILTER_CHANNELS][FILTER_TAPS + 4];
    static arm_fir_instance_f32 bf[FILTER_CHANNELS];
    static float32_t sf[FILTER_CHANNELS][FILTER_TAPS + 4];
    static float32_t coef_f32[FILTER_TAPS];

    for (int i = 0; i < FILTER_TAPS; i++)
        coef_f32[i] = (float32_t)coef_q15[i] / 32768.0f;
    for (int i = 0; i < FILTER_CHANNELS; i++) {
        arm_fir_init_q15(&bq[i], FILTER_TAPS, coef_q15, sq[i], 1);
        arm_fir_init_f32(&bf[i], FILTER_TAPS, coef_f32, sf[i], 1);
    }

    volatile int32_t sink_q = 0;
    volatile float32_t sink_f = 0.0f;

    /* 手寫對稱 Q15 */
    uint32_t ts = micros();
    for (int n = 0; n < BENCH_ITERS; n++) {
        for (int i = 0; i < FILTER_CHANNELS; i++) {
            int16_t x = (int16_t)((n * 37 + i * 1000) & 0x3FFF);
            sink_q += fir_sym_step(&bs[i], x);
        }
    }

    /* 手寫對稱 float（對照組） */
    uint32_t ta = micros();
    for (int n = 0; n < BENCH_ITERS; n++) {
        for (int i = 0; i < FILTER_CHANNELS; i++) {
            float x = (float)(int16_t)((n * 37 + i * 1000) & 0x3FFF);
            sink_f += fir_symf_step(&bsf[i], coef_f32, x);
        }
    }

    /* CMSIS-DSP Q15：輸入 int16，直接濾波 */
    uint32_t t0 = micros();
    for (int n = 0; n < BENCH_ITERS; n++) {
        for (int i = 0; i < FILTER_CHANNELS; i++) {
            q15_t x = (q15_t)((n * 37 + i * 1000) & 0x3FFF), y;
            arm_fir_q15(&bq[i], &x, &y, 1);
            sink_q += y;
        }
    }
    uint32_t t1 = micros();

    /* CMSIS-DSP 浮點：int16 -> float -> 濾波（實際使用時還得再轉回來） */
    for (int n = 0; n < BENCH_ITERS; n++) {
        for (int i = 0; i < FILTER_CHANNELS; i++) {
            float32_t x = (float32_t)((n * 37 + i * 1000) & 0x3FFF), y;
            arm_fir_f32(&bf[i], &x, &y, 1);
            sink_f += y;
        }
    }
    uint32_t t2 = micros();

    *sym_ns  = (uint32_t)(((uint64_t)(ta - ts) * 1000u) / BENCH_ITERS);
    *symf_ns = (uint32_t)(((uint64_t)(t0 - ta) * 1000u) / BENCH_ITERS);
    *q15_ns = (uint32_t)(((uint64_t)(t1 - t0) * 1000u) / BENCH_ITERS);
    *f32_ns = (uint32_t)(((uint64_t)(t2 - t1) * 1000u) / BENCH_ITERS);
}

/* ---------------- 補充量測 ----------------
 * 1. direct：不利用對稱、直接 8 次乘加的整數 FIR —— 看「對稱省一半乘法」在 M4 上實際省多少
 *    （M4 的 32 位元乘法與乘加 MLA 都是單一週期，跟加法一樣快）。
 * 2. 管線：每來一筆資料，DSP 執行緒實際要做的「濾波 → 存一份給 DTW（int16）→ 轉成物理單位（float）」，
 *    比較「整數 FIR」與「浮點 FIR」兩種接法的總成本。DTW 本身兩種都一樣用 int8，不在這裡量。 */
static inline int16_t fir_direct_step(fir_sym_t *f, int16_t in)
{
    int16_t *x = f->x;
    x[7] = x[6]; x[6] = x[5]; x[5] = x[4]; x[4] = x[3];
    x[3] = x[2]; x[2] = x[1]; x[1] = x[0]; x[0] = in;
    int32_t acc = 0;
    for (int k = 0; k < FILTER_TAPS; k++)
        acc += (int32_t)coef_q15[k] * x[k];
    return (int16_t)((acc + (1 << 14)) >> 15);
}

static inline int16_t f2i16(float v)
{
    return (int16_t)(int32_t)(v + (v >= 0.0f ? 0.5f : -0.5f));
}

#define RING_LEN 64
void filter_benchmark_extra(uint32_t *direct_ns, uint32_t *pipe_int_ns, uint32_t *pipe_flt_ns,
                            uint32_t *pipe_ff_ns)
{
    static fir_sym_t  bd[FILTER_CHANNELS], pa[FILTER_CHANNELS];
    static fir_symf_t pb[FILTER_CHANNELS], pc[FILTER_CHANNELS];
    static int16_t ring_a[RING_LEN][3], ring_b[RING_LEN][3];
    static float   ring_c[RING_LEN][3];
    static float coef_f[FILTER_TAPS];
    for (int i = 0; i < FILTER_TAPS; i++)
        coef_f[i] = (float)coef_q15[i] / 32768.0f;

    volatile int32_t sink_q = 0;
    volatile float sink_f = 0.0f;
    const float G = IMU_GYRO_DPS_PER_LSB, A = IMU_ACC_G_PER_LSB;

    /* 1. 直接型整數 FIR */
    uint32_t t0 = micros();
    for (int n = 0; n < BENCH_ITERS; n++)
        for (int i = 0; i < FILTER_CHANNELS; i++)
            sink_q += fir_direct_step(&bd[i], (int16_t)((n * 37 + i * 1000) & 0x3FFF));

    /* 2a. 管線：整數 FIR（目前韌體的做法） */
    uint32_t t1 = micros();
    for (int n = 0; n < BENCH_ITERS; n++) {
        int16_t f[FILTER_CHANNELS];
        for (int i = 0; i < FILTER_CHANNELS; i++)
            f[i] = fir_sym_step(&pa[i], (int16_t)((n * 37 + i * 1000) & 0x3FFF));
        int p = n & (RING_LEN - 1);
        ring_a[p][0] = f[0]; ring_a[p][1] = f[1]; ring_a[p][2] = f[2];
        sink_f += f[0] * G + f[1] * G + f[2] * G + f[3] * A + f[4] * A + f[5] * A;
    }

    /* 2b. 管線：浮點 FIR，DTW 的緩衝區仍存 int16（要從 float 轉回去） */
    uint32_t t2 = micros();
    for (int n = 0; n < BENCH_ITERS; n++) {
        float f[FILTER_CHANNELS];
        for (int i = 0; i < FILTER_CHANNELS; i++)
            f[i] = fir_symf_step(&pb[i], coef_f, (float)(int16_t)((n * 37 + i * 1000) & 0x3FFF));
        int p = n & (RING_LEN - 1);
        ring_b[p][0] = f2i16(f[0]); ring_b[p][1] = f2i16(f[1]); ring_b[p][2] = f2i16(f[2]);
        sink_f += f[0] * G + f[1] * G + f[2] * G + f[3] * A + f[4] * A + f[5] * A;
    }
    uint32_t t3 = micros();

    /* 2c. 管線：浮點 FIR，DTW 的緩衝區也存 float（「浮點＋浮點」用，不必轉回 int16） */
    for (int n = 0; n < BENCH_ITERS; n++) {
        float f[FILTER_CHANNELS];
        for (int i = 0; i < FILTER_CHANNELS; i++)
            f[i] = fir_symf_step(&pc[i], coef_f, (float)(int16_t)((n * 37 + i * 1000) & 0x3FFF));
        int p = n & (RING_LEN - 1);
        ring_c[p][0] = f[0]; ring_c[p][1] = f[1]; ring_c[p][2] = f[2];
        sink_f += f[0] * G + f[1] * G + f[2] * G + f[3] * A + f[4] * A + f[5] * A;
    }
    uint32_t t4 = micros();
    sink_q += ring_a[5][0] + ring_b[5][0];
    sink_f += ring_c[5][0];

    *direct_ns   = (uint32_t)(((uint64_t)(t1 - t0) * 1000u) / BENCH_ITERS);
    *pipe_int_ns = (uint32_t)(((uint64_t)(t2 - t1) * 1000u) / BENCH_ITERS);
    *pipe_flt_ns = (uint32_t)(((uint64_t)(t3 - t2) * 1000u) / BENCH_ITERS);
    *pipe_ff_ns  = (uint32_t)(((uint64_t)(t4 - t3) * 1000u) / BENCH_ITERS);
}
