/* imu.h - 板載 LSM6DSL（加速度計 + 陀螺儀）驅動 */
#ifndef IMU_H
#define IMU_H

#include <stdint.h>

#define IMU_ODR_HZ          208
#define IMU_DT_NOMINAL      (1.0f / IMU_ODR_HZ)

/* 揮拍的加速度與角速度都很大，量程開到最大 */
#define IMU_ACC_G_PER_LSB     0.000488f   /* ±16g */
#define IMU_GYRO_DPS_PER_LSB  0.070f      /* ±2000dps */

/* 成功回傳 1。感測器設定為 208Hz，資料備妥時在 INT1 (PD11) 送出脈衝。 */
int  imu_init(void);
/* 取樣執行緒啟動後呼叫一次：之後的讀取改成中斷驅動，傳輸時讓出 CPU。在這之前（開機設定）用輪詢 */
void imu_use_interrupts(void);
/* 一次 I2C 讀出 6 軸原始值 (int16)。1 = 讀到了，0 = 匯流排出錯，這一筆作廢 */
int  imu_read_raw(int16_t gyro[3], int16_t acc[3]);
int imu_enter_rest(void);
void imu_resume(void);

#endif
