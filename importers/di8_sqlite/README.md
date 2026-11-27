# di8-import

An independent program (its own environment, not part of the uv workspace; it imports no DIX code)
that loads a **DesInventar 8 SQLite database** covering one unit of a dix region - a city's own
inventory, such as IDIGER's Bogotá - under that unit. It writes only through the dix REST APIs
(Geography and Damages write endpoints), so the services must be running.

```
cd importers/di8_sqlite
uv run di8-import --sqlite C:\etc\Bogota --region COL --under 11001 --source IDIGER \
    --source-name "IDIGER Bogotá (DesInventar)" --supersede [--dry-run]
```

| Option | |
|---|---|
| `--sqlite` | `desinventar.db`, or its folder with the `geocarto0N` shapefiles |
| `--region`, `--under` | the DIX region and the unit the database covers (geo_id or code: `11001` = Bogotá) |
| `--source`, `--source-name` | short id (record and effect ids, `grp_info`) and the text written in `sources` |
| `--supersede` | the region's other published records in the unit over the cards' period get status `revision` |
| `--dry-run` | reads everything and calls only GET endpoints |
| `--geo-url`, `--dmg-url`, `--token` | default `http://127.0.0.1:9004`, `:9002`; env `DIX_GEO_URL`, `DIX_DMG_URL`, `DIX_TOKEN` |
| `--report` | JSON report (default `di8-import-<source>.json`) |

What it does:

- **Geography.** The database's levels become the region's next levels under the unit (Bogotá is
  COL level 2: Localidad -> level 3, UPZ -> 4, Barrio/Vereda -> 5). A unit's code is the unit's
  code + the DesInventar code (`11001` + `0109` = UPZ `110010109`). Boundaries come from the
  shapefiles, read in order from the `.shp` (IDIGER's `geocarto01.shx` is damaged), matched by
  the column holding the DesInventar codes, else by name ("Rural - " prefix dropped) within the
  parent unit found by location. Without a `.prj` the coordinates must be longitude/latitude.
- **Effects.** The standard DesInventar fields go to the base effects the region links, through
  their DesInventar variables (`eff_deaths`, `eff_withdeaths`...), as DIX_ETL does: -1 means
  "there were, number unknown". Extra (EEF) fields are mapped in `EEF` by label: deaths and
  injured of children / adults to the base disaggregations, the rest to region-defined effects
  `<REG>=<source>_eefNNN` (human effects, assets, money or indicators), which are added to the
  region's links. Text and date fields ("Fin de evento", "Recomendaciones") go to the comments.
  A label missing from `EEF` stops the run.
- **Datacards.** One record per card, id = uuid5 of the source and `DisasterId`, so a re-run only
  sends the cards not in DIX yet. The hazard type comes from `EVENTS` (DesInventar code or Spanish
  name, the HIPs COL's importers use); an event not there is Societal. `grp_info` starts with
  `source:<SOURCE>`, so DIX_ETL's `reclassify` leaves these records alone. READY cards are drafts.
- **--supersede.** Records set to `revision` are out of every analysis but stay in the database;
  their ids are in the report (`superseded.record_ids`). Set them back to `published` to undo.
  The UNGRD and RUD importers leave records that are not published as they are.

IDIGER Bogotá (2026-11-18): 191,469 cards 2002-01-01 to 2016-02-07; see `docs/HANDOFF.md` section 53.
