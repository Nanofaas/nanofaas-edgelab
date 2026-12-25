#!/usr/bin/env bash
# The tests that need no NanoFaaS checkout, spread over four processes.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
config=pyproject.toml
export NANOFAAS_ROOT=

pytest -c "$config" tests -m 'not nanofaas' --no-cov \
  --collect-only -q >"$tmp/collected" || { cat "$tmp/collected"; exit 1; }
grep '::' "$tmp/collected" |
  awk -v out="$tmp" '{ print > (out "/part-" NR % 4) }'

# Bash 5.3 makes background jobs ignore Ctrl-C, which the interruption tests send.
part() {
  COVERAGE_FILE="$tmp/.coverage.$1" env --default-signal=INT pytest -c "$config" "@$tmp/part-$1" \
    -o "cache_dir=$tmp/cache-$1" --cov-config="$config" --cov-fail-under=0
}

workers=()
for number in 0 1 2 3; do
  part "$number" >"$tmp/$number.log" 2>&1 &
  workers+=($!)
done
status=0
for worker in "${workers[@]}"; do wait "$worker" || status=1; done
cat "$tmp"/?.log
if ((status)); then exit 1; fi

# pytest-cov appends the source-dependent contracts to this combined file later.
for number in 0 1 2 3; do test -s "$tmp/.coverage.$number"; done
coverage combine --rcfile="$config" "$tmp"
