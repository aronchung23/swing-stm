/* Replay v18 events, not raw IMU samples. pre_dps is the nearest measured
 * Q speed to 100 ms before the peak, corrected for the FIR group delay. */
#include "dsp.h"
#include <stdio.h>

int main(void)
{
    FILE *fp = fopen("docs/swings-v18.csv", "r");
    char row[200];
    if (!fp || !fgets(row, sizeof row, fp)) return 2;
    swing_t state[2];
    swing_init(state);
    swing_init(state + 1);
    int kept[2] = {0}, total = 0;
    while (fgets(row, sizeof row, fp)) {
        unsigned player, sent, age, offset, prior;
        float peak, x,y,z, w,a,b,c, mg;
        if (sscanf(row, "%u,%u,%u,%f,%f,%f,%f,%f,%f,%f,%f,%f,%u,%u",
                &player,&sent,&age,&peak,&x,&y,&z,&w,&a,&b,&c,&mg,&offset,&prior) != 14 ||
                player < 1 || player > 2 || offset < 90 || offset > 110) return 2;
        swing_t *s = &state[player-1];
        quat_t inv = {w/10000,-a/10000,-b/10000,-c/10000};
        s->w_body = quat_rotate(inv, (vec3_t){x,y,z});
        s->cur.peak_dps = peak;
        s->cur.acc_peak_g = mg/1000;
        s->pre_peak_dps = (uint16_t)prior;
        s->t_peak = sent-age;
        int reject = swing_is_return(s);
        printf("P%u %u ms %.0f dps %s\n", player,s->t_peak,peak,reject?"return":"keep");
        if (reject != (sent == 336615 || sent == 376481)) return 1;
        if (!reject) {
            s->last_peak_ms = s->t_peak;
            s->last_peak = peak;
            s->last_w_body = s->w_body;
            ++kept[player-1];
        }
        ++total;
    }
    fclose(fp);
    printf("v18 events=%d, retained P1=%d P2=%d\n",total,kept[0],kept[1]);
    return total != 9 || kept[0] != 3 || kept[1] != 4;
}
