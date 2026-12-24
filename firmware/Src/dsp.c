/* dsp.c - 訊號處理模組實作，說明見 dsp.h */
#include "dsp.h"
#include <math.h>

#define DEG2RAD 0.017453292519943295f

float vec3_norm(vec3_t v)
{
    return sqrtf(v.x * v.x + v.y * v.y + v.z * v.z);
}

/* v' = q * v * q^-1 */
vec3_t quat_rotate(quat_t q, vec3_t v)
{
    float tx = 2.0f * (q.y * v.z - q.z * v.y);
    float ty = 2.0f * (q.z * v.x - q.x * v.z);
    float tz = 2.0f * (q.x * v.y - q.y * v.x);
    vec3_t r;
    r.x = v.x + q.w * tx + (q.y * tz - q.z * ty);
    r.y = v.y + q.w * ty + (q.z * tx - q.x * tz);
    r.z = v.z + q.w * tz + (q.x * ty - q.y * tx);
    return r;
}

/* ---------------- 陀螺儀零偏追蹤 ---------------- */
static void bias_window_reset(bias_t *b)
{
    b->n = 0;
    b->sum.x = b->sum.y = b->sum.z = 0.0f;
}

void bias_init(bias_t *b)
{
    b->bias.x = b->bias.y = b->bias.z = 0.0f;
    b->calibrated = 0;
    bias_window_reset(b);
}

int bias_update(bias_t *b, vec3_t g, float amag)
{
    if (b->n == 0) {
        b->gmin = b->gmax = g;
        b->amin = b->amax = amag;
    } else {
        if (g.x < b->gmin.x) b->gmin.x = g.x;
        if (g.x > b->gmax.x) b->gmax.x = g.x;
        if (g.y < b->gmin.y) b->gmin.y = g.y;
        if (g.y > b->gmax.y) b->gmax.y = g.y;
        if (g.z < b->gmin.z) b->gmin.z = g.z;
        if (g.z > b->gmax.z) b->gmax.z = g.z;
        if (amag < b->amin) b->amin = amag;
        if (amag > b->amax) b->amax = amag;
    }
    b->sum.x += g.x;
    b->sum.y += g.y;
    b->sum.z += g.z;
    b->n++;

    if (b->n < BIAS_WINDOW)
        return 0;

    int still = (b->gmax.x - b->gmin.x) < BIAS_GYRO_RANGE_DPS &&
                (b->gmax.y - b->gmin.y) < BIAS_GYRO_RANGE_DPS &&
                (b->gmax.z - b->gmin.z) < BIAS_GYRO_RANGE_DPS &&
                (b->amax - b->amin) < BIAS_ACC_RANGE_G &&
                b->amin > 0.90f && b->amax < 1.10f &&
                vec3_norm(b->sum) < 12.0f * b->n;
    if (still) {
        float inv = 1.0f / (float)b->n;
        b->bias.x = b->sum.x * inv;
        b->bias.y = b->sum.y * inv;
        b->bias.z = b->sum.z * inv;
        b->calibrated = 1;
    }
    bias_window_reset(b);
    return still;
}

/* ---------------- Mahony 姿態融合 ---------------- */
void ahrs_init(ahrs_t *a)
{
    a->q.w = 1.0f;
    a->q.x = a->q.y = a->q.z = 0.0f;
    a->initialised = 0;
}

/* 用重力方向直接算出初始姿態（yaw 設為 0），省去收斂時間 */
static void ahrs_set_from_gravity(ahrs_t *a, vec3_t acc)
{
    float n = vec3_norm(acc);
    if (n < 0.5f)
        return;
    float ax = acc.x / n, ay = acc.y / n, az = acc.z / n;
    /* 找一個把機體座標的 acc 方向轉到世界 +Z 的最短旋轉 */
    float w = 1.0f + az;
    quat_t q;
    if (w < 1e-4f) {             /* 幾乎完全倒置 */
        q.w = 0.0f; q.x = 1.0f; q.y = 0.0f; q.z = 0.0f;
    } else {
        q.w = w; q.x = ay; q.y = -ax; q.z = 0.0f;
        float qn = sqrtf(q.w * q.w + q.x * q.x + q.y * q.y);
        q.w /= qn; q.x /= qn; q.y /= qn;
    }
    a->q = q;
    a->initialised = 1;
}

