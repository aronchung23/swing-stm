/*
 * 體感羽球拍韌體 (B-L475E-IOT01A + FreeRTOS)
 *
 * 執行緒架構見 app.h，通訊協定見 app_comm.c。
 */
#include "main.h"
#include "app.h"
#include "filter.h"
#include "imu.h"
#include "uart.h"

static void SystemClock_Config(void);

int main(void)
{
    HAL_Init();
    app_note_reset();
    SystemClock_Config();
    micros_init();

    BSP_LED_Init(LED2);
    uart_init();

    /* 注意：用到 HAL_Delay 的初始化都要在建立 RTOS 物件之前做完，
     * 因為 FreeRTOS 在排程器啟動前會暫時遮蔽中斷。 */
    while (!imu_init()) {                /* 感測器沒回應：快閃、回報，繼續試到好 */
        uart_write("E,IMU\n", 6, 0);
        BSP_LED_Toggle(LED2);
        HAL_Delay(100);
    }

    filter_init();
    filter_benchmark(&g_perf_sym_ns, &g_perf_symf_ns, &g_perf_q15_ns, &g_perf_f32_ns);
    filter_benchmark_extra(&g_perf_direct_ns, &g_perf_pipe_int_ns, &g_perf_pipe_flt_ns, &g_perf_pipe_ff_ns);
    gesture_benchmark();

    /* 按鈕：下降緣觸發 EXTI（NVIC 與 IMU 共用 EXTI15_10，由 sensor 執行緒啟用） */
    GPIO_InitTypeDef gpio = {0};
    USER_BUTTON_GPIO_CLK_ENABLE();
    gpio.Pin = USER_BUTTON_PIN;
    gpio.Mode = GPIO_MODE_IT_FALLING;
    gpio.Pull = GPIO_PULLUP;
    HAL_GPIO_Init(USER_BUTTON_GPIO_PORT, &gpio);

    osKernelInitialize();
    app_create();
    osKernelStart();

    while (1) { }                        /* 不會到這裡 */
}

/* MSI 4MHz -> PLL -> 80MHz */
static void SystemClock_Config(void)
{
    RCC_ClkInitTypeDef clk = {0};
    RCC_OscInitTypeDef osc = {0};

    osc.OscillatorType = RCC_OSCILLATORTYPE_MSI;
    osc.MSIState = RCC_MSI_ON;
    osc.MSIClockRange = RCC_MSIRANGE_6;
    osc.MSICalibrationValue = RCC_MSICALIBRATION_DEFAULT;
    osc.PLL.PLLState = RCC_PLL_ON;
    osc.PLL.PLLSource = RCC_PLLSOURCE_MSI;
    osc.PLL.PLLM = 1;
    osc.PLL.PLLN = 40;
    osc.PLL.PLLR = 2;
    osc.PLL.PLLP = 7;
    osc.PLL.PLLQ = 4;
    if (HAL_RCC_OscConfig(&osc) != HAL_OK)
        while (1) { }

    clk.ClockType = RCC_CLOCKTYPE_SYSCLK | RCC_CLOCKTYPE_HCLK |
                    RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
    clk.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
    clk.AHBCLKDivider = RCC_SYSCLK_DIV1;
    clk.APB1CLKDivider = RCC_HCLK_DIV1;
    clk.APB2CLKDivider = RCC_HCLK_DIV1;
    if (HAL_RCC_ClockConfig(&clk, FLASH_LATENCY_4) != HAL_OK)
        while (1) { }
}
