/*
 * dsp.h - 訊號處理模組（純 C，不依賴 HAL / RTOS，可在 PC 上單元測試）
 *
 *   陀螺儀零偏追蹤 (drift elimination) ── 靜止時自動校正
 *   Mahony 互補濾波 (姿態融合)          ── 輸出四元數
 *   CUSUM 變化偵測 + 峰值狀態機         ── 輸出揮拍事件
 *
 * （雜訊抑制的 Q15 定點 FIR 低通在 filter.c，用 CMSIS-DSP 實作）
 */
#ifndef DSP_H
#define DSP_H

#include <stdint.h>

typedef struct { float x, y, z; } vec3_t;
typedef struct { float w, x, y, z; } quat_t;

float  vec3_norm(vec3_t v);
vec3_t quat_rotate(quat_t q, vec3_t v);      /* 機體座標 -> 世界座標 */

/* ---------- 陀螺儀零偏追蹤 ----------
 * 每個視窗 (BIAS_WINDOW 筆) 檢查是否「靜止」：
 * 三軸角速度的 max-min 都小於門檻，且加速度大小變化很小。
 * 靜止的話就把該視窗平均值當成新的零偏。 */
#define BIAS_WINDOW          208      /* 筆數，208Hz 下 = 1 秒 */
#define BIAS_GYRO_RANGE_DPS  2.0f
#define BIAS_ACC_RANGE_G     0.03f

typedef struct {
    vec3_t bias;        /* 目前零偏 (dps) */
    int    calibrated;  /* 是否至少校正成功過一次 */
    int    n;
    vec3_t sum, gmin, gmax;
    float  amin, amax;
} bias_t;

void bias_init(bias_t *b);
/* 回傳 1 表示這一筆剛好完成一次零偏更新 */
int  bias_update(bias_t *b, vec3_t gyro_raw_dps, float acc_mag_g);

/* ---------- Mahony 姿態融合 (6 軸) ----------
 * 陀螺儀積分得到姿態，再用加速度量到的重力方向修正漂移。
 * 揮拍時加速度不等於重力，所以依 |a| 偏離 1g 的程度降低修正權重。 */
#define AHRS_KP              1.5f
#define AHRS_ACC_TRUST_FULL  0.10f   /* | |a|-1 | 小於此值：完全信任加速度 */
#define AHRS_ACC_TRUST_ZERO  0.30f   /* 大於此值：完全不信任 */

typedef struct { quat_t q; int initialised; } ahrs_t;

void ahrs_init(ahrs_t *a);
void ahrs_update(ahrs_t *a, vec3_t gyro_dps, vec3_t acc_g, float dt);

/* ---------- 揮拍偵測：CUSUM + 峰值狀態機 ----------
 *
 * 訊號 x[n] = 低通後的角速度大小 (dps)。
 * 假設 H0（沒揮拍）x ~ N(mu0, sigma^2)，H1（揮拍中）x ~ N(mu1, sigma^2)，
 * 瞬時對數概似比：
 *     s[n] = ln p(x|H1)/p(x|H0) = (mu1-mu0)/sigma^2 * (x[n] - (mu0+mu1)/2)
 * 遞迴式 CUSUM 決策函數：
 *     G[n] = max(0, G[n-1] + s[n])，G[n] > h 時判定「揮拍開始」。
 * 比單一門檻更能抵抗單筆突波，又能快速反應持續的大角速度。
 *
 *   IDLE --(G>h)--> RISING --(過峰值，夠強)-------------> 發出事件 --> COOLDOWN --(回到靜止)--> IDLE
 *                      |                                      ^             |
 *                      +--(過峰值，但不強)--> HOLD --(等一下)--+             +--(更強或反向的動作)--> RISING
 *                                              |
 *                                              +--(馬上出現更強的動作：剛才只是引拍)--> RISING
 *
 * 為什麼要 HOLD：實測真人揮拍時，真正用力的那一下之前 0.04~0.16 秒常有一個比較弱的峰值
 * （引拍，或是手臂先動、手腕後甩）。如果弱的那個一過峰值就送出，遊戲會拿它去擊球，
 * 真正的揮拍反而沒作用。所以弱的峰值先保留一下，緊接著出現更強的就只送強的那一個。
 * 強的峰值不用等，延遲不變；弱的會晚 SWING_HOLD_MS 送出，事件裡附上 age_ms 讓 PC 把時間推回去。
 */
#define CUSUM_MU0_DPS        60.0f
#define CUSUM_MU1_DPS        350.0f
#define CUSUM_SIGMA_DPS      100.0f
#define CUSUM_H              5.0f
#define CUSUM_G_MAX          50.0f    /* 上限，方便畫圖也避免無限累積 */