void ahrs_update(ahrs_t *a, vec3_t gyro_dps, vec3_t acc, float dt)
{
    if (!a->initialised) {
        ahrs_set_from_gravity(a, acc);
        return;
    }

    float gx = gyro_dps.x * DEG2RAD;
    float gy = gyro_dps.y * DEG2RAD;
    float gz = gyro_dps.z * DEG2RAD;
    quat_t q = a->q;

    float an = vec3_norm(acc);
    float dev = fabsf(an - 1.0f);
    float trust;
    if (dev <= AHRS_ACC_TRUST_FULL)      trust = 1.0f;
    else if (dev >= AHRS_ACC_TRUST_ZERO) trust = 0.0f;
    else trust = (AHRS_ACC_TRUST_ZERO - dev) / (AHRS_ACC_TRUST_ZERO - AHRS_ACC_TRUST_FULL);

    if (trust > 0.0f && an > 0.01f) {
        float ax = acc.x / an, ay = acc.y / an, az = acc.z / an;
        /* 依目前姿態推算的重力方向（機體座標） */
        float vx = 2.0f * (q.x * q.z - q.w * q.y);
        float vy = 2.0f * (q.w * q.x + q.y * q.z);
        float vz = q.w * q.w - q.x * q.x - q.y * q.y + q.z * q.z;
        /* 誤差 = 量測重力 x 推算重力 */
        float ex = ay * vz - az * vy;
        float ey = az * vx - ax * vz;
        float ez = ax * vy - ay * vx;
        float k = AHRS_KP * trust;
        gx += k * ex;
        gy += k * ey;
        gz += k * ez;
    }

    /* q_dot = 0.5 * q (x) (0, g) */
    float hdt = 0.5f * dt;
    quat_t n;
    n.w = q.w + (-q.x * gx - q.y * gy - q.z * gz) * hdt;
    n.x = q.x + ( q.w * gx + q.y * gz - q.z * gy) * hdt;
    n.y = q.y + ( q.w * gy - q.x * gz + q.z * gx) * hdt;
    n.z = q.z + ( q.w * gz + q.x * gy - q.y * gx) * hdt;
    float qn = sqrtf(n.w * n.w + n.x * n.x + n.y * n.y + n.z * n.z);
    n.w /= qn; n.x /= qn; n.y /= qn; n.z /= qn;
    a->q = n;
}

/* ---------------- 揮拍偵測：CUSUM + 峰值狀態機 ---------------- */
enum { SW_IDLE = 0, SW_RISING, SW_HOLD, SW_COOLDOWN };

void swing_init(swing_t *s)
{
    static const quat_t identity = { 1.0f, 0.0f, 0.0f, 0.0f };
    static const vec3_t zero = { 0.0f, 0.0f, 0.0f };

    s->state = SW_IDLE;
    s->cusum = 0.0f;
    s->mag_dps = 0.0f;
    s->t_start = s->t_cross = s->t_hit = s->t_peak = s->t_hold = 0;
    s->crossed = 0;
    s->last_peak = 0.0f;
    s->last_peak_ms = 0;
    s->w_body = s->last_w_body = zero;
    s->after_peak = 0;
    s->waking = s->quiet = s->pickup_peak = 0;
    s->speed_pos = s->pre_peak_dps = 0;
    for (unsigned i = 0; i < SWING_LOOKBACK; ++i) s->recent_speed[i] = 0;
    for (int i = 0; i < SWING_Q_HISTORY; i++)
        s->q_hist[i] = identity;
    s->q_pos = 0;
}

void swing_resume(swing_t *s, uint32_t t_ms)
{
    swing_init(s);
    s->waking = 1;
    s->wake_start = t_ms;
}

/* 動態門檻：平常是 SWING_HIT_DPS，剛揮完時暫時拉高（見 dsp.h） */
static float hit_threshold(const swing_t *s, uint32_t t_ms)
{
    uint32_t el = t_ms - s->t_hit;
    float extra = s->last_peak * SWING_REFRACTORY_RATIO - SWING_HIT_DPS;
    if (extra <= 0.0f || el >= SWING_REFRACTORY_MS)
        return SWING_HIT_DPS;
    return SWING_HIT_DPS + extra * (1.0f - (float)el / (float)SWING_REFRACTORY_MS);
}

