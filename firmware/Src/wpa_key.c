/*
 * wpa_key.c - WPA2 金鑰 = PBKDF2-HMAC-SHA1(密碼, 名稱, 4096 次, 32 位元組)，IEEE 802.11i 附錄 H.4
 *
 * 給 Wi-Fi 模組密碼的話，它每次開機都要自己算一遍，加入網路要多等 3 秒以上（12/22 實測）。
 * 所以收到新密碼時由 MCU 算一次，存金鑰，之後直接給模組金鑰。密碼本身不存。
 */
#include "wpa_key.h"
#include <string.h>

static uint32_t rotl(uint32_t x, int n) { return (x << n) | (x >> (32 - n)); }

/* SHA-1 吃進一個 64 位元組的區塊（w 是 16 個 big-endian 字組，會被改掉） */
static void sha1_block(uint32_t h[5], uint32_t w[16])
{
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
        uint32_t f, k;
        if (i >= 16)
            w[i & 15] = rotl(w[(i + 13) & 15] ^ w[(i + 8) & 15] ^ w[(i + 2) & 15] ^ w[i & 15], 1);
        if (i < 20)      { f = (b & c) | (~b & d);          k = 0x5A827999u; }
        else if (i < 40) { f = b ^ c ^ d;                   k = 0x6ED9EBA1u; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDCu; }
        else             { f = b ^ c ^ d;                   k = 0xCA62C1D6u; }
        uint32_t t = rotl(a, 5) + f + e + k + w[i & 15];
        e = d; d = c; c = rotl(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
}

/* 把最多 55 個位元組接在「已經吃過一個區塊」的狀態後面，補上結尾 */
static void sha1_last(uint32_t out[5], const uint32_t start[5], const uint8_t *data, unsigned n)
{
    uint32_t w[16] = {0};
    for (unsigned i = 0; i < n; i++)
        w[i / 4] |= (uint32_t)data[i] << (24 - 8 * (i % 4));
    w[n / 4] |= 0x80u << (24 - 8 * (n % 4));
    w[15] = (64 + n) * 8;
    memcpy(out, start, 20);
    sha1_block(out, w);
}

static void key_state(uint32_t h[5], const char *password, uint8_t pad)
{
    static const uint32_t start[5] = { 0x67452301u, 0xEFCDAB89u, 0x98BADCFEu, 0x10325476u, 0xC3D2E1F0u };
    uint32_t w[16];
    size_t n = strlen(password);                    /* WPA2 密碼 8～63 個字，不會超過一個區塊 */
    for (unsigned i = 0; i < 64; i++) {
        uint8_t v = (uint8_t)((i < n ? (uint8_t)password[i] : 0) ^ pad);
        w[i / 4] = i % 4 ? w[i / 4] << 8 | v : v;
    }
    memcpy(h, start, 20);
    sha1_block(h, w);
}

static void to_bytes(uint8_t out[20], const uint32_t h[5])
{
    for (int i = 0; i < 20; i++)
        out[i] = (uint8_t)(h[i / 4] >> (24 - 8 * (i % 4)));
}

void wpa_key(const char *ssid, const char *password, uint8_t key[32])
{
    uint32_t inner[5], outer[5], h[5];
    uint8_t text[36], digest[20], sum[20];
    size_t n = strlen(ssid);

    key_state(inner, password, 0x36);
    key_state(outer, password, 0x5C);
    for (uint8_t part = 1; part <= 2; part++) {
        memcpy(text, ssid, n);
        memcpy(text + n, (const uint8_t[]){ 0, 0, 0, part }, 4);
        sha1_last(h, inner, text, (unsigned)n + 4);
        to_bytes(digest, h);
        sha1_last(h, outer, digest, 20);
        to_bytes(sum, h);
        memcpy(digest, sum, 20);
        for (int round = 1; round < 4096; round++) {
            sha1_last(h, inner, digest, 20);
            to_bytes(digest, h);
            sha1_last(h, outer, digest, 20);
            to_bytes(digest, h);
            for (int i = 0; i < 20; i++)
                sum[i] ^= digest[i];
        }
        memcpy(key + 20 * (part - 1), sum, part == 1 ? 20 : 12);
    }
}
