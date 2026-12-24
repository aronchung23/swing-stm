/* 只放在 RAM 的量測程式。關中斷，用 DWT 的週期計數器量「一次呼叫」花幾個週期 */
#include "stm32l4xx.h"
#include "arm_math.h"
#include "bench.h"
#include "dtw.h"
#include "dataset.h"
typedef void (*fir_t)(const int16_t *, int16_t *);
void var_init(void); void dtw_pack(const dtw_seq_t *, uint32_t *); uint32_t dtw_simd(const uint32_t *, const uint32_t *, uint32_t);
void v_empty(const int16_t*,int16_t*), v_lib_q15(const int16_t*,int16_t*), v_lib_f32(const int16_t*,int16_t*), v_direct(const int16_t*,int16_t*),
     v_sym(const int16_t*,int16_t*), v_symf(const int16_t*,int16_t*), v_ring(const int16_t*,int16_t*), v_simd(const int16_t*,int16_t*), v_ringf(const int16_t*,int16_t*);
uint32_t it_dtw_distance(const dtw_seq_t *, const dtw_seq_t *, uint32_t), jp_dtw_distance(const dtw_seq_t *, const dtw_seq_t *, uint32_t);
float it_dtw_distance_f32(const dtw_seq_t *, const dtw_seq_t *), jp_dtw_distance_f32(const dtw_seq_t *, const dtw_seq_t *);
typedef uint32_t (*di_t)(const dtw_seq_t *, const dtw_seq_t *, uint32_t);
typedef float (*df_t)(const dtw_seq_t *, const dtw_seq_t *);
typedef float (*dff_t)(const dtw_seqf_t *, const dtw_seqf_t *);
typedef void (*fq_t)(const arm_fir_instance_q15 *, const q15_t *, q15_t *, uint32_t);
void un_arm_fir_q15(const arm_fir_instance_q15 *, const q15_t *, q15_t *, uint32_t);
float vabs_dtw_i8(const dtw_seq_t *, const dtw_seq_t *), vabs_dtw_f(const dtw_seqf_t *, const dtw_seqf_t *);
#define OUT ((volatile out_t *)OUT_ADDR)
#define CYC (*(volatile uint32_t *)0xE0001004u)
static uint32_t base;
static void put(const char *name, uint32_t first, uint32_t best, uint32_t last, uint32_t ret)
{ volatile row_t *r = &OUT->r[OUT->n]; int i = 0; for (; name[i] && i < 15; i++) r->name[i] = name[i]; r->name[i] = 0;
  r->first = first - base; r->best = best - base; r->last = last - base; r->ret = ret; OUT->n++; }
static void fir(const char *name, uint32_t fn)
{ int16_t in[6]; int16_t out[12]; uint32_t first = 0, best = ~0u, d = 0, sum = 0;
  volatile fir_t f = (fir_t)fn;
  for (int k = 0; k < 40; k++) { for (int i = 0; i < 6; i++) in[i] = (int16_t)((k * 37 + i * 1000) & 0x3FFF);
    fir_t g = f; uint32_t t = CYC; __DSB(); g(in, out); __DSB(); d = CYC - t; if (!k) first = d; if (d < best) best = d; }
  for (int i = 0; i < 6; i++) sum = sum * 31u + (uint16_t)out[i];
  put(name, first, best, d, sum); }
#define DTW(name, T, expr) do { uint32_t first = 0, best = ~0u, d = 0, r = 0; \
  for (int k = 0; k < 6; k++) { uint32_t t = CYC; __DSB(); T v = expr; __DSB(); d = CYC - t; r = (uint32_t)v; if (!k) first = d; if (d < best) best = d; } \
  put(name, first, best, d, r); } while (0)