static void swing_begin(swing_t *s, uint32_t t_ms)
{
    s->state = SW_RISING;
    s->t_start = t_ms;
    s->crossed = 0;
    s->cur.peak_dps = 0.0f;
    s->cur.acc_peak_g = 0.0f;
}

int swing_is_return(const swing_t *s)
{
    uint32_t gap = s->t_peak - s->last_peak_ms;
    float peak = s->cur.peak_dps;
    if (s->last_peak < SWING_RETURN_MIN_DPS || gap > SWING_LATE_RETURN_MS ||
        peak >= SWING_STRONG_DPS || peak >= SWING_RETURN_RATIO * s->last_peak) return 0;
    vec3_t a = s->w_body, b = s->last_w_body;
    float dot = a.x*b.x + a.y*b.y + a.z*b.z;
    float scale = peak * s->last_peak;
    if (gap <= SWING_RETURN_MS && dot <= SWING_RETURN_COS * scale) return 1;
    if (gap <= SWING_SLOW_RETURN_MS && peak < 0.5f * s->last_peak &&
        dot <= SWING_SLOW_RETURN_COS * scale) return 1;
    /* Long, nearly opposite return. A quick light backhand usually starts
     * from low angular speed, even when the peak itself is quite small. */
    return gap > SWING_SLOW_RETURN_MS && dot <= -0.90f * scale &&
           peak < 0.45f * s->last_peak && s->cur.acc_peak_g < 1.8f &&
           s->pre_peak_dps >= 0.45f * peak;
}

static int swing_emit(swing_t *s, uint32_t t_ms, swing_event_t *out)
{
    /* Decide at peak time. A weak pickup may still be in HOLD when the
     * player becomes stationary. Never record it into a DTW template. */
    if ((s->pickup_peak && s->cur.peak_dps < SWING_STRONG_DPS && s->cur.acc_peak_g < 1.60f) ||
        swing_is_return(s)) {
        s->state = SW_IDLE;
        s->cusum = 0;
        return 0;
    }
    s->waking = 0;
    uint32_t age = t_ms - s->t_peak + SWING_FILTER_DELAY_MS;
    s->cur.age_ms = (uint16_t)(age > 60000u ? 60000u : age);
    *out = s->cur;
    s->state = SW_COOLDOWN;
    s->cusum = 0.0f;
    s->t_hit = t_ms;
    s->last_peak = s->cur.peak_dps;
    s->last_peak_ms = s->t_peak;
    s->last_w_body = s->w_body;
    return SWING_EVENT;
}

