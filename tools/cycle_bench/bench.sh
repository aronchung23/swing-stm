#!/bin/bash
# 編譯、放進 RAM 執行、讀回結果、印表。不寫 flash，量完板子重開機。
# 用法：bash bench.sh [ST-LINK 序號]（只接一塊板可以不寫）；bash bench.sh build 只編譯
# JP：叫編譯器不要用條件執行，編出會 JUMP 的對照版
JP="-fno-if-conversion -fno-if-conversion2 -fno-ssa-phiopt -fno-tree-loop-if-convert -fno-split-paths -fno-tree-phiprop"
cd "$(dirname "$0")"; mkdir -p build; F=../..; CLT=${STM32CLT_PATH:-/c/ST/STM32CubeCLT_1.22.0}; G=$CLT/GNU-tools-for-STM32/bin; L="$USERPROFILE/STM32Cube/Repository/STM32Cube_FW_L4_V1.18.2/Drivers"
FL="-mcpu=cortex-m4 -mthumb -mfpu=fpv4-sp-d16 -mfloat-abi=hard -O2 -ffunction-sections -fdata-sections -DSTM32L475xx -DARM_MATH_CM4 -I. -I$F/firmware/Inc -I$L/CMSIS/Include -I$L/CMSIS/Device/ST/STM32L4xx/Include -I$L/CMSIS/DSP/Include -w"
$G/arm-none-eabi-gcc $FL -Ddtw_normalize=it_dtw_normalize -Ddtw_distance=it_dtw_distance -Ddtw_distance_f32=it_dtw_distance_f32 -Ddtw_normalize_f_i16=it_dtw_normalize_f_i16 -Ddtw_normalize_f_f32=it_dtw_normalize_f_f32 -Ddtw_distance_ff=it_dtw_distance_ff -Ddtw_store_clear=it_dtw_store_clear -Ddtw_store_update=it_dtw_store_update -Ddtw_store_clear_class=it_dtw_store_clear_class -Ddtw_store_add=it_dtw_store_add -Ddtw_classify=it_dtw_classify -c "$F/firmware/Src/dtw.c" -o build/it.o &
$G/arm-none-eabi-gcc $FL $JP -Ddtw_normalize=jp_dtw_normalize -Ddtw_distance=jp_dtw_distance -Ddtw_distance_f32=jp_dtw_distance_f32 -Ddtw_normalize_f_i16=jp_dtw_normalize_f_i16 -Ddtw_normalize_f_f32=jp_dtw_normalize_f_f32 -Ddtw_distance_ff=jp_dtw_distance_ff -Ddtw_store_clear=jp_dtw_store_clear -Ddtw_store_update=jp_dtw_store_update -Ddtw_store_clear_class=jp_dtw_store_clear_class -Ddtw_store_add=jp_dtw_store_add -Ddtw_classify=jp_dtw_classify -c "$F/firmware/Src/dtw.c" -o build/jp.o &
$G/arm-none-eabi-gcc $FL -fno-tree-loop-distribute-patterns -c bench.c -o build/bench.o &
$G/arm-none-eabi-gcc $FL -DARM_MATH_LOOPUNROLL -Darm_fir_q15=un_arm_fir_q15 -c "$L/CMSIS/DSP/Source/FilteringFunctions/arm_fir_q15.c" -o build/un.o &
for f in variants dtw_simd dtw_f; do $G/arm-none-eabi-gcc $FL -c $f.c -o build/$f.o & done; wait
$G/arm-none-eabi-gcc -mcpu=cortex-m4 -mthumb -mfpu=fpv4-sp-d16 -mfloat-abi=hard -nostdlib -Wl,--gc-sections -T bench.ld build/bench.o build/variants.o build/dtw_simd.o build/dtw_f.o build/un.o build/it.o build/jp.o -lgcc -o build/bench.elf && $G/arm-none-eabi-objcopy -O binary build/bench.elf build/bench.bin || exit 1
[ "$1" = build ] && exit 0      # 只編譯，不接板子
CP="$(cygpath -m "$CLT")/STM32CubeProgrammer/bin"
(timeout 25 $CLT/STLink-gdb-server/bin/ST-LINK_gdbserver.exe -d -k -p 61299 ${1:+-i $1} -cp "$CP" > build/server.log 2>&1 &)
for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.5; grep -q "Waiting for\|Error" build/server.log && break; done
timeout 20 $G/arm-none-eabi-gdb.exe -batch -x run.gdb 2>&1 | grep -E "0x20016000|SIGTRAP|rror|reset"
py -3 -X utf8 show.py
