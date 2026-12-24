/* imu.c - LSM6DSL 驅動：I2C2，資料備妥 (DRDY) 中斷觸發取樣 */
#include "imu.h"
#include "main.h"
#include "app.h"            /* micros() */
#include "cmsis_os2.h"

#define LSM6DSL_ADDR        0xD4
#define REG_DRDY_PULSE_CFG  0x0B
#define REG_INT1_CTRL       0x0D
#define REG_WHO_AM_I        0x0F
#define REG_CTRL1_XL        0x10
#define REG_CTRL2_G         0x11
#define REG_CTRL3_C         0x12
#define REG_CTRL6_C         0x15
#define REG_WAKE_UP_SRC     0x1B
#define REG_OUTX_L_G        0x22
#define REG_TAP_CFG         0x58
#define REG_WAKE_UP_THS     0x5B
#define REG_WAKE_UP_DUR     0x5C
#define REG_MD1_CFG         0x5E

#define WHO_AM_I_VALUE      0x6A

#define READ_TIMEOUT_MS     3           /* 12 個位元組在 400 kHz 下約 0.35 毫秒 */

/* BSP (stm32l475e_iot01.c) 提供的 I2C2 匯流排存取函式 */
extern void     SENSOR_IO_Init(void);
extern void     SENSOR_IO_Write(uint8_t addr, uint8_t reg, uint8_t value);
extern uint8_t  SENSOR_IO_Read(uint8_t addr, uint8_t reg);
extern uint16_t SENSOR_IO_ReadMultiple(uint8_t addr, uint8_t reg, uint8_t *buf, uint16_t len);
extern I2C_HandleTypeDef hI2cHandler;

/* 感測器正在送資料時主晶片重新開機，它會一直等剩下的時脈，把資料線 (SDA) 壓在低電位。
 * 重設主晶片救不了它，只能補時脈讓它送完（最多 9 個），再送一個 STOP。12/22 在 COM6 實際遇到，第 2 個就放開。
 * 結束後 I2C 腳位要由 SENSOR_IO_Init() 設回來。 */
static void bus_line(uint32_t pin, GPIO_PinState level)
{
    HAL_GPIO_WritePin(GPIOB, pin, level);
    for (uint32_t t = micros(); micros() - t < 10; ) { }
}

static void release_bus(void)
{
    __HAL_RCC_GPIOB_CLK_ENABLE();
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10 | GPIO_PIN_11, GPIO_PIN_SET);
    GPIO_InitTypeDef gpio = {0};
    gpio.Pin = GPIO_PIN_10 | GPIO_PIN_11;               /* SCL, SDA */
    gpio.Mode = GPIO_MODE_OUTPUT_OD;
    gpio.Pull = GPIO_PULLUP;
    HAL_GPIO_Init(GPIOB, &gpio);
    bus_line(GPIO_PIN_10, GPIO_PIN_SET);
    if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_SET)
        return;
    for (int i = 0; i < 9 && HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_RESET; ++i) {
        bus_line(GPIO_PIN_10, GPIO_PIN_RESET);
        bus_line(GPIO_PIN_10, GPIO_PIN_SET);
    }
    bus_line(GPIO_PIN_10, GPIO_PIN_RESET);              /* STOP：SCL 高的時候 SDA 由低變高 */
    bus_line(GPIO_PIN_11, GPIO_PIN_RESET);
    bus_line(GPIO_PIN_10, GPIO_PIN_SET);
    bus_line(GPIO_PIN_11, GPIO_PIN_SET);
}

int imu_init(void)
{
    release_bus();
    SENSOR_IO_Init();

    if (SENSOR_IO_Read(LSM6DSL_ADDR, REG_WHO_AM_I) != WHO_AM_I_VALUE)
        return 0;

    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL3_C, 0x01);         /* 軟體重置 */
    HAL_Delay(20);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL3_C, 0x44);         /* BDU + 位址自動遞增 */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_DRDY_PULSE_CFG, 0x80);  /* DRDY 用脈衝，不會卡在高電位 */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_INT1_CTRL, 0x02);       /* 陀螺儀 DRDY -> INT1 */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL1_XL, 0x54);        /* 加速度 208Hz, ±16g */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL2_G, 0x5C);         /* 陀螺儀 208Hz, ±2000dps */
    HAL_Delay(100);                                           /* 等輸出穩定 */

    /* INT1 接在 PD11：上升緣觸發 EXTI（NVIC 由 sensor 執行緒啟用） */
    GPIO_InitTypeDef gpio = {0};
    __HAL_RCC_GPIOD_CLK_ENABLE();
    gpio.Pin = GPIO_PIN_11;
    gpio.Mode = GPIO_MODE_IT_RISING;
    gpio.Pull = GPIO_NOPULL;
    HAL_GPIO_Init(GPIOD, &gpio);
    return 1;
}

