/* 六軸濾波的幾種寫法。輸入輸出跟韌體的 filter_process() 一樣，方便直接比 */
#include <stdint.h>
#include "stm32l4xx.h"
#include "arm_math.h"
#include "bench.h"
#define N 6
#define T 8
static const q15_t C[T] = {149, 1315, 5300, 9620, 9620, 5300, 1315, 149};
static float CF[T];
typedef void (*fq_t)(const arm_fir_instance_q15 *, const q15_t *, q15_t *, uint32_t);
typedef void (*ff_t)(const arm_fir_instance_f32 *, const float *, float *, uint32_t);

static arm_fir_instance_q15 iq[N]; static q15_t sq[N][T + 4];
static arm_fir_instance_f32 ie[N]; static float sf[N][T + 4];
static int16_t xd[N][T], xs[N][T]; static float xf[N][T];
static q15_t ring[N][2 * T], ring2[N][2 * T]; static float ringf[N][2 * T];
static unsigned p1, p2, p3;

void var_init(void)
{
    for (int i = 0; i < T; i++) CF[i] = C[i] / 32768.0f;
    for (int i = 0; i < N; i++) {
        iq[i] = (arm_fir_instance_q15){ .numTaps = T, .pState = sq[i], .pCoeffs = C };
        ie[i] = (arm_fir_instance_f32){ .numTaps = T, .pState = sf[i], .pCoeffs = CF };
    }
}
NOINLINE void v_empty(const int16_t *in, int16_t *out) { __asm volatile("" :: "r"(in), "r"(out) : "memory"); }
NOINLINE void v_lib_q15(const int16_t *in, int16_t *out)
{ for (int i = 0; i < N; i++) ((fq_t)A_arm_fir_q15)(&iq[i], &in[i], &out[i], 1); }
NOINLINE void v_lib_f32(const int16_t *in, int16_t *out)
{ float *o = (float *)out; for (int i = 0; i < N; i++) { float x = in[i]; ((ff_t)A_arm_fir_f32)(&ie[i], &x, &o[i], 1); } }
static inline void push(int16_t *x, int16_t v)
{ x[7]=x[6]; x[6]=x[5]; x[5]=x[4]; x[4]=x[3]; x[3]=x[2]; x[2]=x[1]; x[1]=x[0]; x[0]=v; }
NOINLINE void v_direct(const int16_t *in, int16_t *out)
{ for (int i = 0; i < N; i++) { int16_t *x = xd[i]; push(x, in[i]); int32_t a = 0;
    for (int k = 0; k < T; k++) a += (int32_t)C[k] * x[k]; out[i] = (int16_t)((a + (1 << 14)) >> 15); } }
NOINLINE void v_sym(const int16_t *in, int16_t *out)
{ for (int i = 0; i < N; i++) { int16_t *x = xs[i]; push(x, in[i]);
    int32_t a = (int32_t)C[0]*(x[0]+x[7]) + (int32_t)C[1]*(x[1]+x[6]) + (int32_t)C[2]*(x[2]+x[5]) + (int32_t)C[3]*(x[3]+x[4]);
    out[i] = (int16_t)((a + (1 << 14)) >> 15); } }
NOINLINE void v_symf(const int16_t *in, int16_t *out)
{ float *o = (float *)out; const float *c = CF;
  for (int i = 0; i < N; i++) { float *x = xf[i];
    x[7]=x[6]; x[6]=x[5]; x[5]=x[4]; x[4]=x[3]; x[3]=x[2]; x[2]=x[1]; x[1]=x[0]; x[0]=in[i];
    o[i] = c[0]*(x[0]+x[7]) + c[1]*(x[1]+x[6]) + c[2]*(x[2]+x[5]) + c[3]*(x[3]+x[4]); } }
/* 寫兩份的環狀緩衝區：不用搬資料，任何時候都有一段連續的 8 筆 */
NOINLINE void v_ring(const int16_t *in, int16_t *out)
{ unsigned p = p1 = (p1 - 1u) & 7u;
  for (int i = 0; i < N; i++) { q15_t *x = &ring[i][p]; x[0] = x[8] = in[i];
    int32_t a = (int32_t)C[0]*(x[0]+x[7]) + (int32_t)C[1]*(x[1]+x[6]) + (int32_t)C[2]*(x[2]+x[5]) + (int32_t)C[3]*(x[3]+x[4]);
    out[i] = (int16_t)((a + (1 << 14)) >> 15); } }
/* 同一個緩衝區，乘加改用 SMLAD：一個指令做兩次 16 位元乘加 */
NOINLINE void v_simd(const int16_t *in, int16_t *out)
{ unsigned p = p2 = (p2 - 1u) & 7u;
  const uint32_t c01 = PACK(149, 1315), c23 = PACK(5300, 9620), c45 = PACK(9620, 5300), c67 = PACK(1315, 149);
  for (int i = 0; i < N; i++) { q15_t *x = &ring2[i][p]; x[0] = x[8] = in[i];
    uint32_t a = __SMLAD(c01, __UNALIGNED_UINT32_READ(x), 1u << 14);
    a = __SMLAD(c23, __UNALIGNED_UINT32_READ(x + 2), a);
    a = __SMLAD(c45, __UNALIGNED_UINT32_READ(x + 4), a);
    a = __SMLAD(c67, __UNALIGNED_UINT32_READ(x + 6), a);
    out[i] = (int16_t)((int32_t)a >> 15); } }
NOINLINE void v_ringf(const int16_t *in, int16_t *out)
{ unsigned p = p3 = (p3 - 1u) & 7u; float *o = (float *)out; const float *c = CF;
  for (int i = 0; i < N; i++) { float *x = &ringf[i][p]; x[0] = x[8] = in[i];
    o[i] = c[0]*(x[0]+x[7]) + c[1]*(x[1]+x[6]) + c[2]*(x[2]+x[5]) + c[3]*(x[3]+x[4]); } }
