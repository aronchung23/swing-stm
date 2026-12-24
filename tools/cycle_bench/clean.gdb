set pagination off
set confirm off
set architecture armv7e-m
target remote localhost:61299
set *(unsigned*)0xE0002008 = 0
set *(unsigned*)0xE000200C = 0
set *(unsigned*)0xE0002010 = 0
set *(unsigned*)0xE0002014 = 0
set *(unsigned*)0xE0002018 = 0
set *(unsigned*)0xE000201C = 0
set *(unsigned*)0xE0002000 = 2
x/9xw 0xE0002000
monitor reset
detach
quit
