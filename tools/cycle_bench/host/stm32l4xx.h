#include <stdint.h>
/* 電腦上模擬 USADA8：四個位元組各自 |a-b| 再加總（Arm ARM 的定義） */
static inline uint32_t __USADA8(uint32_t a, uint32_t b, uint32_t c)
{ for (int i = 0; i < 4; i++) { int x = (a >> (8*i)) & 255, y = (b >> (8*i)) & 255; c += (uint32_t)(x > y ? x - y : y - x); } return c; }
