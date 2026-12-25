#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Sole source of the enforced core LOC cap. AGENTS.md and README.md may
# name this CAP; a stated number that differs from it fails the lane.
CAP=2950

echo "== docs agree with CAP=$CAP"
# Enforced-cap claims are "LOC <= N" or "<= N LOC" (commas optional).
# Approximate sizes such as "~2,000 LOC" are descriptions, not the cap.
stated_enforced_caps() {
  grep -Eio 'LOC[[:space:]]*<=[[:space:]]*[0-9][0-9,]*|<=[[:space:]]*[0-9][0-9,]*[[:space:]]*LOC' "$1" \
    | grep -Eo '[0-9][0-9,]*' \
    | tr -d ',' || true
}
for file in AGENTS.md README.md; do
  while IFS= read -r claimed; do
    [ -n "$claimed" ] || continue
    if [ "$claimed" != "$CAP" ]; then
      echo "FAIL: $file states enforced LOC cap $claimed but check.sh CAP=$CAP"
      exit 1
    fi
  done < <(stated_enforced_caps "$file")
done

echo "== npm run typecheck"
npm run typecheck

echo "== npm test"
npm test

echo "== npm run build"
npm run build

echo "== cli & symlink smoke"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ln -sf "$PWD/bin/whl" "$TMP_DIR/whl"
VER="$(WHL_HOME="$TMP_DIR/home" WHL_TEAMS_DIR="$PWD/teams" "$TMP_DIR/whl" --version)"
[ "$VER" = "2.0.0-alpha.1" ] || { echo "FAIL: unexpected version '$VER'"; exit 1; }
WHL_HOME="$TMP_DIR/home" WHL_TEAMS_DIR="$PWD/teams" "$TMP_DIR/whl" teams | grep -q "pr-review" || {
  echo "FAIL: whl teams missing pr-review"; exit 1;
}
WHL_MODELS="$PWD/models.toml" "$TMP_DIR/whl" models | grep -q '"zhipuai-coding-plan/glm-5.4"' || {
  echo "FAIL: whl models does not load the seed models.toml"; exit 1;
}

echo "== core LOC budget (<= $CAP)"
LOC="$(wc -l src/*.ts bin/*.ts bin/whl | awk 'END{print $1}')"
echo "core_loc=$LOC"
[ "$LOC" -le "$CAP" ] || { echo "FAIL: core LOC $LOC exceeds $CAP"; exit 1; }

echo "OK: check.sh green (typecheck, tests, build, symlink CLI smoke, LOC=$LOC)"
