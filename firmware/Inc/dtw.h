/*
 * dtw.h - 用 DTW (Dynamic Time Warping) 辨識揮拍種類（純 C，不依賴 HAL / RTOS，可在 PC 上單元測試）
 *
 * 每次揮拍取「事件發生前」的一段三軸角速度波形，跟事先錄好的樣板比對，
 * 距離最近的樣板屬於哪一類，這次揮拍就是哪一類（1-NN + DTW 距離，講義的 recognition system）。
 *
 *   原始波形 208 Hz x 64 筆 (0.31 秒)
 *     -> 每 2 筆平均成 1 筆 (104 Hz, 32 點)
 *     -> 振幅正規化：最大的分量縮放成 127，存成 int8（Q7）。只比形狀，不比力道。
 *     -> DTW：允許時間軸伸縮（同一種動作每次快慢不同），用 Sakoe-Chiba 帶限制伸縮幅度
 *
 * 全部用整數運算：樣板每個只占 96 位元組，20 個樣板不到 2 KB，剛好放進一頁 flash。
 * 用的是揮拍「之前」的波形，所以辨識結果跟揮拍事件同時送出，不會增加延遲。
 */
#ifndef DTW_H
#define DTW_H

#include <stdint.h>

#define DTW_DIM        3          /* 三軸角速度 */
#define DTW_LEN        32         /* 正規化後的點數 */
#define DTW_DECIM      2          /* 每幾筆原始取樣平均成一點 */
#define DTW_RAW_LEN    (DTW_LEN * DTW_DECIM)
#define DTW_BAND       8          /* Sakoe-Chiba 帶寬：時間軸最多錯開 8 點（77 ms） */
#define DTW_CLASSES    4          /* 1 高手  2 低手  3 平抽  4 反手（名稱由 PC 端決定，板子只管編號） */
#define DTW_PER_CLASS  5          /* 每一類最多幾個樣板 */
#define DTW_MIN_PEAK   2143       /* 正規化的最小分母（150 dps 的 LSB 值），避免把雜訊放大 */
/* 「不認得」的門檻不寫死，而是看每個人自己錄的樣板彼此差多少：
 * 某一類的門檻 = max(DTW_REJECT_MIN, 同類最近鄰距離的代表值 x DTW_REJECT_NUM / DTW_REJECT_DEN)。
 * 三筆以上取次大值，避免單一誤錄使整類的拒絕門檻過寬。
 * 動作做得很一致的人門檻就緊，動作變化大的人門檻就鬆。 */
#define DTW_REJECT_MIN 25
#define DTW_REJECT_NUM 5
#define DTW_REJECT_DEN 2
#define DTW_NO_SCORE   0xFFFFu    /* 這一類沒有樣板 */
#define DTW_ABANDONED  0xFFFFFFFFu

typedef struct { int8_t v[DTW_LEN][DTW_DIM]; } dtw_seq_t;

typedef struct {
    uint8_t   count[DTW_CLASSES];
    uint16_t  limit[DTW_CLASSES];        /* 每一類的拒絕門檻，由 dtw_store_update() 算出 */
    dtw_seq_t tpl[DTW_CLASSES][DTW_PER_CLASS];
} dtw_store_t;

/* raw：時間由舊到新的 DTW_RAW_LEN 筆三軸取樣（感測器 int16 原始值） */
void dtw_normalize(const int16_t raw[DTW_RAW_LEN][DTW_DIM], dtw_seq_t *out);

/* 累積距離（L1），超過 abandon 就提早放棄並回傳 DTW_ABANDONED。 */
uint32_t dtw_distance(const dtw_seq_t *a, const dtw_seq_t *b, uint32_t abandon);
/* 同樣的演算法用 float 算，只用來跟定點版比較速度與結果 */
float dtw_distance_f32(const dtw_seq_t *a, const dtw_seq_t *b);

/* ---- 「全浮點」對照組（只用於效能量測）：樣板與序列都直接存 float（-1..1），不經 int8 ---- */
typedef struct { float v[DTW_LEN][DTW_DIM]; } dtw_seqf_t;
void  dtw_normalize_f_i16(const int16_t raw[DTW_RAW_LEN][DTW_DIM], dtw_seqf_t *out);   /* 輸入 int16 緩衝區 */
void  dtw_normalize_f_f32(const float raw[DTW_RAW_LEN][DTW_DIM], dtw_seqf_t *out);     /* 輸入 float 緩衝區 */
float dtw_distance_ff(const dtw_seqf_t *a, const dtw_seqf_t *b);

/* 累積距離 -> 平均每步距離（0..762），方便設定門檻與顯示 */
static inline uint16_t dtw_score(uint32_t total) { return (uint16_t)(total / (2u * DTW_LEN)); }

void dtw_store_clear(dtw_store_t *s);
void dtw_store_clear_class(dtw_store_t *s, int cls);          /* cls: 1..DTW_CLASSES */
int  dtw_store_add(dtw_store_t *s, int cls, const dtw_seq_t *q);   /* 回傳 0 成功，-1 類別錯或已滿 */
void dtw_store_update(dtw_store_t *s);     /* 重算拒絕門檻；add / clear 會自動呼叫，從 flash 載入後要自己呼叫 */

/* 回傳類別 1..DTW_CLASSES，或 0 表示不認得（最近的那一類距離超過它的門檻）/ 沒有樣板。
 * score[c-1] = 那一類最近樣板的距離。 */
int dtw_classify(const dtw_store_t *s, const dtw_seq_t *q, uint16_t score[DTW_CLASSES]);

#endif
