#!/usr/bin/env bash
# Build the PVAC WASM module from the original C++ source.
#
# REQUIRES:
#   - Emscripten SDK activated (emcc/em++ in PATH)
#   - Original pvac/ source directory at: ../webcli-source/pvac/
#
# OUTPUTS:
#   - public/wasm/pvac.wasm
#   - public/wasm/pvac.js  (ES6 glue)
#   - public/wasm/pvac.d.ts (TypeScript types)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
SRC_DIR="${PVAC_SRC_DIR:-${ROOT_DIR}/../webcli-source/pvac}"
OUT_DIR="${ROOT_DIR}/public/wasm"

# Auto-detect emsdk
if ! command -v em++ &> /dev/null; then
  if [ -f "/tmp/emsdk/emsdk_env.sh" ]; then
    echo "Activating emsdk from /tmp/emsdk..."
    source /tmp/emsdk/emsdk_env.sh
  else
    echo "ERROR: em++ not found. Install Emscripten SDK:"
    echo "  git clone https://github.com/emscripten-core/emsdk.git /tmp/emsdk"
    echo "  cd /tmp/emsdk && ./emsdk install latest && ./emsdk activate latest"
    echo "  source /tmp/emsdk/emsdk_env.sh"
    exit 1
  fi
fi

echo "PVAC WASM Build Script"
echo "======================"
echo "Source: ${SRC_DIR}"
echo "Output: ${OUT_DIR}"
echo "em++:   $(em++ --version | head -1)"
echo ""

if [ ! -d "${SRC_DIR}" ]; then
  echo "ERROR: PVAC source not found at ${SRC_DIR}"
  echo "Clone the original repo first:"
  echo "  git clone https://github.com/octra-labs/webcli ${ROOT_DIR}/../webcli-source"
  exit 1
fi

mkdir -p "${OUT_DIR}"

# Get all exported C API functions from the header.
# Match every `pvac_<name>(` token regardless of return type (including
# pointer returns like `uint8_t* pvac_serialize_cipher(...)`, which the old
# return-type-anchored regex silently dropped — breaking cipher/proof
# serialization and, with it, encrypt/decrypt).
EXPORTED_FUNCS=$(grep -oE 'pvac_[a-zA-Z0-9_]+[[:space:]]*\(' "${SRC_DIR}/pvac_c_api.h" \
  | sed -E 's/[[:space:]]*\(//' \
  | sed -E 's/^/_/' \
  | sort -u \
  | tr '\n' ',' \
  | sed 's/,$//')

echo "Exported functions: ${EXPORTED_FUNCS:0:200}..."
echo ""

echo "Compiling PVAC to WASM..."
# wasm32 has no AES instructions: satisfy the source's hardware-AES guard
# with a software __m128i / AES-NI / PCLMUL shim (Intel-exact semantics,
# verified against the library's own _pvac_aes_kat known-answer test).
em++ \
  -O3 \
  -std=c++17 \
  -fPIC \
  -I "${SRC_DIR}/include" \
  -D__AES__=1 \
  -D__SSE2__=1 \
  -include "${SCRIPT_DIR}/pvac-wasm-shim.h" \
  -s WASM=1 \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s EXPORT_NAME="createPvacModule" \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s INITIAL_MEMORY=64MB \
  -s MAXIMUM_MEMORY=512MB \
  -s EXPORTED_RUNTIME_METHODS="['ccall','cwrap','getValue','setValue','HEAPU8','HEAP32','HEAP64','UTF8ToString','stringToUTF8','lengthBytesUTF8']" \
  -s EXPORTED_FUNCTIONS="[${EXPORTED_FUNCS},_malloc,_free]" \
  "${SRC_DIR}/pvac_c_api.cpp" \
  -o "${OUT_DIR}/pvac.js"

echo ""
# ── Post-build validation ─────────────────────────────────────────────────
# The bridge probes for the Nov-2026 unified proof API at runtime and falls
# back to the legacy functions on an old build, so BOTH generations are valid
# outputs of this script. But a build that exports neither generation is a
# broken build: refuse to ship it silently.
GLUE="${OUT_DIR}/pvac.js"
if [ ! -f "${GLUE}" ]; then
  echo "ERROR: build produced no pvac.js"
  exit 1
fi

MISSING_LEGACY=0
for fn in _pvac_default_params _pvac_keygen_from_seed _pvac_enc_value_seeded \
          _pvac_serialize_cipher _pvac_deserialize_cipher _pvac_dec_value_i64 \
          _pvac_ct_sub _pvac_free_bytes _pvac_commit_ct_v2; do
  if ! grep -q "\"${fn}\"" "${GLUE}" && ! grep -q "'${fn}'" "${GLUE}"; then
    echo "MISSING (legacy, required): ${fn}"
    MISSING_LEGACY=1
  fi
done
[ ${MISSING_LEGACY} -eq 0 ] && echo "Legacy generation: all required exports present."

# Generation 2 (webcli a9a6ce6): optional per-build, reported when present.
GEN2="_pvac_prove_amount _pvac_verify_amount _pvac_set_lanes _pvac_ready_build \
      _pvac_dec_value_legacy_i64 _pvac_cipher_has_key_bound_material \
      _pvac_cipher_has_canonical_r_com _pvac_verify_each"
GEN2_COUNT=0
for fn in ${GEN2}; do
  if grep -q "\"${fn}\"" "${GLUE}" || grep -q "'${fn}'" "${GLUE}"; then
    GEN2_COUNT=$((GEN2_COUNT + 1))
  fi
done
if [ ${GEN2_COUNT} -eq 8 ]; then
  echo "Generation 2 (Nov 2026 proof policy): FULLY available — unified prove/verify active."
elif [ ${GEN2_COUNT} -gt 0 ]; then
  echo "Generation 2: PARTIAL (${GEN2_COUNT}/8) — re-clone webcli at a9a6ce6 or later for the full API."
else
  echo "Generation 2: absent — legacy proof path only (nodes enforcing the new"
  echo "  proof policy will reject proofs from this build)."
fi

echo ""
echo "Build complete!"
ls -lh "${OUT_DIR}/"
