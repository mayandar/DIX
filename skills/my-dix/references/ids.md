# OSSO DIX ids and codes

Checked against the live servers (catalogue `hips2.1.0`). When in doubt, look up rather than
guess: `search_hips`, `get_hip`, `analysis_options`, `list_references`.

## Human effects (`analyze(target="human", humaneff_ids=[...])`)

Headline (standard) indicators; pass one id for one indicator.

| id | indicator | `summarize_impacts` field |
| --- | --- | --- |
| `a2a_tot` | Deaths | `deaths` |
| `a3a_tot` | Missing | `missing` |
| `b2_tot` | Injured or ill | `injured` |
| `victims` | Directly affected (victims) | part of `directaffected` |
| `b4_tot` | Living in destroyed dwellings | part of `directaffected` |
| `b5_tot` | Livelihoods affected | part of `directaffected` |
| `indaffected` | Indirectly affected | part of `indirectaffected` |
| `b3_tot` | Living in damaged dwellings | part of `indirectaffected` |
| `evacuated` | Evacuated | `evacuated` |
| `relocated` | Relocated | `relocated` |

Sendai A-1 = deaths + missing (`a2a_tot` + `a3a_tot`); B-1 = directly affected.
Breakdowns (`a2a_male`, `a2a_children`...) and region fields (`COL=...`) exist but are not headline:
never add them to the totals above.

## Assets (`analyze(target="assets", asset_ids=[one id], metric=...)`)

Standard assets (a region's own fields have ids like `COL=idiger_eef004`; list them with the
dashboard or the Damages REST API `/dmg/v1/assets?reg_id=COL`).

| id | asset | sector |
| --- | --- | --- |
| `C4` | Houses, dwellings | 0203 Housing |
| `C2C` | Crops (hectares) | 0101 Agriculture |
| `C2L` | Livestock | 0101 Agriculture |
| `C2FO` | Forest | 0101 Agriculture |
| `C2A` | Aquaculture | 0101 Agriculture |
| `C5A` | Health center | 0201 Health |
| `C5B` | Education center | 0202 Education |
| `C5C_road` | Road | 0301 Transportation |
| `C6D` / `C6F` | Cultural heritage, fixed / movable | 0204 Culture |
| `dis3`...`dis484` | detailed crops (FAO), factories, utilities, transport... | |

Sectors (`sector_ids`, `target="sectors"`): `01` Productive (`0101` Agriculture, `0102` Industry),
`02` Social (`0201` Health, `0202` Education, `0203` Housing, `0204` Culture), `03` Infrastructures
(`0301` Transportation, `0302` Energy, `0303` Information and Communication, `0304` Water,
`0305` Sanitation), `04` Cross-cutting (`0403` Governance, `0405` Disaster Risk Management).

## Hazards (HIPs): types and clusters

| Type (level 1) | Clusters (level 2) |
| --- | --- |
| `hips210_1042` Meteorological and Hydrological (MH) | `1071` Convective-related, `1073` Particle-related, `1079` Wind/pressure-related, `1076` Precipitation-related, `1077` Temperature-related, `1072` Water-related, `1074` Marine-related, `1078` Terrestrial |
| `hips210_1041` Geological (GH) | `1068` Seismic, `1069` Volcanic, `1742` Ground Failure, `1070` Other Geohazard |
| `hips210_1037` Biological (BI) | `1053` Infectious Diseases, `1844` Specific Infectious Diseases, `1054` Animal Infectious Diseases, `1046` Insect-related, `1052` Plant Diseases, `1743` Other Biological |
| `hips210_1039` Environmental (EN) | `1065` Environmental Degradation |
| `hips210_1044` Technological (TL) | `1088` Cyber, `1086` Construction/Structural Failure, `1089` Industrial Failure, `1093` Transportation Accidents, `1090` Waste, `1084` Radiation |
| `hips210_1043` Societal (SO) | `1080` Conflict, `1081` Post-Conflict, `1082` Behavioural |
| `hips210_1038` Chemical (CH) | `1057`, `1061`, `1056`, `1843`, `1060`, `1058`, `1063` |
| `hips210_1040` Extraterrestrial (ET) | `1833` Space Weather, `1067` Extraterrestrial |

(Cluster ids also start with `hips210_`.) Common questions:

| In plain words | Use |
| --- | --- |
| floods (all kinds) | `hips210_1072` Water-related |
| landslides, mudflows, rockfalls | `hips210_1742` Ground Failure (or `hips210_94093` Gravitational Mass Movement only) |
| earthquakes | `hips210_78531` Earthquake (cluster `hips210_1068` Seismic) |
| volcanic | `hips210_1069` Volcanic |
| droughts | `hips210_78600` Drought |
| storms, tropical cyclones | `hips210_1079` Wind/pressure-related; `hips210_78622` Tropical Cyclone |
| heat and cold waves, frost | `hips210_1077` Temperature-related |
| wildfires | `hips210_78521` Wildfires (Environmental) |
| epidemics | `hips210_1053` Infectious Diseases (and `1844` for named diseases) |
| fires, explosions, spills | `hips210_1089` Industrial Failure |
| traffic and other transport accidents | `hips210_1093` Transportation Accidents |
| "natural hazards" | MH + GH (+ EN wildfires): pass the type ids together |

## References for rates and context (`my-dix-references`)

| ref_id | what | coverage |
| --- | --- | --- |
| `worldpop_population` | population by admin unit (1 km grid) | 2015-2030, admin levels 1-2, most countries |
| `worldpop_population_2000` | population, older series | 2000-2020 |
| `codps_population` | population (OCHA COD-PS) | countries with a COD-PS |
| `unpop_population` | total population (UN WPP) | national, by year |
| `rpop_dane` | population, DANE census 2018 projections | Colombia, municipalities only (use `aggregate_reference` for departments) |
| `wb_gdp_usd`, `wb_gdp_per_capita_usd` | GDP, GDP per capita (World Bank) | national |
| `wb_poverty_national`, `wb_gini` | poverty headcount, Gini | national |
| `lulc_*_ha` | land cover (ESRI Sentinel-2): crops, trees, built area... in ha | admin units |
| `chirps_precip_annual`, `chirps_precip_pentad` | rainfall (CHIRPS v3) | admin units; pentads via `get_reference_periods` |
| `acaps_isi`, `acaps_access` | INFORM severity, humanitarian access (ACAPS) | crisis countries |

`references_with_data(reg_id, geo_ids, year_from, year_to)` is the authority on what a region holds.

## Analytics methods (`my-dix-reports`, `run_analysis`)

| method | params | result |
| --- | --- | --- |
| `impact_trend` | `metric` (records, deaths, missing, injured, directaffected, indirectaffected, displaced, assets_destroyed, assets_damaged, economic_usd), `reg_id`, `year_from`, `year_to`, `hip_id`, `geo_id` | yearly series, OLS slope, r², relative change per year |
| `sendai_rates` | `reg_id`, `year_from`, `year_to`, `hip_id`, `geo_id`, **`population_ref`** | A-1 and B-1 per 100,000 by year |
| `normalized_by_unit` | `metric`, `level`, `reg_id`, `year_from`, `year_to`, **`population_ref`** | metric per 100,000 for each unit of the level |
