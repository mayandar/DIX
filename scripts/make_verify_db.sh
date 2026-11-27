#!/usr/bin/env bash
# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Builds the throwaway my-dix-verify database - my-dix schema, basic data and one
# region's records (default COL) copied read-only from the DIX_4 database DIX - to test
# Damages analysis against real data without loading records into my-dix. Drops my-dix-verify first.
#   bash scripts/make_verify_db.sh [REG]
#   DIX_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/my-dix-verify uv run pytest
REG=${1:-COL}
set -euo pipefail
PSQL="${PSQL:-/c/Program Files/PostgreSQL/16/bin/psql.exe}"; export PGPASSWORD=${PGPASSWORD:-postgres}
DB=my-dix-verify
cd "$(dirname "$0")/.."
"$PSQL" -U postgres -h localhost -d postgres -qc "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"
"$PSQL" -U postgres -h localhost -d $DB -q -v ON_ERROR_STOP=1 -f db/dix_schema.sql >/dev/null
cp(){
  "$PSQL" -U postgres -h localhost -d DIX -v ON_ERROR_STOP=1 -qc "\copy ($2) TO STDOUT" | \
  "$PSQL" -U postgres -h localhost -d $DB -v ON_ERROR_STOP=1 -q -c "SET session_replication_role = replica" -c "\copy $1 FROM STDIN"
  echo "ok $1"; }
cp geo.region       "SELECT * FROM public.region"
cp geo.layer_type   "SELECT * FROM public.layer_type"
cp geo.layers       "SELECT * FROM public.layers WHERE reg_id='$REG'"
cp geo.layer_data   "SELECT d.* FROM public.layer_data d JOIN public.layers l USING (lay_id) WHERE l.reg_id='$REG'"
cp dmg.catalogue    "SELECT * FROM public.catalogue WHERE id='hips2.1.0'"
cp dmg.groups       "SELECT * FROM public.groups WHERE cat_id='hips2.1.0'"
cp dmg.groups_edges "SELECT e.* FROM public.groups_edges e JOIN public.groups g ON g.id=e.source WHERE g.cat_id='hips2.1.0'"
cp dmg.sectors      "SELECT * FROM public.sectors"
cp dmg.assets       "SELECT * FROM public.assets"
cp dmg.humaneff     "SELECT * FROM public.humaneff"
cp dmg.regeffects   "SELECT * FROM public.regeffects"
R="SELECT rec_uuid FROM public.records WHERE reg_id='$REG'"
cp dmg.records      "SELECT rec_uuid,reg_id,serial,year,month,day,sources,card_usereff,status,created,updated,eff_econusd,eff_econlcu,eff_other,eff_withother,card_version,duration,extid,card_userdate FROM public.records WHERE reg_id='$REG'"
cp dmg.damages      "SELECT * FROM public.damages WHERE record_id IN ($R)"
cp dmg.human        "SELECT * FROM public.human WHERE record_id IN ($R)"
cp dmg.disruptions  "SELECT * FROM public.disruptions WHERE record_id IN ($R)"
cp dmg.georecord    "SELECT * FROM public.georecord WHERE record_id IN ($R)"
cp dmg.groupsrecord "SELECT gr.* FROM public.groupsrecord gr JOIN public.groups g ON g.id=gr.grp_id AND g.cat_id='hips2.1.0' WHERE gr.record_id IN ($R)"
"$PSQL" -U postgres -h localhost -d $DB -qc "REFRESH MATERIALIZED VIEW dmg.record_impacts" -c "ANALYZE"
"$PSQL" -U postgres -h localhost -d $DB -tAc "SELECT 'records '||count(*) FROM dmg.records UNION ALL SELECT 'damages '||count(*) FROM dmg.damages UNION ALL SELECT 'human '||count(*) FROM dmg.human"