/* ST AN5040. INT1 is shared by gyro DRDY and accelerometer wake-up.
 * Arm wake-up only after the slope filter has settled at the new scale. */
int imu_enter_rest(void)
{
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_INT1_CTRL, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL2_G, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL1_XL, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL6_C, 0x10);  /* XL_HM_MODE */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_TAP_CFG, 0x81);  /* slope, latched interrupt */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_WAKE_UP_THS, 2); /* 2 * 2g / 64 = 62.5 mg */
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_WAKE_UP_DUR, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL1_XL, 0x20); /* 26 Hz, ±2g */
    osDelay(120);
    (void)SENSOR_IO_Read(LSM6DSL_ADDR, REG_WAKE_UP_SRC);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_MD1_CFG, 0x20);
    return SENSOR_IO_Read(LSM6DSL_ADDR, REG_MD1_CFG) == 0x20 &&
           SENSOR_IO_Read(LSM6DSL_ADDR, REG_CTRL1_XL) == 0x20 &&
           SENSOR_IO_Read(LSM6DSL_ADDR, REG_CTRL2_G) == 0;
}

void imu_resume(void)
{
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_MD1_CFG, 0);
    (void)SENSOR_IO_Read(LSM6DSL_ADDR, REG_WAKE_UP_SRC);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_TAP_CFG, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL1_XL, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL6_C, 0);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL1_XL, 0x54);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_CTRL2_G, 0x5C);
    osDelay(80);
    int16_t g[3], a[3];
    imu_read_raw(g, a);
    SENSOR_IO_Write(LSM6DSL_ADDR, REG_INT1_CTRL, 0x02);
}

/* ---------------- 中斷驅動的讀取 ----------------
 * 輪詢的話，每 4.8 毫秒就有 0.35 毫秒是最高優先權的執行緒在原地空等：CPU 睡不了，別的執行緒也不能跑。 */
static osSemaphoreId_t sem_i2c;

#ifndef RACKET_BUSY_WAIT
void I2C2_EV_IRQHandler(void) { HAL_I2C_EV_IRQHandler(&hI2cHandler); }
void I2C2_ER_IRQHandler(void) { HAL_I2C_ER_IRQHandler(&hI2cHandler); }
void HAL_I2C_MemRxCpltCallback(I2C_HandleTypeDef *h) { if (h == &hI2cHandler) osSemaphoreRelease(sem_i2c); }
void HAL_I2C_ErrorCallback(I2C_HandleTypeDef *h)     { if (h == &hI2cHandler) osSemaphoreRelease(sem_i2c); }
#endif

void imu_use_interrupts(void)
{
#ifndef RACKET_BUSY_WAIT
    /* BSP 初始化時已經在 NVIC 打開這兩個中斷，這裡只調優先權（跟 DRDY 一樣） */
    HAL_NVIC_SetPriority(I2C2_EV_IRQn, 6, 0);
    HAL_NVIC_SetPriority(I2C2_ER_IRQn, 6, 0);
    sem_i2c = osSemaphoreNew(1, 0, NULL);
#endif
}

static int read_sleeping(uint8_t *b, uint16_t len)
{
    if (!sem_i2c)
        return 0;
    osSemaphoreAcquire(sem_i2c, 0);             /* 清掉上次逾時之後才到的通知 */
    if (HAL_I2C_Mem_Read_IT(&hI2cHandler, LSM6DSL_ADDR, REG_OUTX_L_G, I2C_MEMADD_SIZE_8BIT, b, len) != HAL_OK)
        return 0;
    return osSemaphoreAcquire(sem_i2c, READ_TIMEOUT_MS) == osOK &&
           HAL_I2C_GetError(&hI2cHandler) == HAL_I2C_ERROR_NONE;
}

int imu_read_raw(int16_t gyro[3], int16_t acc[3])
{
    static uint8_t b[12];       /* 逾時之後中斷還可能寫進來，不能放在堆疊上 */

    /* 中斷式失敗就退回輪詢；輪詢也失敗，可能是資料線被壓住，放開匯流排再試一次 */
    if (!read_sleeping(b, sizeof b) &&
        SENSOR_IO_ReadMultiple(LSM6DSL_ADDR, REG_OUTX_L_G, b, sizeof b) != HAL_OK) {
        release_bus();
        SENSOR_IO_Init();
        if (SENSOR_IO_ReadMultiple(LSM6DSL_ADDR, REG_OUTX_L_G, b, sizeof b) != HAL_OK)
            return 0;
    }

    for (int i = 0; i < 3; i++) {
        gyro[i] = (int16_t)(b[2 * i] | (b[2 * i + 1] << 8));
        acc[i]  = (int16_t)(b[6 + 2 * i] | (b[7 + 2 * i] << 8));
    }
    return 1;
}
