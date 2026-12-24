#include <stdint.h>
#include "flash_syms.h"
#define NOINLINE __attribute__((noinline))
#define PACK(lo, hi) ((uint32_t)(uint16_t)(lo) | (uint32_t)(uint16_t)(hi) << 16)
#define OUT_ADDR 0x20016000u
#define MAXR 48
typedef struct { char name[16]; uint32_t first, best, last, ret; } row_t;
typedef struct { uint32_t magic, n, base, pad; row_t r[MAXR]; } out_t;
