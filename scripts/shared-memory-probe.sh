#!/usr/bin/env bash
# Runs the exact statements the 1.0 shared-memory code sends (provenance stamp, privacy class,
# provenance read, dispute marking, the restricted desk filter) against a throwaway in-memory
# SurrealDB, so the SQL is proven on the real engine and not only on test doubles.
# Touches nothing in the live memory. Needs the SurrealDB binary Sould already downloaded.
set -u
S="${SURREAL_BIN:-$HOME/.sould/cache/surreal-3.1.4/surreal}"
PORT=19798
"$S" start memory --bind 127.0.0.1:$PORT --user probe --pass probe --log error > /dev/null 2>&1 &
DB=$!
trap 'kill $DB 2>/dev/null' EXIT
for i in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:$PORT/health && break; sleep 0.3; done
q() { curl -s -u probe:probe -H "Accept: application/json" -H "Surreal-NS: t" -H "Surreal-DB: t" -X POST http://127.0.0.1:$PORT/sql --data-binary "$1"; echo; }
show() { python3 -c "import sys,json; d=json.load(sys.stdin); print([x['status'] for x in d]); print(json.dumps(d[-1]['result'], default=str)[:700])"; }
q "DEFINE NAMESPACE IF NOT EXISTS t; USE NS t; DEFINE DATABASE IF NOT EXISTS t;" > /dev/null
q "DEFINE TABLE IF NOT EXISTS memory SCHEMALESS; DEFINE TABLE IF NOT EXISTS contradicts TYPE RELATION IN memory OUT memory; DEFINE TABLE IF NOT EXISTS desk_item SCHEMALESS;
CREATE memory:old1 SET text = 'the map has 145 paths';
CREATE memory:new1 SET text = 'the map has 146 paths';
CREATE memory:imp1 SET text = 'his agency pays the bills';" > /dev/null

echo "--- privacy class set once (second writer does not change it)"
q "LET \$privacy = 'business'; UPDATE memory:imp1 SET privacy = \$privacy WHERE privacy IS NONE;
LET \$p2 = 'legal'; UPDATE memory:imp1 SET privacy = \$p2 WHERE privacy IS NONE;
SELECT privacy FROM memory:imp1;" | show

echo "--- full stamp for an imported item, then a second author cannot take it over"
q "LET \$author = 'astra'; LET \$status = 'assumed'; LET \$source = 'chatgpt-memory'; LET \$odate = '2025-03-14'; LET \$conf = 0.8;
UPDATE memory:imp1 SET author = \$author, verify_status = \$status, origin_source = \$source, original_date = \$odate, imported_at = time::now(), contributor_confidence = \$conf, charles_confirmed = true WHERE author IS NONE;
LET \$a2 = 'codex'; UPDATE memory:imp1 SET author = \$a2, verify_status = 'verified' WHERE author IS NONE;
SELECT author, author_model, verify_status, privacy, origin_source, original_date, imported_at, charles_confirmed, contributor_confidence FROM memory:imp1;" | show

echo "--- dispute: both marked, tied by an edge, neither removed"
q "LET \$other = 'memory:old1'; UPDATE memory:new1 SET verify_status = 'disputed', disputed_with = \$other;
LET \$o2 = 'memory:new1'; UPDATE memory:old1 SET verify_status = 'disputed', disputed_with = \$o2;
RELATE memory:new1->contradicts->memory:old1;
SELECT id, text, verify_status, disputed_with FROM memory WHERE verify_status = 'disputed' ORDER BY id;" | show
q "SELECT count() FROM contradicts GROUP ALL;" | show

echo "--- restricted desk list for astra (expect d1 and d4 only)"
q "CREATE desk_item:d1 SET title = 'for astra', author = 'claude-code', to = 'astra', status = 'open', updated_at = time::now();
CREATE desk_item:d2 SET title = 'for codex', author = 'claude-code', to = 'codex', status = 'open', updated_at = time::now();
CREATE desk_item:d3 SET title = 'for anyone', author = 'claude-code', status = 'open', updated_at = time::now();
CREATE desk_item:d4 SET title = 'from astra', author = 'astra', to = 'claude-code', status = 'open', updated_at = time::now();
LET \$only = 'astra'; SELECT * FROM desk_item WHERE status != 'closed' AND (to = \$only OR author = \$only) ORDER BY updated_at DESC LIMIT 30;" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d[-1]['status'], sorted(r['id'] for r in d[-1]['result']))"

echo "--- provenance for several rows in one query (expect three rows, ids as table:key)"
q "SELECT id, author, verify_status, privacy FROM memory:old1, memory:new1, memory:imp1, memory:missing;" | show

echo "--- privacy tool statements: count by class, list unclassified, class several at once where none is set"
q "SELECT privacy, count() AS n FROM memory WHERE (status = 'active' OR status IS NONE) GROUP BY privacy;" | show
q "SELECT id, text FROM memory WHERE privacy IS NONE AND (status = 'active' OR status IS NONE) ORDER BY id LIMIT 1000 START 0;" | show
q "LET \$cls = 'business'; LET \$by = 'claude-code'; LET \$basis = 'probe';
UPDATE memory:old1, memory:new1, memory:imp1 SET privacy = \$cls, privacy_set_by = \$by, privacy_basis = \$basis WHERE privacy IS NONE;
SELECT id, privacy, privacy_set_by FROM memory ORDER BY id;" | show
