#!/usr/bin/env sh
# Run Slither on every contract in src/ using solc directly.
# (The Foundry integration mis-parses OpenZeppelin from ../node_modules on Windows.)
set -e
cd "$(dirname "$0")"
UVX="${UVX:-$(command -v uvx || echo "$LOCALAPPDATA/Python/pythoncore-3.15-64/Scripts/uvx.exe")}"
status=0
for f in src/*.sol; do
  echo "=== $f"
  "$UVX" --from slither-analyzer==0.11.6 slither "$f" \
    --compile-force-framework solc --solc-solcs-select 0.8.28 \
    --solc-remaps "@openzeppelin/contracts/=../node_modules/@openzeppelin/contracts/" \
    --solc-args "--evm-version cancun --optimize --allow-paths .,.." \
    --filter-paths "node_modules" --exclude timestamp || status=1
done
exit $status
