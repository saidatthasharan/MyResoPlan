#!/usr/bin/env bash
# Fail if staged files contain credential-looking values. Run before every commit.
set -euo pipefail
files=$(git diff --cached --name-only --diff-filter=ACM)
[ -z "$files" ] && exit 0
bad=0
for f in $files; do
  case "$f" in *.env|*.env.*|*site_config.json|*.sql|*.sql.gz|*.pem|*.key) echo "BLOCKED file type: $f"; bad=1; continue;; esac
  if git show ":$f" | grep -nEi '"(api_secret|api_key|password|new_password)": *"[^<"][^"]{5,}"|authorization: *(token|basic|bearer) +[a-z0-9]{8,}|BEGIN (RSA |EC )?PRIVATE KEY' >/dev/null; then
    echo "POSSIBLE SECRET in $f:"; git show ":$f" | grep -nEi '"(api_secret|api_key|password|new_password)": *"[^<"][^"]{5,}"|authorization: *(token|basic|bearer) +[a-z0-9]{8,}|BEGIN (RSA |EC )?PRIVATE KEY' | cut -c1-80; bad=1
  fi
done
[ $bad -eq 0 ] && echo "secret check: OK ($(echo "$files" | wc -l) files)"
exit $bad
