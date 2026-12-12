#!/bin/bash
# Runs the desk's exact statements against a throwaway in-memory database on its own port.
S=/home/charles/.sould/cache/surreal-3.1.4/surreal
PORT=19799
"$S" start memory --bind 127.0.0.1:$PORT --user probe --pass probe --log error > /dev/null 2>&1 &
DB=$!
trap 'kill $DB 2>/dev/null' EXIT
for i in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:$PORT/health && break; sleep 0.3; done
q() { curl -s -u probe:probe -H "Accept: application/json" -H "Surreal-NS: t" -H "Surreal-DB: t" -X POST http://127.0.0.1:$PORT/sql --data-binary "$1"; echo; }
q "DEFINE NAMESPACE IF NOT EXISTS t; USE NS t; DEFINE DATABASE IF NOT EXISTS t;" | cut -c1-200
echo "--- schema"
q "DEFINE TABLE IF NOT EXISTS desk_item SCHEMALESS;
DEFINE FIELD IF NOT EXISTS created_at ON desk_item TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS updated_at ON desk_item TYPE datetime DEFAULT time::now();
DEFINE INDEX IF NOT EXISTS desk_item_status ON desk_item FIELDS status;" | cut -c1-300
echo "--- create (two items)"
q "LET \$record = { kind: 'review', title: 'Count the paths', body: 'Count every path in the map.', author: 'claude-code', status: 'open', rounds: 0, replies: [], to: 'codex' };
CREATE desk_item:a1 CONTENT \$record RETURN AFTER;
LET \$r2 = { kind: 'task', title: 'Weekly income', body: 'Read the reports.', author: 'codex', status: 'open', rounds: 0, replies: [] };
CREATE desk_item:b2 CONTENT \$r2 RETURN AFTER;" | cut -c1-900
echo "--- list not closed, newest first"
q "SELECT * FROM desk_item WHERE status != 'closed' ORDER BY updated_at DESC LIMIT 30;" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d[0]['status'], [r['id'] for r in d[0]['result']])"
echo "--- mine for codex (expect a1 only), mine for claude-code (expect b2 only)"
for me in codex claude-code; do
q "LET \$me = '$me'; SELECT * FROM desk_item WHERE status != 'closed' AND ((author != \$me AND (to IS NONE OR to = \$me)) OR owner = \$me) ORDER BY updated_at DESC LIMIT 30;" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d[-1]['status'], [r['id'] for r in d[-1]['result']] if isinstance(d[-1]['result'],list) else d[-1]['result'])"
done
echo "--- reply appends, sets status and rounds"
q "LET \$reply = { author: 'codex', verdict: 'disagree', body: 'I count 145.', at: '2026-12-12T15:40:00Z' }; LET \$status = 'open'; LET \$rounds = 1;
UPDATE desk_item:a1 SET replies += \$reply, status = \$status, rounds = \$rounds, updated_at = time::now();
SELECT * FROM desk_item:a1;" | python3 -c "import sys,json; d=json.load(sys.stdin); r=d[-1]['result'][0]; print(d[-2]['status'], 'rounds', r['rounds'], 'replies', len(r['replies']), r['replies'][0]['author'], r['replies'][0]['verdict'])"
echo "--- claim: codex takes b2, then claude-code tries (owner must stay codex)"
q "LET \$me = 'codex'; UPDATE desk_item:b2 SET owner = \$me, status = 'claimed', updated_at = time::now() WHERE owner IS NONE OR owner = \$me;
LET \$me2 = 'claude-code'; UPDATE desk_item:b2 SET owner = \$me2, status = 'claimed', updated_at = time::now() WHERE owner IS NONE OR owner = \$me2;
SELECT owner, status FROM desk_item:b2;" | python3 -c "import sys,json; d=json.load(sys.stdin); print([x['status'] for x in d], d[-1]['result'])"
echo "--- close with Charles's words"
q "LET \$resolution = '146 stands.'; LET \$me = 'claude-code'; LET \$said = 'its 146';
UPDATE desk_item:a1 SET status = 'closed', resolution = \$resolution, closed_by = \$me, updated_at = time::now(), charles_said = \$said;
SELECT status, resolution, charles_said, closed_by FROM desk_item:a1;
SELECT * FROM desk_item WHERE status != 'closed' ORDER BY updated_at DESC LIMIT 30;" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d[-2]['result'], 'left open:', [r['id'] for r in d[-1]['result']])"
echo "--- a missing item returns nothing"
q "SELECT * FROM desk_item:nope;" | cut -c1-120
