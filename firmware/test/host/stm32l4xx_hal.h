/* 電腦上跑韌體邏輯用的假 HAL：只有 app_wifi.c、wifi_spi.c、store.c 用到的部分 */
#pragma once
#include <stdint.h>
#include <stddef.h>

typedef enum { HAL_OK, HAL_ERROR, HAL_BUSY, HAL_TIMEOUT } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET, GPIO_PIN_SET } GPIO_PinState;
uint32_t HAL_GetTick(void);
typedef struct { char port; } GPIO_TypeDef;
extern GPIO_TypeDef fake_gpio[5];
#define GPIOA (&fake_gpio[0])
#define GPIOB (&fake_gpio[1])
#define GPIOC (&fake_gpio[2])
#define GPIOD (&fake_gpio[3])
#define GPIOE (&fake_gpio[4])
#define GPIO_PIN_0  0x0001u
#define GPIO_PIN_1  0x0002u
#define GPIO_PIN_5  0x0020u
#define GPIO_PIN_8  0x0100u
#define GPIO_PIN_10 0x0400u
#define GPIO_PIN_11 0x0800u
#define GPIO_PIN_12 0x1000u
#define GPIO_PIN_13 0x2000u
enum { GPIO_MODE_OUTPUT_PP, GPIO_MODE_AF_PP, GPIO_MODE_IT_RISING, GPIO_NOPULL, GPIO_PULLUP,
       GPIO_SPEED_FREQ_LOW, GPIO_SPEED_FREQ_MEDIUM, GPIO_AF6_SPI3 };
typedef struct { uint32_t Pin, Mode, Pull, Speed, Alternate; } GPIO_InitTypeDef;
void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *init);
void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pin, GPIO_PinState state);
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin);
int fake_exti_pending(uint32_t pin);
void fake_exti_clear(uint32_t pin);
#define __HAL_GPIO_EXTI_GET_IT(pin)   fake_exti_pending(pin)
#define __HAL_GPIO_EXTI_CLEAR_IT(pin) fake_exti_clear(pin)

#define __HAL_RCC_GPIOA_CLK_ENABLE() ((void)0)
#define __HAL_RCC_GPIOB_CLK_ENABLE() ((void)0)
#define __HAL_RCC_GPIOC_CLK_ENABLE() ((void)0)
#define __HAL_RCC_GPIOD_CLK_ENABLE() ((void)0)
#define __HAL_RCC_GPIOE_CLK_ENABLE() ((void)0)
#define __HAL_RCC_SPI3_CLK_ENABLE()  ((void)0)
#define __HAL_RCC_DMA2_CLK_ENABLE()  ((void)0)
enum { EXTI1_IRQn = 7, DMA2_Channel2_IRQn = 57 };
#define HAL_NVIC_SetPriority(irq, pre, sub) ((void)0)
#define HAL_NVIC_EnableIRQ(irq)             ((void)0)

#define SPI3          ((void *)3)
#define DMA2_Channel2 ((void *)22)
enum { DMA_REQUEST_3 = 3, DMA_MEMORY_TO_PERIPH, DMA_PINC_DISABLE, DMA_MINC_ENABLE, DMA_PDATAALIGN_HALFWORD,
       DMA_MDATAALIGN_HALFWORD, DMA_NORMAL, DMA_PRIORITY_LOW,
       SPI_MODE_MASTER, SPI_DIRECTION_2LINES, SPI_DATASIZE_16BIT, SPI_POLARITY_LOW, SPI_PHASE_1EDGE, SPI_NSS_SOFT,
       SPI_BAUDRATEPRESCALER_8, SPI_FIRSTBIT_MSB, SPI_TIMODE_DISABLE, SPI_CRCCALCULATION_DISABLE };
typedef struct {
    void *Instance;
    struct { uint32_t Request, Direction, PeriphInc, MemInc, PeriphDataAlignment, MemDataAlignment, Mode, Priority; } Init;
} DMA_HandleTypeDef;
typedef struct {
    void *Instance;
    struct { uint32_t Mode, Direction, DataSize, CLKPolarity, CLKPhase, NSS, BaudRatePrescaler, FirstBit, TIMode,
                      CRCCalculation; } Init;
    DMA_HandleTypeDef *hdmatx;
} SPI_HandleTypeDef;
#define __HAL_LINKDMA(h, field, dma) ((h)->field = &(dma))
HAL_StatusTypeDef HAL_SPI_Init(SPI_HandleTypeDef *h);
HAL_StatusTypeDef HAL_SPI_DeInit(SPI_HandleTypeDef *h);
HAL_StatusTypeDef HAL_SPI_Abort(SPI_HandleTypeDef *h);
HAL_StatusTypeDef HAL_SPI_Transmit(SPI_HandleTypeDef *h, const uint8_t *data, uint16_t words, uint32_t timeout);
HAL_StatusTypeDef HAL_SPI_Transmit_DMA(SPI_HandleTypeDef *h, const uint8_t *data, uint16_t words);
HAL_StatusTypeDef HAL_SPI_Receive(SPI_HandleTypeDef *h, uint8_t *data, uint16_t words, uint32_t timeout);
void HAL_SPI_TxCpltCallback(SPI_HandleTypeDef *h);
void HAL_SPI_ErrorCallback(SPI_HandleTypeDef *h);
HAL_StatusTypeDef HAL_DMA_Init(DMA_HandleTypeDef *h);
void HAL_DMA_IRQHandler(DMA_HandleTypeDef *h);

enum { FLASH_TYPEERASE_PAGES, FLASH_BANK_2 = 2, FLASH_TYPEPROGRAM_DOUBLEWORD = 0, FLASH_FLAG_ALL_ERRORS = 0 };
typedef struct { uint32_t TypeErase, Banks, Page, NbPages; } FLASH_EraseInitTypeDef;
#define __HAL_FLASH_CLEAR_FLAG(f) ((void)(f))
HAL_StatusTypeDef HAL_FLASH_Unlock(void);
HAL_StatusTypeDef HAL_FLASH_Lock(void);
HAL_StatusTypeDef HAL_FLASHEx_Erase(FLASH_EraseInitTypeDef *init, uint32_t *page_error);
HAL_StatusTypeDef HAL_FLASH_Program(uint32_t type, uint32_t address, uint64_t data);
