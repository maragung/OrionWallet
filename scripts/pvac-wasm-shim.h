/*
 * pvac-wasm-shim.h — software __m128i / AES-NI / PCLMULQDQ shim for wasm32.
 *
 * The upstream PVAC source requires hardware AES (`#if defined(__AES__) &&
 * defined(__SSE2__)`, x86 AES-NI). WebAssembly has no AES instructions, so a
 * wasm build must satisfy the same intrinsic surface in software. This shim
 * is force-included (-include) BEFORE every translation unit, defeats the
 * real x86 headers via their include guards, and provides:
 *
 *   - the full __m128i scalar emulation for every SSE2 intrinsic the source
 *     uses (xor, add_epi64, slli/srli_si128, shuffle_epi32, set_epi64x,
 *     loadu/store, cvtsi128_si64)
 *   - Intel-exact software _mm_aesenc_si128 / _mm_aesenclast_si128 /
 *     _mm_aeskeygenassist_si128 (SubBytes derived from GF(2^8) math, not a
 *     hand-typed table, so no typo risk)
 *   - software _mm_clmulepi64_si128 (carryless 64x64 -> 128 multiply)
 *
 * Byte-exactness versus hardware AES-NI is verified at load time by the
 * library's own known-answer test (_pvac_aes_kat) cross-checked against an
 * independent AES-256-CTR implementation.
 */
#ifndef PVAC_WASM_SHIM_H
#define PVAC_WASM_SHIM_H

/* Defeat the real x86-only headers by pre-defining their include guards.
 * clang's own headers use __WMMINTRIN_H / __EMMINTRIN_H; the emscripten
 * compat layer (which maps <emmintrin.h> into the sysroot) uses
 * __emscripten_*_h__ guards. */
#define __WMMINTRIN_H
#define __EMMINTRIN_H
#define _WMMINTRIN_H_
#define _EMMINTRIN_H_
#define __emscripten_emmintrin_h__
#define __emscripten_xmmintrin_h__
#define __emscripten_immintrin_h__
#define __emscripten_pmmintrin_h__
#define __emscripten_smmintrin_h__
#define __emscripten_tmmintrin_h__
#define __emscripten_nmmintrin_h__
#define __emscripten_avxintrin_h__
#define __emscripten_avx2intrin_h__
#define __emscripten_fmaintrin_h__

#include <stdint.h>
#include <stddef.h>

typedef union __attribute__((aligned(16))) {
    uint8_t  b[16];
    uint32_t u32[4];
    uint64_t u64[2];
} __m128i;

/* ── SSE2 basics ─────────────────────────────────────────────────────────── */

static __inline__ __m128i _mm_set_epi64x(int64_t e1, int64_t e0) {
    __m128i r;
    r.u64[0] = (uint64_t)e0;
    r.u64[1] = (uint64_t)e1;
    return r;
}

static __inline__ __m128i _mm_loadu_si128(const __m128i* p) {
    __m128i r;
    for (int i = 0; i < 16; i++) r.b[i] = ((const uint8_t*)p)[i];
    return r;
}

static __inline__ void _mm_store_si128(__m128i* p, __m128i v) {
    for (int i = 0; i < 16; i++) ((uint8_t*)p)[i] = v.b[i];
}

static __inline__ __m128i _mm_xor_si128(__m128i a, __m128i b) {
    __m128i r;
    r.u64[0] = a.u64[0] ^ b.u64[0];
    r.u64[1] = a.u64[1] ^ b.u64[1];
    return r;
}

static __inline__ __m128i _mm_add_epi64(__m128i a, __m128i b) {
    __m128i r;
    r.u64[0] = a.u64[0] + b.u64[0];
    r.u64[1] = a.u64[1] + b.u64[1];
    return r;
}

static __inline__ int64_t _mm_cvtsi128_si64(__m128i a) {
    return (int64_t)a.u64[0];
}

/* Byte shift toward higher indices (Intel "left" shift). n in [0,16]. */
static __inline__ __m128i _mm_slli_si128(__m128i a, int n) {
    __m128i r;
    for (int i = 0; i < 16; i++) r.b[i] = (i >= n) ? a.b[i - n] : 0;
    return r;
}

