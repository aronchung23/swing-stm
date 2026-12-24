cmake_minimum_required(VERSION 3.20)
project(racket C ASM)

# STM32CubeL4 韌體套件位置（HAL / BSP / CMSIS / FreeRTOS 直接引用，不複製進專案）
set(STM32CUBE_L4 "$ENV{USERPROFILE}/STM32Cube/Repository/STM32Cube_FW_L4_V1.18.2"
    CACHE PATH "STM32Cube_FW_L4 package path")
file(TO_CMAKE_PATH "${STM32CUBE_L4}" STM32CUBE_L4)
if(NOT EXISTS "${STM32CUBE_L4}/Drivers")
  message(FATAL_ERROR "找不到 STM32CubeL4 套件: ${STM32CUBE_L4}（用 -DSTM32CUBE_L4=... 指定）")
endif()

set(HAL   ${STM32CUBE_L4}/Drivers/STM32L4xx_HAL_Driver)
set(BSP   ${STM32CUBE_L4}/Drivers/BSP/B-L475E-IOT01)
set(CMSIS ${STM32CUBE_L4}/Drivers/CMSIS)
set(DSPLIB ${CMSIS}/DSP)
set(RTOS  ${STM32CUBE_L4}/Middlewares/Third_Party/FreeRTOS/Source)
# 板上 BLE 模組 (BlueNRG-MS) 的 ACI 指令封裝：沿用 ST 範例裡的 ble_core，傳輸層自己寫 (Src/ble_hci.c)
set(BLECORE ${STM32CUBE_L4}/Projects/B-L475E-IOT01A/Applications/BLE/Common/ble_core)

set(MCU_FLAGS -mcpu=cortex-m4 -mthumb -mfpu=fpv4-sp-d16 -mfloat-abi=hard)

set(APP_SOURCES
  Src/main.c
  Src/app.c
  Src/app_sensor.c
  Src/app_dsp.c
  Src/app_comm.c
  Src/app_ui.c
  Src/app_ble.c
  Src/ble_hci.c
  Src/dsp.c
  Src/dtw.c
  Src/store.c
  Src/wpa_key.c
  Src/filter.c
  Src/imu.c
  Src/uart.c
  Src/stm32l4xx_it.c
)

set(BLECORE_SOURCES
  ${BLECORE}/bluenrg_gap_aci.c
  ${BLECORE}/bluenrg_gatt_aci.c
  ${BLECORE}/bluenrg_hal_aci.c
  ${BLECORE}/osal.c
)

set(DSPLIB_SOURCES
  ${DSPLIB}/Source/FilteringFunctions/arm_fir_q15.c
  ${DSPLIB}/Source/FilteringFunctions/arm_fir_init_q15.c
  ${DSPLIB}/Source/FilteringFunctions/arm_fir_f32.c
  ${DSPLIB}/Source/FilteringFunctions/arm_fir_init_f32.c
)

add_executable(racket
  ${APP_SOURCES}
  Src/system_stm32l4xx.c
  Src/syscalls.c
  Src/sysmem.c
  startup/startup_stm32l475vgtx.s
  ${BSP}/stm32l475e_iot01.c
  ${HAL}/Src/stm32l4xx_hal.c
  ${HAL}/Src/stm32l4xx_hal_cortex.c
  ${HAL}/Src/stm32l4xx_hal_dma.c
  ${HAL}/Src/stm32l4xx_hal_exti.c
  ${HAL}/Src/stm32l4xx_hal_flash.c
  ${HAL}/Src/stm32l4xx_hal_flash_ex.c
  ${HAL}/Src/stm32l4xx_hal_gpio.c
  ${HAL}/Src/stm32l4xx_hal_i2c.c
  ${HAL}/Src/stm32l4xx_hal_i2c_ex.c
  ${HAL}/Src/stm32l4xx_hal_pwr.c
  ${HAL}/Src/stm32l4xx_hal_pwr_ex.c
  ${HAL}/Src/stm32l4xx_hal_rcc.c
  ${HAL}/Src/stm32l4xx_hal_rcc_ex.c
  ${HAL}/Src/stm32l4xx_hal_spi.c
  ${HAL}/Src/stm32l4xx_hal_spi_ex.c
  ${HAL}/Src/stm32l4xx_hal_uart.c
  ${HAL}/Src/stm32l4xx_hal_uart_ex.c
  ${RTOS}/tasks.c
  ${RTOS}/queue.c
  ${RTOS}/list.c
  ${RTOS}/timers.c
  ${RTOS}/event_groups.c
  ${RTOS}/portable/GCC/ARM_CM4F/port.c
  ${RTOS}/portable/MemMang/heap_4.c
  ${RTOS}/CMSIS_RTOS_V2/cmsis_os2.c
  ${DSPLIB_SOURCES}
  ${BLECORE_SOURCES}
)
option(RACKET_WIFI "Use the ISM43362 on SPI3 in place of BlueNRG" ON)
option(RACKET_OS_BENCH "Enable the USB k command for the RTOS/FIR comparison" OFF)
# 對照組：等 Wi-Fi 模組、等 I2C 都用迴圈空轉，每包送三個指令（v22 的做法）。只用來量改動前後的 CPU 使用率
option(RACKET_BUSY_WAIT "Build the busy-waiting drivers for the CPU load comparison" OFF)
if(RACKET_BUSY_WAIT)
  target_compile_definitions(racket PRIVATE RACKET_BUSY_WAIT)
