#!/usr/bin/env bash
# Run all five POC domain tests in order and save a combined log.
# Requires ERPNext at ERP_BASE_URL (default http://127.0.0.1:8000) and keys in $MYMARK_POC_SECRETS.
cd "$(dirname "$0")"
out=../evidence/full-run-$(date +%Y%m%d-%H%M%S).log
{ echo "POC full run $(date -Is)"; for t in test_accounting test_inventory test_procurement test_manufacturing test_hr; do
    echo; echo "===== $t"; python3 "$t.py" 2>&1 | cut -c1-500; done; } | tee "$out"
echo; echo "summary:"; grep -E "passed ->" "$out"
