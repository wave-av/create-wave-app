#!/usr/bin/env bash
# pr-text-guard: checks the title and description of this pull request.
# Runs the tests of both checks first, so that a broken check cannot pass.
# Holds no secret. Needs node and ripgrep.
set -euo pipefail
cd "$(dirname "$0")/../.."

for tool in node rg; do
  command -v "$tool" >/dev/null 2>&1 || { echo "pr-text-guard: $tool is missing"; exit 2; }
done

bash scripts/public-repo-guard/tests/body-policy.test.sh
node --test test/pr-text-guard.test.mjs
node .buildkite/scripts/pr-text-guard.mjs