endif()
if(RACKET_OS_BENCH)
  target_sources(racket PRIVATE test/scheduling_bench.c)
  target_compile_definitions(racket PRIVATE RACKET_OS_BENCH)
endif()
if(RACKET_WIFI)
  set(WIFI_EXAMPLE ${STM32CUBE_L4}/Projects/B-L475E-IOT01A/Applications/WiFi)
  # 指令和 SPI 傳輸層都是自己寫的（Src/app_wifi.c、Src/wifi_spi.c），ST 的範例只用到標頭檔
  if(RACKET_BUSY_WAIT)
    set(WIFI_TRANSPORT ${WIFI_EXAMPLE}/Common/Src/es_wifi_io.c)
  else()
    set(WIFI_TRANSPORT Src/wifi_spi.c)
    set_source_files_properties(Src/wifi_spi.c PROPERTIES COMPILE_OPTIONS "-Wextra")
  endif()
  target_sources(racket PRIVATE Src/app_wifi.c ${WIFI_TRANSPORT})
  set_source_files_properties(Src/app_wifi.c PROPERTIES COMPILE_OPTIONS "-Wextra")
  target_include_directories(racket PRIVATE Inc ${WIFI_EXAMPLE}/Common/Inc
    ${WIFI_EXAMPLE}/WiFi_Client_Server/Inc)
  target_compile_definitions(racket PRIVATE RACKET_WIFI)
endif()
set_target_properties(racket PROPERTIES SUFFIX ".elf")

target_include_directories(racket PRIVATE
  Inc
  ${HAL}/Inc
  ${BSP}
  ${CMSIS}/Device/ST/STM32L4xx/Include
  ${CMSIS}/Include
  ${DSPLIB}/Include
  ${BLECORE}
  ${RTOS}/include
  ${RTOS}/portable/GCC/ARM_CM4F
  ${RTOS}/CMSIS_RTOS_V2
)
target_compile_definitions(racket PRIVATE
  STM32L475xx USE_HAL_DRIVER USE_STM32L475E_IOT01 ARM_MATH_CM4 BLUENRG_MS)
target_compile_options(racket PRIVATE
  ${MCU_FLAGS} -O2 -g -Wall -ffunction-sections -fdata-sections -fno-math-errno)

# 只對自己的程式開嚴格警告，廠商程式碼不管
set_source_files_properties(${APP_SOURCES} PROPERTIES COMPILE_OPTIONS "-Wextra")
set_source_files_properties(${BLECORE_SOURCES} PROPERTIES COMPILE_OPTIONS "-w")
# CMSIS-DSP 原始檔不會 include 裝置標頭，要自己告訴它這顆 MCU 有 FPU
set_source_files_properties(${DSPLIB_SOURCES} PROPERTIES COMPILE_DEFINITIONS "__FPU_PRESENT=1U")

target_link_options(racket PRIVATE
  ${MCU_FLAGS}
  -T${CMAKE_SOURCE_DIR}/STM32L475VGTX_FLASH.ld
  --specs=nano.specs
  -Wl,--gc-sections
  -Wl,-Map=${CMAKE_BINARY_DIR}/racket.map
  -Wl,--print-memory-usage
)
target_link_libraries(racket PRIVATE m)
