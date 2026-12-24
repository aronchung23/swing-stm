/* Run from the repository root. Inputs are bias-corrected, filtered gyro
 * samples in 0.1 dps. This checks event timing only, not shot classification. */
#include "dsp.h"
#include <math.h>
#include <stdio.h>

int main(void)
{
    FILE *fp = fopen("docs/swing-v12-COM5.csv", "r");
    char line[160];
    if (!fp || !fgets(line, sizeof line, fp)) return 2;
    ahrs_t a;
    swing_t s;
    ahrs_init(&a);
    swing_init(&s);
    int total = 0, old = 0, kept = 0, mismatch = 0;
    unsigned prev = 0;
    while (fgets(line, sizeof line, fp)) {
        unsigned tick;
        int x, y, z, original;
        if (sscanf(line, "%u,%d,%d,%d,%d", &tick, &x, &y, &z, &original) != 5 ||
            (prev && (tick <= prev || tick - prev > 6))) return 2;
        prev = tick;
        total++;
        vec3_t g = {x * .1f, y * .1f, z * .1f};
        swing_event_t ev;
        int event = swing_update(&s, g, 1, &a, tick, &ev) & SWING_EVENT;
        old += original != 0;
        if (event) {
            kept++;
            printf("%u ms: %.1f dps (v12 %d)\n", tick, ev.peak_dps, original);
        }
        /* Freeze which peaks the regression fixture must retain. The user's
         * intended swing count was not independently labelled. */
        if (event != (original >= 1000) || (event && fabsf(ev.peak_dps-original)>2))
            mismatch++;
    }
    fclose(fp);
    printf("%d samples, v12=%d, replay=%d, mismatches=%d\n", total, old, kept, mismatch);
    return total != 2725 || old != 12 || kept != 6 || mismatch != 0;
}