#define SWING_HIT_DPS        350.0f   /* 峰值至少要這麼大才算揮拍（輕揮也算） */
#define SWING_END_DPS        120.0f   /* 回到靜止 */
#define SWING_SAT_DPS        1900.0f  /* 接近感測器飽和 (2000dps) 直接觸發 */
#define SWING_PEAK_DROP      0.90f    /* 掉到峰值的 90% 視為已過峰值 */
#define SWING_MAX_RISE_MS    150      /* 超過門檻後這麼久還沒過峰值就強制觸發，避免延遲 */
#define SWING_COOLDOWN_MS    300
#define SWING_STRONG_DPS     750.0f   /* 峰值超過這個值就一定是真正的揮拍，立刻送出 */
#define SWING_HOLD_MS        120      /* 比較弱的峰值先保留這麼久，看後面有沒有更強的 */
#define SWING_UPGRADE_RATIO  1.3f     /* 保留期間角速度超過弱峰值的 1.3 倍：改追蹤新的這一下 */
#define SWING_REVERSAL_COS   (-0.3f)  /* 冷卻中出現轉動方向相反的動作（引拍之後的正式揮拍）也重新偵測 */
#define SWING_FILTER_DELAY_MS 17      /* FIR 低通的群延遲 (3.5 筆)：濾波後的峰值比實際晚這麼久 */
#define SWING_Q_HISTORY      5        /* 內插 3、4 筆之前的四元數，對齊 3.5 筆的群延遲 */

/* 門檻調低後要避免把「收拍 / 回位」當成另一次揮拍：
 * 剛揮完的 SWING_REFRACTORY_MS 內，門檻暫時拉高到上次峰值的一半，再線性降回 SWING_HIT_DPS。
 * 反過來，如果冷卻中出現比上次強很多的動作（先引拍再真正揮拍），就立刻重新開始偵測。 */
#define SWING_REFRACTORY_MS    700
#define SWING_REFRACTORY_RATIO 0.5f
#define SWING_RETRIGGER_RATIO  1.5f

/* A slow return to the starting pose can peak well after cooldown.
 * Compare both peaks in the sensor frame, before updating the last hit. */
#define SWING_RETURN_MS        900u
#define SWING_RETURN_MIN_DPS   1000.0f
#define SWING_RETURN_RATIO     0.65f
#define SWING_RETURN_COS       (-0.90f)
#define SWING_SLOW_RETURN_MS   950u
#define SWING_SLOW_RETURN_COS  (-0.50f)
#define SWING_LATE_RETURN_MS   1500u
#define SWING_LOOKBACK         21u  /* 101 ms at 208 Hz */

typedef struct {
    float    peak_dps;   /* 峰值角速度 */
    vec3_t   w_world;    /* 峰值時的角速度向量（世界座標, dps） */
    quat_t   q;          /* 峰值時的姿態 */
    float    acc_peak_g; /* 揮拍過程中的最大加速度 */
    uint16_t age_ms;     /* 事件送出時，實際的峰值已經過了多久 */
} swing_event_t;

/* swing_update() 的回傳值（可以同時成立） */
#define SWING_EVENT      1   /* out 有效：這是一次揮拍 */
#define SWING_CANDIDATE  2   /* 剛偵測到一個峰值（DTW 要在這一刻擷取波形） */

typedef struct {
    int      state;
    float    cusum;              /* G[n] */
    float    mag_dps;            /* x[n]，供外部顯示 */
    uint32_t t_start;            /* CUSUM 判定開始的時間 */
    uint32_t t_cross;            /* 峰值第一次超過門檻的時間 */
    uint32_t t_hit;              /* 上次送出事件的時間 */
    uint32_t last_peak_ms;       /* 上次送出事件的峰值時間，不含確認延遲 */
    int      crossed;
    float    last_peak;          /* 上次事件的峰值，用來算動態門檻 */
    uint32_t t_peak, t_hold;     /* 目前這個峰值發生的時間、開始保留的時間 */
    vec3_t   w_body, last_w_body;/* 峰值時的角速度（板子座標）：目前這個、上次事件的 */
    quat_t   q_hist[SWING_Q_HISTORY];
    unsigned after_peak;         /* 目前取樣落後濾波峰值幾筆，供 DTW 擷取使用 */
    uint32_t wake_start, quiet_since;
    int waking, quiet, pickup_peak;
    uint16_t recent_speed[SWING_LOOKBACK], pre_peak_dps;
    unsigned speed_pos;
    int      q_pos;
    swing_event_t cur;
} swing_t;

void swing_init(swing_t *s);
void swing_resume(swing_t *s, uint32_t t_ms);
int swing_is_return(const swing_t *s);
/* gyro_f：低通後、已扣零偏的角速度。回傳 SWING_EVENT / SWING_CANDIDATE 的組合，0 表示沒事。 */
int  swing_update(swing_t *s, vec3_t gyro_f_dps, float acc_mag_g,
                  const ahrs_t *ahrs, uint32_t t_ms, swing_event_t *out);

#endif