/* Byte shift toward lower indices. n in [0,16]. */
static __inline__ __m128i _mm_srli_si128(__m128i a, int n) {
    __m128i r;
    for (int i = 0; i < 16; i++) r.b[i] = (i + n < 16) ? a.b[i + n] : 0;
    return r;
}

/* Per-32-bit-lane word shuffle: dst word i = src word ((imm >> 2i) & 3). */
static __inline__ __m128i _mm_shuffle_epi32(__m128i a, int imm) {
    __m128i r;
    for (int i = 0; i < 4; i++) r.u32[i] = a.u32[(imm >> (2 * i)) & 3];
    return r;
}

/* ── GF(2^8) arithmetic + AES transforms (typo-proof, no hand tables) ────── */

static __inline__ uint8_t pvac_gmul(uint8_t a, uint8_t b) {
    uint8_t r = 0;
    while (b) {
        if (b & 1) r ^= a;
        uint8_t hi = a & 0x80;
        a = (uint8_t)(a << 1);
        if (hi) a ^= 0x1b; /* x^8 = x^4 + x^3 + x + 1 */
        b >>= 1;
    }
    return r;
}

static __inline__ uint8_t pvac_gpow(uint8_t a, int e) {
    uint8_t r = 1;
    while (e) {
        if (e & 1) r = pvac_gmul(r, a);
        a = pvac_gmul(a, a);
        e >>= 1;
    }
    return r;
}

/* AES S-box: multiplicative inverse followed by the affine transform.
 * The table is derived once (GF(2^8) math, no hand-typed constants) and
 * cached — per-byte GF exponentiation inside the AES rounds would make the
 * scalar software path orders of magnitude too slow for the LPN PRG. */
static uint8_t PVAC_SBOX_TBL[256];
static int PVAC_SBOX_READY = 0;

static void pvac_sbox_build(void) {
    for (int x = 0; x < 256; x++) {
        uint8_t acc;
        if (x == 0) {
            acc = 0x63;
        } else {
            uint8_t inv = pvac_gpow((uint8_t)x, 254); /* x^254 == x^-1 */
            acc = inv;
            uint8_t rot = inv;
            for (int i = 1; i <= 4; i++) {
                rot = (uint8_t)((rot << 1) | (rot >> 7)); /* rotl by i */
                acc ^= rot;
            }
            acc = (uint8_t)(acc ^ 0x63);
        }
        PVAC_SBOX_TBL[x] = acc;
    }
    PVAC_SBOX_READY = 1;
}

static __inline__ uint8_t pvac_sbox(uint8_t x) {
    if (!PVAC_SBOX_READY) pvac_sbox_build();
    return PVAC_SBOX_TBL[x];
}

/*
 * AES-NI state layout: the 16 register bytes ARE the AES state in
 * column-major order (byte 4c + r = state row r, column c).
 */
static __inline__ __m128i _mm_aesenc_si128(__m128i a, __m128i rk) {
    uint8_t st[16];
    /* SubBytes + ShiftRows: state'[r][c] = S(state[r][(c + r) % 4]) */
    for (int c = 0; c < 4; c++) {
        for (int r = 0; r < 4; r++) {
            st[4 * c + r] = pvac_sbox(a.b[4 * ((c + r) & 3) + r]);
        }
    }
    __m128i out;
    /* MixColumns per column, then AddRoundKey */
    for (int c = 0; c < 4; c++) {
        const uint8_t* col = &st[4 * c];
        const uint8_t x0 = col[0], x1 = col[1], x2 = col[2], x3 = col[3];
        out.b[4 * c + 0] = (uint8_t)(pvac_gmul(x0, 2) ^ pvac_gmul(x1, 3) ^ x2 ^ x3);
        out.b[4 * c + 1] = (uint8_t)(x0 ^ pvac_gmul(x1, 2) ^ pvac_gmul(x2, 3) ^ x3);
        out.b[4 * c + 2] = (uint8_t)(x0 ^ x1 ^ pvac_gmul(x2, 2) ^ pvac_gmul(x3, 3));
        out.b[4 * c + 3] = (uint8_t)(pvac_gmul(x0, 3) ^ x1 ^ x2 ^ pvac_gmul(x3, 2));
        for (int r = 0; r < 4; r++) out.b[4 * c + r] ^= rk.b[4 * c + r];
    }
    return out;
}

