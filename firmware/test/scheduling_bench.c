/* Test-image-only USB k benchmark. TIM2 measures elapsed time with the RTOS running. */
#include "app.h"
#include "arm_math.h"
#include "filter.h"
#include "uart.h"
#include <stdio.h>

enum { FRAMES = 2048, CHUNK = 64, READS = 4096 };
static q15_t input[FILTER_CHANNELS][CHUNK];
static q15_t output[2][FILTER_CHANNELS][CHUNK];
static arm_fir_instance_q15 fir[2][FILTER_CHANNELS];
/* CMSIS requires numTaps + blockSize state slots for this Cortex-M build. */
static q15_t state[2][FILTER_CHANNELS][FILTER_TAPS + 4];
static volatile unsigned sink;

static uint32_t measure_reads(int locked)
{
    unsigned sum = 0;
    uint32_t start = micros();
    if (locked) {
        for (unsigned i = 0; i < READS; ++i) sum += app_state_get().calibrated;
    } else {
        for (unsigned i = 0; i < READS; ++i) sum += app_raw_mode();
    }
    uint32_t elapsed = micros() - start;
    sink = sum;
    return elapsed;
}

static uint32_t filter_chunk(unsigned which, unsigned block)
{
    uint32_t start = micros();
    for (unsigned i = 0; i < CHUNK; i += block)
        for (unsigned a = 0; a < FILTER_CHANNELS; ++a)
            arm_fir_q15(&fir[which][a], &input[a][i], &output[which][a][i], block);
    return micros() - start;
}

void scheduling_bench(void)
{
    /* Fixed test input. Uses the same eight coefficients as the production low-pass. */
    static const q15_t coef[FILTER_TAPS] = {149,1315,5300,9620,9620,5300,1315,149};
    uint32_t rng = 419, elapsed[2] = {0}, mismatches = 0;
    static unsigned reverse;
    uint32_t reads[2];
    for (unsigned step = 0; step < 2; ++step) {
        unsigned which = (reverse + step) % 2;
        reads[which] = measure_reads(which == 0);
    }
    for (unsigned a = 0; a < FILTER_CHANNELS; ++a) {
        arm_fir_init_q15(&fir[0][a], FILTER_TAPS, coef, state[0][a], 1);
        arm_fir_init_q15(&fir[1][a], FILTER_TAPS, coef, state[1][a], 4);
    }
    for (unsigned n = 0; n < FRAMES; n += CHUNK) {
        for (unsigned a = 0; a < FILTER_CHANNELS; ++a) {
            for (unsigned i = 0; i < CHUNK; ++i) {
                rng = rng * 1664525u + 1013904223u;
                input[a][i] = (int32_t)(rng >> 16) - 32768;
            }
        }
        for (unsigned step = 0; step < 2; ++step) {
            unsigned which = (reverse + step + n / CHUNK) % 2;
            elapsed[which] += filter_chunk(which, which ? 4 : 1);
        }
        for (unsigned a = 0; a < FILTER_CHANNELS; ++a)
            for (unsigned i = 0; i < CHUNK; ++i)
                mismatches += output[0][a][i] != output[1][a][i];
    }
    reverse ^= 1u;
    char line[96];
    int n = snprintf(line, sizeof line, "K,%u,%lu,%lu,%u,%lu,%lu,%lu\n",
        READS, (unsigned long)reads[0], (unsigned long)reads[1], FRAMES,
        (unsigned long)elapsed[0], (unsigned long)elapsed[1], (unsigned long)mismatches);
    uart_write(line, (unsigned)n, 0);
}
