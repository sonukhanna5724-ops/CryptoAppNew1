#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
output="$PWD/web/kronos/assets"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
python -m kronos_scan.export_browser "$output"
npm pack onnxruntime-web@1.23.2 --pack-destination "$scratch" --cache "$scratch/npm-cache" --silent
tar -xzf "$scratch/onnxruntime-web-1.23.2.tgz" -C "$scratch"
install -m 644 "$scratch/package/dist/ort.wasm.min.mjs" \
  "$scratch/package/dist/ort-wasm-simd-threaded.mjs" "$scratch/package/dist/ort-wasm-simd-threaded.wasm" "$output"
notices=$(python -c 'import pathlib, onnxruntime; print(pathlib.Path(onnxruntime.__file__).parent)')
install -m 644 "$notices/LICENSE" "$output/ONNXRUNTIME-LICENSE"
install -m 644 "$notices/ThirdPartyNotices.txt" "$output/ONNXRUNTIME-NOTICES.txt"
install -m 644 kronos_scan/upstream/LICENSE "$output/KRONOS-LICENSE"