static __inline__ __m128i _mm_aesenclast_si128(__m128i a, __m128i rk) {
    __m128i out;
    /* SubBytes + ShiftRows, then AddRoundKey (no MixColumns) */
    for (int c = 0; c < 4; c++) {
        for (int r = 0; r < 4; r++) {
            out.b[4 * c + r] =
                (uint8_t)(pvac_sbox(a.b[4 * ((c + r) & 3) + r]) ^ rk.b[4 * c + r]);
        }
    }
    return out;
}

/*
 * AESKEYGENASSIST — byte-exact against hardware (verified by compiling the
 * identical probe natively with -maes/-mpclmul and under this shim, and
 * diffing all 16 output bytes for several inputs):
 *   w0 (bytes 0..3)   = SubWord(X1)                         X1 = SRC[63:32]  = bytes 4..7
 *   w1 (bytes 4..7)   = RotWord(SubWord(X1)) ^ ctrl at byte0
 *   w2 (bytes 8..11)  = SubWord(X3)                         X3 = SRC[127:96] = bytes 12..15
 *   w3 (bytes 12..15) = RotWord(SubWord(X3)) ^ ctrl at byte0
 * RotWord([b0,b1,b2,b3]) = [b1,b2,b3,b0]. Word 3 with the ctrl on its first
 * byte is exactly the NIST key-schedule g-word SubWord(RotWord(W)) ^ rcon<<24
 * in register byte order, which is what the AesCtr256 schedule consumes.
 */
static __inline__ __m128i _mm_aeskeygenassist_si128(__m128i a, uint8_t ctrl) {
    __m128i r;
    const uint8_t* x1 = &a.b[4];
    const uint8_t* x3 = &a.b[12];
    r.b[0] = pvac_sbox(x1[0]);
    r.b[1] = pvac_sbox(x1[1]);
    r.b[2] = pvac_sbox(x1[2]);
    r.b[3] = pvac_sbox(x1[3]);
    r.b[4] = (uint8_t)(pvac_sbox(x1[1]) ^ ctrl);
    r.b[5] = pvac_sbox(x1[2]);
    r.b[6] = pvac_sbox(x1[3]);
    r.b[7] = pvac_sbox(x1[0]);
    r.b[8] = pvac_sbox(x3[0]);
    r.b[9] = pvac_sbox(x3[1]);
    r.b[10] = pvac_sbox(x3[2]);
    r.b[11] = pvac_sbox(x3[3]);
    r.b[12] = (uint8_t)(pvac_sbox(x3[1]) ^ ctrl);
    r.b[13] = pvac_sbox(x3[2]);
    r.b[14] = pvac_sbox(x3[3]);
    r.b[15] = pvac_sbox(x3[0]);
    return r;
}

/* ── PCLMULQDQ: carryless 64x64 -> 128 multiply ──────────────────────────── */
/* imm8[0] picks the a-lane, imm8[4] picks the b-lane. No carries — bits XOR. */
static __inline__ __m128i _mm_clmulepi64_si128(__m128i a, __m128i b, int imm) {
    const uint64_t x = a.u64[(imm >> 0) & 1];
    const uint64_t y = b.u64[(imm >> 4) & 1];
    uint64_t lo = 0;
    uint64_t hi = 0;
    for (int i = 0; i < 64; i++) {
        if (((x >> i) & 1) == 0) continue;
        for (int j = 0; j < 64; j++) {
            if (((y >> j) & 1) == 0) continue;
            const int bit = i + j;
            if (bit < 64) {
                lo ^= (uint64_t)1 << bit;
            } else {
                hi ^= (uint64_t)1 << (bit - 64);
            }
        }
    }
    __m128i r;
    r.u64[0] = lo;
    r.u64[1] = hi;
    return r;
}

#endif /* PVAC_WASM_SHIM_H */