int swing_update(swing_t *s, vec3_t gyro, float amag, const ahrs_t *ahrs,
                 uint32_t t_ms, swing_event_t *out)
{
    static const float k = (CUSUM_MU1_DPS - CUSUM_MU0_DPS) /
                           (CUSUM_SIGMA_DPS * CUSUM_SIGMA_DPS);
    static const float mid = 0.5f * (CUSUM_MU0_DPS + CUSUM_MU1_DPS);

    float x = vec3_norm(gyro);
    uint16_t earlier = s->recent_speed[s->speed_pos];
    s->recent_speed[s->speed_pos] = (uint16_t)x;
    s->speed_pos = (s->speed_pos + 1) % SWING_LOOKBACK;
    s->mag_dps = x;
    if (s->waking) {
        if (x > 50.0f || fabsf(amag - 1.0f) > .15f) s->quiet = 0;
        else if (!s->quiet) {
            s->quiet = 1;
            s->quiet_since = t_ms;
        }
        if (t_ms - s->wake_start >= 2500u || (s->quiet && t_ms - s->quiet_since >= 250u))
            s->waking = 0;
    }

    /* At 1500 dps even half a sample is 3.6 degrees. Match the FIR's
     * fractional group delay only when a peak actually changes. */
    s->q_hist[s->q_pos] = ahrs->q;
    s->q_pos = (s->q_pos + 1) % SWING_Q_HISTORY;

    switch (s->state) {
    case SW_COOLDOWN: {
        const vec3_t lw = s->last_w_body;
        float dotp = gyro.x * lw.x + gyro.y * lw.y + gyro.z * lw.z;
        /* 比剛剛那一下強很多，或是轉動方向反過來而且夠大：這才是真正的揮拍，重新偵測 */
        int stronger = x >= SWING_HIT_DPS && x >= s->last_peak * SWING_RETRIGGER_RATIO;
        float reverse_min = hit_threshold(s, t_ms);
        if (s->last_peak >= SWING_STRONG_DPS && t_ms - s->t_hit < SWING_COOLDOWN_MS)
            reverse_min = SWING_RETURN_RATIO * s->last_peak;
        int reversed = x >= reverse_min && dotp < SWING_REVERSAL_COS * x * s->last_peak;
        if (!stronger && !reversed) {
            if (x < SWING_END_DPS && (t_ms - s->t_hit) >= SWING_COOLDOWN_MS)
                s->state = SW_IDLE;
            break;
        }
        swing_begin(s, t_ms);
    }
        /* fall through */
    case SW_HOLD:
        if (s->state == SW_HOLD) {
            if (amag > s->cur.acc_peak_g)
                s->cur.acc_peak_g = amag;
            if (x < s->cur.peak_dps * SWING_UPGRADE_RATIO) {
                if ((t_ms - s->t_hold) >= SWING_HOLD_MS)
                    return swing_emit(s, t_ms, out);     /* 後面沒有更強的：它就是一次（輕的）揮拍 */
                break;
            }
            /* 更強的動作接著來了：剛才保留的只是引拍，丟掉，改追蹤這一下 */
            swing_begin(s, t_ms);
            s->crossed = 1;
            s->t_cross = t_ms;
        }
        /* fall through */
    case SW_RISING:
    case SW_IDLE:
        if (s->state == SW_IDLE) {
            /* G[n] = max(0, G[n-1] + s[n]) */
            float g = s->cusum + k * (x - mid);
            if (g < 0.0f) g = 0.0f;
            if (g > CUSUM_G_MAX) g = CUSUM_G_MAX;
            s->cusum = g;
            if (g <= CUSUM_H)
                break;
            swing_begin(s, t_ms);            /* 偵測到「開始揮拍」，同一筆就開始記錄峰值 */
        }

        if (amag > s->cur.acc_peak_g)
            s->cur.acc_peak_g = amag;
        if (x > s->cur.peak_dps) {
            quat_t a = s->q_hist[s->q_pos], b = s->q_hist[(s->q_pos+1) % SWING_Q_HISTORY];
            float sign = a.w*b.w + a.x*b.x + a.y*b.y + a.z*b.z < 0 ? -1.0f : 1.0f;
            quat_t q_then = {a.w+sign*b.w, a.x+sign*b.x, a.y+sign*b.y, a.z+sign*b.z};
            float scale = 1.0f / sqrtf(q_then.w*q_then.w + q_then.x*q_then.x +
                                       q_then.y*q_then.y + q_then.z*q_then.z);
            q_then.w *= scale; q_then.x *= scale; q_then.y *= scale; q_then.z *= scale;
            s->cur.peak_dps = x;
            s->cur.w_world = quat_rotate(q_then, gyro);
            s->cur.q = q_then;
            s->w_body = gyro;
            s->pickup_peak = s->waking;
            s->pre_peak_dps = earlier;
            s->t_peak = t_ms;
            s->after_peak = 0;
        } else {
            s->after_peak++;
        }
        if (x < SWING_END_DPS && !s->crossed) {
            s->state = SW_IDLE;
            s->cusum = 0.0f;
            break;
        }
        if (s->crossed || s->cur.peak_dps >= hit_threshold(s, t_ms)) {
            if (!s->crossed) {
                s->crossed = 1;
                s->t_cross = t_ms;
            }
            /* 逾時從「超過門檻」起算，不是從 CUSUM 起算：
             * 慢慢舉拍再揮的時候才不會在剛過門檻就提早送出（峰值會被低估）。 */
            int past_peak = x < s->cur.peak_dps * SWING_PEAK_DROP;
            int saturated = x >= SWING_SAT_DPS;
            int too_long  = (t_ms - s->t_cross) >= SWING_MAX_RISE_MS;
            if (past_peak || saturated || too_long) {
                if (saturated || s->cur.peak_dps >= SWING_STRONG_DPS)
                    return swing_emit(s, t_ms, out) | SWING_CANDIDATE;
                s->state = SW_HOLD;          /* 不夠強：先保留，看後面有沒有真正的揮拍 */
                s->t_hold = t_ms;
                return SWING_CANDIDATE;
            }
        }
        break;
    }
    return 0;
}
