#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if ! command -v node >/dev/null 2>&1; then
    for candidate_dir in "$HOME/.local/bin" /usr/local/bin /usr/bin; do
        if [ -x "$candidate_dir/node" ]; then
            export PATH="$candidate_dir:$PATH"
            break
        fi
    done
fi

node --version

node task-verify/acceptance.mjs
node task-verify/bench-size.mjs --strict
node task-verify/memory-bench.mjs --strict

echo "TASK VERIFY ALL CHECKS OK"