__attribute__((naked, used, section(".entry"))) void entry(void) { __asm volatile("cpsid i \n b bench_main"); }
__attribute__((used)) void bench_main(void)
{
    extern uint32_t _bss0, _bss1; for (uint32_t *p = &_bss0; p < &_bss1; p++) *p = 0;
    OUT->magic = 0; OUT->n = 0;
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk; DWT->CYCCNT = 0; DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
    var_init();
    fir("empty", (uint32_t)v_empty); base = OUT->r[0].best; OUT->base = base;
    fir("fw filter_proc", A_filter_process);
    fir("lib_q15", (uint32_t)v_lib_q15); fir("lib_f32", (uint32_t)v_lib_f32);
    fir("direct_q15", (uint32_t)v_direct); fir("sym_q15", (uint32_t)v_sym); fir("sym_f32", (uint32_t)v_symf);
    fir("ring_q15", (uint32_t)v_ring); fir("ring_f32", (uint32_t)v_ringf); fir("simd_q15", (uint32_t)v_simd);
    static uint32_t wa[2][DTW_LEN], wb[2][DTW_LEN]; static dtw_seq_t sa[2], sb[2]; static dtw_seqf_t fa[2], fb[2];
    for (int s = 0; s < 2; s++) {                       /* 所有資料都放 SRAM1，跟韌體一樣，不跟程式搶匯流排 */
        for (int i = 0; i < 32; i++) for (int d = 0; d < 3; d++) {
            sa[s].v[i][d] = data_a[s].v[i][d]; sb[s].v[i][d] = data_b[s].v[i][d];
            fa[s].v[i][d] = sa[s].v[i][d]; fb[s].v[i][d] = sb[s].v[i][d]; }
        const dtw_seq_t *a = &sa[s], *b = &sb[s];
        dtw_pack(a, wa[s]); dtw_pack(b, wb[s]);
        DTW("fw dtw int", uint32_t, ((di_t)A_dtw_distance)(a, b, DTW_ABANDONED - 1u));
        DTW("fw dtw f32", float, ((df_t)A_dtw_distance_f32)(a, b));
        DTW("fw dtw ff", float, ((dff_t)A_dtw_distance_ff)(&fa[s], &fb[s]));
        DTW("int no-jump", uint32_t, it_dtw_distance(a, b, DTW_ABANDONED - 1u));
        DTW("int jump", uint32_t, jp_dtw_distance(a, b, DTW_ABANDONED - 1u));
        DTW("f32 no-jump", float, it_dtw_distance_f32(a, b));
        DTW("f32 jump", float, jp_dtw_distance_f32(a, b));
        DTW("f32 vabs i8", float, vabs_dtw_i8(a, b));
        DTW("f32 vabs f", float, vabs_dtw_f(&fa[s], &fb[s]));
        DTW("simd usada8", uint32_t, dtw_simd(wa[s], wb[s], DTW_ABANDONED - 1u));
    }
    /* 函式庫一次餵很多筆：fw = 韌體裡那一份（沒開展開），un = 同一份原始碼開 ARM_MATH_LOOPUNROLL */
    static q15_t st[24], xi[16], yo[16]; static const q15_t cc[8] = {149, 1315, 5300, 9620, 9620, 5300, 1315, 149};
    arm_fir_instance_q15 q = { .numTaps = 8, .pState = st, .pCoeffs = cc };
    for (int i = 0; i < 16; i++) xi[i] = (int16_t)(i * 977);
    static const char *nf[3] = {"fw lib blk1", "fw lib blk4", "fw lib blk16"}, *nu[3] = {"un lib blk1", "un lib blk4", "un lib blk16"};
    for (int z = 0; z < 3; z++) { uint32_t bs = z == 0 ? 1 : z == 1 ? 4 : 16;
        DTW(nf[z], int, (((fq_t)A_arm_fir_q15)(&q, xi, yo, bs), yo[0]));
        DTW(nu[z], int, (un_arm_fir_q15(&q, xi, yo, bs), yo[0])); }
    OUT->magic = 0xB16B00B5u;
    for (;;) __asm volatile("bkpt #0");
}
void *memset(void *d, int c, unsigned n) { uint8_t *p = d; while (n--) *p++ = (uint8_t)c; return d; }
void *jp_memset(void *d, int c, unsigned n) { return memset(d, c, n); }
void *it_memset(void *d, int c, unsigned n) { return memset(d, c, n); }
