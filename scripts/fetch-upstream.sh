#!/usr/bin/env bash
# Clone the pinned upstream repos OUTSIDE this repository (read-only reference).
# Usage: scripts/fetch-upstream.sh [target_dir]   (default: ../upstream)
set -euo pipefail
TARGET="${1:-$(cd "$(dirname "$0")/../.." && pwd)/upstream}"
mkdir -p "$TARGET"
clone() { # name url tag expected_commit
  if [ ! -d "$TARGET/$1" ]; then
    git -c advice.detachedHead=false clone -q --depth 1 --branch "$3" "$2" "$TARGET/$1"
  fi
  actual=$(git -C "$TARGET/$1" rev-parse HEAD)
  [ "$actual" = "$4" ] && echo "OK  $1 $3 $actual" || { echo "MISMATCH $1: $actual != $4"; exit 1; }
}
clone frappe  https://github.com/frappe/frappe.git  v16.67.1 ecba56a120e6b251d74146d4f7727887222973db
clone erpnext https://github.com/frappe/erpnext.git v16.64.0 d22758970c61af330a666f1e2720eb8ed78750c4
clone hrms    https://github.com/frappe/hrms.git    v16.61.0 89e50d1d9ab6c6e9cc843f38d47b910baf6e88ba
