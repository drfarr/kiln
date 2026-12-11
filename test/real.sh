#!/bin/sh
# Generates from each real spec in test/.tmp/real/specs and compiles the output under strict TypeScript.
cd "$(dirname "$0")/.." || exit 1
for spec in test/.tmp/real/specs/*.json; do
  name=$(basename "$spec" .json)
  out="test/.tmp/real/out/$name"
  rm -rf "$out"
  echo "=== $name"
  start=$(node -e 'console.log(Date.now())')
  node src/cli.ts generate -i "$spec" -o "$out" --plugins types,client,drift,query,zod,mocks 2>&1 | tail -${LINES_SHOWN:-6}
  mid=$(node -e 'console.log(Date.now())')
  echo '{"compilerOptions":{"target":"ES2022","lib":["ES2022","DOM","DOM.Iterable"],"module":"ESNext","moduleResolution":"Bundler","strict":true,"noEmit":true,"types":[]},"include":["*.ts"]}' > "$out/tsconfig.json"
  node node_modules/typescript/bin/tsc -p "$out" > "$out/tsc.log" 2>&1
  code=$?
  end=$(node -e 'console.log(Date.now())')
  echo "generate: $((mid - start)) ms, tsc: $((end - mid)) ms (exit $code), errors: $(grep -c 'error TS' "$out/tsc.log")"
  head -${ERRORS_SHOWN:-8} "$out/tsc.log"
  wc -c "$out"/*.ts | tail -1
done
