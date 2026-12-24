# 工具鏈與韌體的位置
import os, pathlib
HERE = pathlib.Path(__file__).resolve().parent; os.chdir(HERE); P = HERE.parents[1].as_posix()+'/'
CLT = os.environ.get('STM32CLT_PATH', 'C:/ST/STM32CubeCLT_1.22.0').replace('\\', '/'); BIN = CLT+'/GNU-tools-for-STM32/bin/arm-none-eabi-'
ELF = P+'firmware/build-wifi/racket.elf'
