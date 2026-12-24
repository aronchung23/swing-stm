set pagination off
set confirm off
set architecture armv7e-m
target remote localhost:61299
thbreak *0x0800c004
continue
info registers pc
restore build/bench.bin binary 0x10000000
set *(unsigned int*)0x20016000 = 0
set $primask = 1
set $sp = 0x20012000
set $pc = 0x10000000
continue
info registers pc
x/4xw 0x20016000
x/2xw 0x40022000
dump binary memory build/out.bin 0x20016000 0x20016610
monitor reset
detach
quit
