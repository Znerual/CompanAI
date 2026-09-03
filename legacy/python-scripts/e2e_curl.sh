#!/usr/bin/env bash
set -euo pipefail
BASE="${BASE:-http://localhost:8000}"

echo "=== CompanAI e2e curl demo (assumes server at $BASE) ==="
echo

echo "-> GET /api/state"
curl -s "$BASE/api/state" | jq '.processes, .budget' || curl -s "$BASE/api/state"

echo
echo "-> Create run"
RESP=$(curl -s -X POST "$BASE/api/processes/research-to-product/runs" -H 'Content-Type: application/json' -d '{"initiator":"human"}')
echo "$RESP" | jq . 2>/dev/null || echo "$RESP"
RUN_ID=$(echo "$RESP" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))" 2>/dev/null || echo "")
if [ -z "$RUN_ID" ]; then echo "Failed to extract run id"; exit 1; fi
echo "RUN_ID=$RUN_ID"

echo
echo "-> Execute steps (stage 1: ideation)"
curl -s -X POST "$BASE/api/runs/$RUN_ID/steps/execute" | jq . 2>/dev/null || curl -s -X POST "$BASE/api/runs/$RUN_ID/steps/execute"

echo
echo "-> Propose gate"
PROP_RESP=$(curl -s -X POST "$BASE/api/runs/$RUN_ID/gate/propose" -H 'Content-Type: application/json' -d '{"confidence":0.9}')
echo "$PROP_RESP" | jq . 2>/dev/null || echo "$PROP_RESP"
PROP_ID=$(echo "$PROP_RESP" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('proposal') or {}).get('id',''))" 2>/dev/null || echo "")

if [ -n "$PROP_ID" ]; then
  echo "PROP_ID=$PROP_ID"
  echo
  echo "-> Jury (optional — shows budget/scientific/engineering/business votes)"
  curl -s -X POST "$BASE/api/approvals/$PROP_ID/jury" -H 'Content-Type: application/json' -d '{}' | jq . 2>/dev/null || true

  echo
  echo "-> Approve (chairman)"
  curl -s -X POST "$BASE/api/approvals/$PROP_ID/approve" -H 'Content-Type: application/json' -d '{"decided_by":"chairman","reason":"curl demo approve ideation"}' | jq . 2>/dev/null || true

  echo
  echo "-> Run now at:"
  curl -s "$BASE/api/runs/$RUN_ID" | jq '.current_stage_id, .state' 2>/dev/null || curl -s "$BASE/api/runs/$RUN_ID"
fi

echo
echo "-> Budget report"
curl -s "$BASE/api/budget/report"

echo
echo "-> Schedule a meeting"
curl -s -X POST "$BASE/api/meetings" -H 'Content-Type: application/json' \
  -d '{"agenda_md":"Ideation review: is the problem real?","participants":["scientific","business","management"]}' | jq . 2>/dev/null || true

echo
echo "Done. Visit $BASE for HTML console, $BASE/docs for Swagger, $BASE/metrics for Prometheus."
