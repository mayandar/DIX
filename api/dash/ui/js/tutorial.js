/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Embedded guide: a step-by-step tour that lights up each area of
 * the dashboard and explains it in plain words, then explains the advanced
 * options of the three graph windows (Time series, Multi-hazard, Spatial).
 * Opened with the "?" button of the top bar, or with the "?" of an analysis
 * window (it then starts at that window's open tab). English and Spanish,
 * following the dashboard's language (i18n.js currentLang).
 */

// Each step: chapter, an anchor (CSS selector, or a list whose boxes are joined)
// lit up when visible, and its text key. Steps without a visible anchor show
// in the middle of the screen.
const TUTORIAL_STEPS = [
  { ch: "areas", key: "welcome" },
  { ch: "areas", key: "targets", anchor: "#targetSelect" },
  { ch: "areas", key: "hazards", anchor: "#hipsTree", parent: true },
  { ch: "areas", key: "geography", anchor: "#geoTree", parent: true },
  { ch: "areas", key: "dates", anchor: ["#dateSlider", "#resetFiltersBtn"], parents: true },
  { ch: "areas", key: "totals", anchor: ["#hazardLevelSelect", "#temporalBucketSelect"], parents: true },
  // { ch: "areas", key: "ai", anchor: "#aiPromptInput", parent: true },  // AI Prompt hidden (index.html)
  { ch: "areas", key: "hazevents", anchor: "#hazMenuBtn" },
  { ch: "areas", key: "reference", anchor: "#refMenuBtn" },
  { ch: "areas", key: "settings", anchor: "#setupMenuBtn" },
  { ch: "areas", key: "map", anchor: "#map" },
  { ch: "areas", key: "classes", anchor: "#mapControls" },
  { ch: "areas", key: "ogc", anchor: "#ogcUrlBox" },
  { ch: "areas", key: "splitter", anchor: "#paneSplitter" },
  { ch: "areas", key: "records", anchor: "#recordsBar" },
  { ch: "areas", key: "by_geo", anchor: ".chart-card.sp-card" },
  { ch: "areas", key: "by_hazard", anchor: ".chart-card.mh-card" },
  { ch: "areas", key: "by_time", anchor: ".chart-card.ts-card" },
  { ch: "areas", key: "table", anchor: ".chart-card.results-table-card" },
  { ch: "areas", key: "reports", anchor: "#reportsToggleBtn" },
  { ch: "tools", key: "tools" },
  { ch: "tsa", key: "tsa_view", anchor: "#tsaPanel", tab: "view" },
  { ch: "tsa", key: "tsa_patterns", anchor: "#tsaPanel", tab: "patterns" },
  { ch: "tsa", key: "tsa_forecast", anchor: "#tsaPanel", tab: "forecast" },
  { ch: "tsa", key: "tsa_reference", anchor: "#tsaPanel", tab: "reference" },
  { ch: "mha", key: "mha_network", anchor: "#mhaPanel", tab: "network" },
  { ch: "mha", key: "mha_centrality", anchor: "#mhaPanel", tab: "centrality" },
  { ch: "mha", key: "mha_cascade", anchor: "#mhaPanel", tab: "cascade" },
  { ch: "mha", key: "mha_flows", anchor: "#mhaPanel", tab: "flows" },
  { ch: "spa", key: "spa_common", anchor: "#spaPanel" },
  { ch: "spa", key: "spa_proximity", anchor: "#spaPanel", tab: "proximity" },
  { ch: "spa", key: "spa_weights", anchor: "#spaPanel", tab: "weights" },
  { ch: "spa", key: "spa_correlation", anchor: "#spaPanel", tab: "correlation" },
  { ch: "tools", key: "end" },
];

// Text: title and HTML body per step, plus the chrome. Plain words first; the
// technical name, when there is one, in parentheses.
const TUTORIAL_TEXT = {
  en: {
    _guide: "Guide",
    _open: "Guide: what each part of the dashboard does",
    _help_window: "Explain the options of this window",
    _next: "Next", _back: "Back", _close: "Close", _done: "Done",
    _of: "{i} of {n}",
    _ch_areas: "The dashboard, area by area",
    _ch_tools: "Graph tools: the advanced options",
    _ch_tsa: "Time series analysis",
    _ch_mha: "Multi-hazard analysis",
    _ch_spa: "Spatial analysis",
    _keys: "Arrow keys move between steps; Esc closes.",

    welcome: ["Welcome", `<p>This dashboard answers simple questions about disasters:
      <b>what</b> was damaged, <b>where</b>, <b>when</b> and <b>by which hazards</b>.</p>
      <p>You ask on the <b>left</b> (what to measure and which disasters), and the answer appears on the
      <b>map</b> in the middle and in the <b>graphs</b> on the right. Every change updates everything.</p>
      <p>This guide walks through each area, then explains the advanced options of the graphs.
      Use the list above to jump to a topic. The <b>?</b> button opens it again at any time.</p>`],
    targets: ["1. What to measure (Targets)", `<p>Pick <b>one</b> thing to count:</p><ul>
      <li><b>Sectors</b>: how many days services (health, education, water…) were disrupted.</li>
      <li><b>Assets</b>: things damaged or destroyed (houses, schools, roads…) in a sector. Under the asset,
        <b>Total</b> or <b>Economic</b> alone, or <b>Damaged</b> and <b>Destroyed</b>, each alone or both added up.</li>
      <li><b>Human effect</b>: deaths, missing, injured, affected people… The first effect of the list is
        selected when you choose it.</li>
      <li><b>Total economic damage</b>: the money lost, in US dollars or local currency.</li>
      <li><b>Disaster Severity Index</b>: one score mixing people, deaths, crops, houses and money, to
        compare disasters of very different kinds.</li></ul>
      <p>Some targets open a list below them to choose the exact item.</p>`],
    hazards: ["2. Which hazards", `<p>Tick the kinds of hazard to include: floods, droughts, earthquakes…
      They are grouped from general to specific (type, cluster, specific hazard).</p>
      <p>Nothing ticked means <b>all</b> hazards.</p>`],
    geography: ["3. Where", `<p>Choose the places to look at. Type in the box to find a place quickly.
      Choosing a province, for example, limits everything to that province.</p>`],
    dates: ["4. When, and starting over", `<p><b>Period</b>: drag the two handles to limit the disasters
      to a period; at first it covers all dates. Over long spans the handles move by months: the
      <b>magnifier</b> zooms the slider to the period picked, so it can be narrowed day by day, and the
      <b>back arrow</b> returns to the complete period.</p>
      <p><b>Reset</b> clears every choice and goes back to the start.</p>`],
    totals: ["5. How to group the totals (Totalization)", `<p>Decide how the results are broken down:</p><ul>
      <li><b>Hazards</b>: by hazard: broad type, cluster or specific hazard.</li>
      <li><b>Geographic levels</b>: by country, province, municipality…</li>
      <li><b>Temporality</b>: by year, month, pentad (five days, as the CHIRPS rainfall) or day, or by <i>season</i>: for example "Monthly" puts all
        the Januaries together, to see in which months disasters hit hardest.</li></ul>
      <p>"(none)" means no grouping. The table and the graphs follow these choices.</p>`],
    ai: ["6. Ask in your own words (AI Prompt)", `<p>Write a question as you would ask a colleague, for example
      <i>"deaths from floods since 2015 by province"</i>, and press Enter.</p>
      <p>The answer opens in a panel. It can also set up the dashboard for you, so you can keep exploring
      from there.</p>`],
    hazevents: ["6. Hazardous events", `<p>The triangle button, left of the Reference, lists the region's
      hazardous events (GDACS earthquake, cyclone, flood and drought footprints). Select one or more: they are
      drawn on the map, over your query. Check <b>Use in the query</b> and the query takes the places they touch
      (at the geographic level) and the period from the first start to the last end. <b>Clear</b> removes them.</p>
      <p>The button beside each event shows its hazard, period, source, severity and countries. Signed-in editors
      also edit or delete it there, and add events with <b>+ New event</b>: the hazard type at least, the start
      year at least, the source, and optionally a footprint drawn on the map or loaded from a GeoJSON file.</p>
      <p>In <b>Reports</b>, the <b>Hazardous events</b> button (beside References and Functions) lists them all with
      filters and shows each one with its footprint. Editors import events there from GDACS, USGS earthquakes or
      NASA EONET: <b>Import from repositories</b> searches one (nothing is stored), then imports the records you
      check.</p>`],
    reference: ["7. Compare with another figure (Reference)", `<p>The chart-and-line button left of the "?" adds a
      second variable that does not come from the disaster records: population, minimum wage… and its year.</p>
      <p>The graphs add it on a second axis. When it has values below the country level, the map can be
      <b>multivariate</b>: the colours stay the damage, and a circle in each place, bigger for a larger value,
      shows the reference. It helps to judge damages <b>in proportion</b>: many deaths in a big city is not the
      same as in a small village.</p>`],
    settings: ["8. Settings", `<p>The gear holds: <b>Login</b> (for protected data), <b>Regions</b>
      (the countries analysed; several can be analysed together), <b>Language</b> and day/night
      <b>Theme</b>.</p>`],
    map: ["9. The map", `<p>Each place is coloured by the value of what you measure: the stronger the colour,
      the larger the value. The legend tells what each colour means.</p>`],
    classes: ["10. Map colours (Classification)", `<p>How the values are cut into colour steps:</p><ul>
      <li><b>Quantile</b>: each colour gets the same number of places. Good for ranking.</li>
      <li><b>Natural breaks</b>: cuts where the values jump. A good default.</li>
      <li><b>Geometric</b>: for values where a few places are huge and most are small.</li>
      <li><b>Arithmetic</b>: steps of equal size.</li></ul>
      <p><b>Ranges</b> is the number of colours (3 to 7); <b>Color</b> the base colour.
      The ▾ hides or shows the box.</p>`],
    ogc: ["11. Link for GIS software", `<p>A web address with the same data as the map, in a standard format
      (OGC API Features). Paste it in QGIS or ArcGIS to use the data there. <b>Copy</b> it or
      <b>Open</b> it in a new tab.</p>`],
    splitter: ["12. More room for the map or the graphs", `<p>Drag this separator left or right. A double
      click puts it back.</p>`],
    records: ["13. The records", `<p>How many disaster records match your question.</p><ul>
      <li><b>Show records</b> lists them one by one: date, hazard, place and every effect stored for each
        (people, damaged assets, disruptions, economic and other losses).</li>
      <li><b>Download Excel</b> saves everything stored about them.</li></ul>`],
    by_geo: ["14. Graph by geography", `<p>The total for each place, largest first. The list left of the
      title (<b>× Hazards</b>) splits each bar by hazard, at the Hazards level of the Totalization.</p>
      <p>The small icon next to the title opens the <b>Spatial analysis</b>. The corner button
      (<b>focus</b>) gives the graph the whole column and opens its tools; press it again, or Esc,
      to go back.</p>`],
    by_hazard: ["15. Graph by hazard", `<p>The total for each hazard, at the Hazards level of the
      Totalization (Specific Hazard when none). Each hazard keeps its colour in the other graphs.</p>
      <p>Its icon opens the <b>Multi-hazard analysis</b>: how hazards trigger one another.</p>`],
    by_time: ["16. Graph over time", `<p>How the total changes over time, following the Temporality chosen
      above. The list left of the title draws one line per place (<b>× Geography</b>) or per hazard
      (<b>× Hazards</b>): the 10 largest, the rest in "Other".</p><p>Its icon opens the <b>Time series analysis</b>: trends, seasons and forecasts.</p>`],
    table: ["17. The numbers (table)", `<p>The figures behind the graphs, grouped by the last grouping you
      changed. Prev / Next move between pages.</p>`],
    reports: ["18. Reports", `<p>Writes reports beside the dashboard, in the report itself: click a title
      or a text to change it, point at a block for its tools (move, size, edit, delete). <b>+ Current view</b>
      adds the dashboard's map, a graph, the table or a <b>headline figure</b> (the total); <b>+ Text</b> adds a
      callout. <b>Infographic</b> gives the report a header with kicker and headline and lays the blocks out as
      cards; <b>Preview</b> shows it as its readers will. Export it as PDF, an image or a document.
      <b>Back to Query</b> returns here.</p>`],
    tools: ["The graph tools", `<p>Each of the three graphs has a window of advanced tools. Open it with the
      icon next to the graph's title, or with the graph's focus button.</p><ul>
      <li>The windows float: drag them by their title.</li>
      <li>Their numbered tabs are steps: go in order the first time.</li>
      <li>Results are drawn on the graph (and, for the spatial tools, on the map) and read in plain
        figures under the options. Hover over a figure for its explanation.</li>
      <li><b>Reset</b> puts the default options back; <b>Export CSV</b> saves the numbers.</li>
      <li>The <b>?</b> in a window brings you to its explanation here.</li></ul>
      <p>The next steps explain each option. If the window is open, it is lit up beside the text.</p>`],

    tsa_view: ["Time series · 1. View", `<p><b>Periods</b></p><ul>
      <li><b>Regroup into</b>: joins small periods into bigger ones (months into years), by
        <i>sum</i> (add them), <i>mean</i> (average), <i>maximum</i>, <i>minimum</i>, or
        <i>periods with values</i> (how many had disasters).</li>
      <li><b>Show</b>: only the last 12, 24… periods, to focus on recent times.</li>
      <li><b>Periods without data</b>: the series always runs over every period of the query's dates.
        A period with no records is left <i>blank</i>, a gap in the line, so the lack of data shows; or
        counted <i>as 0</i>, a quiet period, which suits sums and averages. Trends and forecasts always
        read a blank as 0.</li></ul>
      <p><b>Series</b></p><ul>
      <li><b>Combine into one total</b>: adds all the lines into one.</li>
      <li><b>Values</b>: <i>Cumulative</i> (running total: how much so far); <i>Moving average</i>
        (smooths the ups and downs; <i>window</i> = how many periods are averaged); <i>Change</i> and
        <i>% change from previous period</i> (is it growing?); <i>% of the total</i> (each period's share);
        <i>Index, mean = 100</i> (110 means 10% above the usual); <i>z-score</i> (how unusual a period is:
        beyond 2 or -2 is rare).</li></ul>
      <p><b>Chart</b>: lines, areas, bars or stacked bars. <b>Logarithmic scale</b> when one huge disaster
        flattens all the others.</p>
      <p><b>Summary</b>: key figures of the series (totals, averages, trend tests, the largest values and
        how often such values come back).</p>`],
    tsa_patterns: ["Time series · 2. Patterns", `<p>Choose one pattern to look for; the graph draws it and
      the answer is written below.</p><ul>
      <li><b>Trend</b>: is it going up or down in the long run? The trend line can be <i>straight</i> or
        <i>smoothed</i> (follows slow bends).</li>
      <li><b>Seasonality</b>: does it repeat every year in the same months (a rainy season)? Needs monthly
        periods.</li>
      <li><b>Cyclical</b>: slower waves of several years without a fixed calendar (for example El Niño).</li>
      <li><b>Noise</b>: what is left once trend, season and cycle are taken out. Shows the periods that stand
        out as exceptional.</li>
      <li><b>Stationarity</b>: does the series keep the same average and spread over time? If not, compare
        periods and read forecasts with care.</li></ul>`],
    tsa_forecast: ["Time series · 3. Forecast", `<p>Projects the series forward. <b>Forecast with</b>:</p><ul>
      <li><b>Automatic</b>: tries every method on the past and keeps the one that would have guessed best.
        The easiest choice.</li>
      <li><b>Historical mean</b>: the future is like the average past.</li>
      <li><b>Naive</b>: the future is like the last period. <b>Drift</b>: the last value plus the usual
        change.</li>
      <li><b>Seasonal naive</b>: like the same month last year.</li>
      <li><b>Linear trend</b>: continues the straight trend line.</li>
      <li><b>Exponential smoothing</b>: an average that weighs recent periods more. <b>Holt</b> adds a
        trend that slowly flattens; <b>Holt-Winters</b> adds the seasons too.</li></ul>
      <p><b>Periods ahead</b>: how far to look. <b>Interval</b>: the shaded band where future values
        should fall with 80–99% chance; higher % = wider band.</p>
      <p>Disasters are irregular: a forecast is a guide for planning, not a promise.</p>`],
    tsa_reference: ["Time series · 4. Reference", `<p>Needs a Reference variable chosen in the top bar.</p><ul>
      <li><b>Series per reference (rate)</b>: divides by the reference, per 1, 100… 1,000,000. Example:
        deaths per 100,000 inhabitants, fair between big and small places.</li>
      <li><b>Draw what the reference explains</b>: a line of what the series would be if it only followed
        the reference; the gap is what the reference does not explain.</li>
      <li><b>Lags</b>: does one move <i>after</i> the other (damages two months after the rains)?
        <i>up to</i> = how many periods apart to look (0 = automatic). Read on <i>the changes</i>
        when both simply grow over time, to avoid false matches.</li></ul>`],

    mha_network: ["Multi-hazard · 1. Network", `<p>Hazards can trigger others: an earthquake can cause a
      landslide or a tsunami. This window shows that web of "can cause" links from the hazard catalogue,
      with the damages of your query. Its graph takes the place of the By hazard graph while open.</p>
      <p><b>Causal links</b> (all tabs): <i>all of the catalogue</i>, or only <i>between hazards with
        damages</i> in your query.</p>
      <p><b>Network</b>: every specific hazard on a circle, grouped by type; a line where one can cause
        another; bigger circles carry more damage. Hover or click a hazard to see its links.
        <b>Bundling</b> gathers the lines into bundles to make the picture cleaner.</p>`],
    mha_centrality: ["Multi-hazard · 2. Centrality", `<p>Ranks the hazards. <b>Rank by</b>:</p><ul>
      <li><b>Connections</b>: how many links it has; <b>Hazards it causes</b> / <b>that cause it</b>:
        only the outgoing / incoming ones.</li>
      <li><b>Betweenness</b>: how often it is the bridge in the chain between two other hazards.</li>
      <li><b>PageRank</b>: important because important hazards lead to it.</li>
      <li><b>Closeness</b>: how few steps it takes to reach the rest.</li>
      <li><b>Own damages</b>: damage recorded for the hazard itself.</li>
      <li><b>Damages downstream / upstream</b>: damage of the hazards it can trigger / that can trigger it.</li>
      <li><b>Driver score</b>: the damage of its direct effects credited to it (shared when an effect has
        several causes). High = a hazard worth preventing because of what it sets off.</li></ul>`],
    mha_cascade: ["Multi-hazard · 3. Cascade", `<p>Follows one <b>Hazard</b>: on the left what can cause it,
      on the right what it can cause, step by step, with the damages along the way.</p><ul>
      <li><b>Steps</b>: how far to follow the chain (1 to 4).</li>
      <li><b>Path to</b>: the shortest chain from this hazard to another one.</li></ul>
      <p>Click a hazard in the graph to move the cascade to it.</p>`],
    mha_flows: ["Multi-hazard · 4. Flows", `<p>A table from type to type of hazard: rows <i>cause</i>,
      columns <i>are caused</i>. <b>Cells show</b> the number of causal links or the damages carried
      along them. Click a cell to list its links.</p>`],

    spa_common: ["Spatial analysis · common options", `<p>Looks at the places themselves: distances, who
      neighbours whom, and whether high values sit together.</p><ul>
      <li><b>Draw on</b>: show the result on <i>the map</i>, on <i>the bar graph</i>, or both.</li>
      <li><b>Analyse</b> (only with a Reference variable): <i>the target</i>, <i>the reference</i>,
        <i>target per reference</i> (a rate, per 1… 1,000,000), or <i>target net of the reference</i>:
        what is left once the reference is accounted for, which shows places hit harder (or less) than
        expected.</li></ul>`],
    spa_proximity: ["Spatial analysis · 1. Proximity", `<p>How far every place is from one of them, and how the
      values change with distance. <b>Origin</b>: the starting place (or click it on the map).</p>
      <p><b>Distance</b>: <i>Euclidean</i>, in a straight line (km); <i>Network</i>, passing only through
        neighbouring places (km); or <i>borders crossed</i>. There are no roads in the data: the network goes
        from centre to centre of places that touch.</p>`],
    spa_weights: ["Spatial analysis · 2. Weights", `<p>Decides who counts as a <b>neighbour</b>; step 3 uses it.
      Click a place on the map to list its neighbours.</p><ul>
      <li><b>Border or corner</b> (queen): places that touch, even at one point.</li>
      <li><b>Shared border</b> (rook): only places sharing a stretch of border.</li>
      <li><b>Nearest neighbours</b>: the <i>k</i> closest places, touching or not (good for islands).</li>
      <li><b>Distance band</b>: every place within <i>band</i> km.</li>
      <li><b>Inverse distance</b>: everyone counts, the closer the more; <i>power</i> = how fast it fades.</li></ul>
      <p><b>Row-standardised</b>: each place's neighbours weigh 1 in total, so places with many neighbours do
        not count more. <b>Bar graph shows</b>: how many neighbours places have, or each value next to its
        neighbours' average.</p>`],
    spa_correlation: ["Spatial analysis · 3. Correlation", `<p>Do similar values sit together (clusters), apart
      (scattered), or anywhere (random)?</p><ul>
      <li><b>Values</b>: <i>logarithm</i> when a few places have huge values.</li>
      <li><b>Significance</b>: how strict the test is; 0.01 is the strictest (fewer chance findings).</li>
      <li><b>Against the neighbours' other variable</b> (with a Reference): compares the target here with the
        reference around it.</li>
      <li><b>Local map</b>: <i>Local Moran clusters</i> finds high places among high ones (hot clusters),
        low among low, and odd ones out (high among low, low among high). <i>Hot and cold spots</i>
        (Getis-Ord Gi*) marks areas where high or low values concentrate.</li></ul>`],
    end: ["That's all", `<p>Start simple: a target, a hazard, a place. Then group the totals, and open the graph
      tools when you want to go deeper.</p><p>The <b>?</b> buttons bring this guide back.</p>`],
  },

  es: {
    _guide: "Guía",
    _open: "Guía: qué hace cada parte del tablero",
    _help_window: "Explicar las opciones de esta ventana",
    _next: "Siguiente", _back: "Atrás", _close: "Cerrar", _done: "Listo",
    _of: "{i} de {n}",
    _ch_areas: "El tablero, área por área",
    _ch_tools: "Herramientas de los gráficos: las opciones avanzadas",
    _ch_tsa: "Análisis de series de tiempo",
    _ch_mha: "Análisis multiamenaza",
    _ch_spa: "Análisis espacial",
    _keys: "Las flechas pasan de un paso a otro; Esc cierra.",

    welcome: ["Bienvenida", `<p>Este tablero responde preguntas sencillas sobre los desastres:
      <b>qué</b> se dañó, <b>dónde</b>, <b>cuándo</b> y <b>por cuáles amenazas</b>.</p>
      <p>Se pregunta a la <b>izquierda</b> (qué medir y cuáles desastres) y la respuesta aparece en el
      <b>mapa</b> del centro y en los <b>gráficos</b> de la derecha. Cada cambio actualiza todo.</p>
      <p>Esta guía recorre cada área y luego explica las opciones avanzadas de los gráficos. Use la lista
      de arriba para saltar a un tema. El botón <b>?</b> la abre de nuevo en cualquier momento.</p>`],
    targets: ["1. Qué medir (Objetivos)", `<p>Elija <b>una</b> cosa para contar:</p><ul>
      <li><b>Sectores</b>: cuántos días se interrumpieron los servicios (salud, educación, agua…).</li>
      <li><b>Activos</b>: lo dañado o destruido (viviendas, escuelas, vías…) en un sector. Bajo el activo,
        <b>Total</b> o <b>Económico</b> solos, o <b>Dañados</b> y <b>Destruidos</b>, cada uno solo o ambos sumados.</li>
      <li><b>Efecto humano</b>: muertos, desaparecidos, heridos, afectados… Al elegirlo queda seleccionado
        el primer efecto de la lista.</li>
      <li><b>Daño económico total</b>: el dinero perdido, en dólares o en moneda local.</li>
      <li><b>Índice de severidad</b>: una sola cifra que mezcla personas, muertes, cultivos, viviendas y
        dinero, para comparar desastres muy distintos.</li></ul>
      <p>Algunos objetivos abren una lista debajo para escoger el elemento exacto.</p>`],
    hazards: ["2. Cuáles amenazas", `<p>Marque los tipos de amenaza a incluir: inundaciones, sequías,
      sismos… Van de lo general a lo específico (tipo, grupo, amenaza específica).</p>
      <p>Sin nada marcado se incluyen <b>todas</b>.</p>`],
    geography: ["3. Dónde", `<p>Escoja los lugares a mirar. Escriba en la casilla para encontrar un lugar
      rápido. Al escoger un departamento, por ejemplo, todo se limita a ese departamento.</p>`],
    dates: ["4. Cuándo, y volver a empezar", `<p><b>Periodo</b>: arrastre las dos manijas para limitar los
      desastres a un periodo; al inicio abarca todas las fechas. En lapsos largos las manijas avanzan por
      meses: la <b>lupa</b> acerca el control al periodo elegido, para afinarlo día a día, y la
      <b>flecha atrás</b> vuelve al periodo completo.</p>
      <p><b>Restablecer</b> borra todas las elecciones y vuelve al inicio.</p>`],
    totals: ["5. Cómo agrupar los totales (Totalización)", `<p>Decida cómo se desglosan los resultados:</p><ul>
      <li><b>Amenazas</b>: por amenaza: tipo general, grupo o amenaza específica.</li>
      <li><b>Niveles geográficos</b>: por país, departamento, municipio…</li>
      <li><b>Temporalidad</b>: por año, mes, pentada (cinco días, como la lluvia de CHIRPS) o día, o por <i>estación</i>: por ejemplo "Mensual" junta todos
        los eneros, para ver en qué meses golpean más los desastres.</li></ul>
      <p>"(ninguno)" es sin agrupar. La tabla y los gráficos siguen estas elecciones.</p>`],
    ai: ["6. Pregunte con sus palabras (IA)", `<p>Escriba una pregunta como se la haría a un colega, por
      ejemplo <i>"muertes por inundaciones desde 2015 por departamento"</i>, y presione Enter.</p>
      <p>La respuesta se abre en un panel. También puede dejar el tablero listo para seguir explorando
      desde ahí.</p>`],
    hazevents: ["6. Eventos peligrosos", `<p>El botón del triángulo, a la izquierda de la Referencia, lista los
      eventos peligrosos de la región (huellas de sismos, ciclones, inundaciones y sequías de GDACS). Elija uno o
      varios: se dibujan en el mapa, sobre su consulta. Marque <b>Usar en la consulta</b> y la consulta toma los
      lugares que tocan (en el nivel geográfico) y el periodo del primer inicio al último fin. <b>Limpiar</b> los
      quita.</p>
      <p>El botón junto a cada evento muestra su amenaza, periodo, fuente, severidad y países. Los editores con
      sesión iniciada también lo editan o eliminan allí, y agregan eventos con <b>+ Nuevo evento</b>: al menos el
      tipo de amenaza, al menos el año de inicio, la fuente y, si quieren, una huella dibujada en el mapa o
      cargada de un archivo GeoJSON.</p></p>
      <p>En <b>Reportes</b>, el botón <b>Eventos peligrosos</b> (junto a Referencias y Funciones) los lista todos con
      filtros y muestra cada uno con su huella. Los editores importan eventos allí desde GDACS, sismos del USGS o
      NASA EONET: <b>Importar de repositorios</b> busca en uno (nada se guarda) y luego importa los registros que
      marque.`],
    reference: ["7. Comparar con otra cifra (Referencia)", `<p>El botón de barras y línea a la izquierda del "?"
      agrega una segunda variable que no viene de los registros de desastres: población, salario mínimo… y su año.</p>
      <p>Los gráficos la añaden en un segundo eje. Si tiene valores por debajo del nivel nacional, el mapa puede
      ser <b>multivariado</b>: los colores siguen siendo el daño y un círculo en cada lugar, más grande para un
      valor mayor, muestra la referencia. Sirve para juzgar los daños <b>en proporción</b>: muchas muertes en una
      gran ciudad no es lo mismo que en un pueblo.</p>`],
    settings: ["8. Configuración", `<p>El engranaje contiene: <b>Ingresar</b> (para datos protegidos),
      <b>Regiones</b> (los países analizados; se pueden analizar varios juntos), <b>Idioma</b> y
      <b>Tema</b> día/noche.</p>`],
    map: ["9. El mapa", `<p>Cada lugar se colorea según el valor de lo que mide: entre más fuerte el color,
      mayor el valor. La leyenda dice qué significa cada color.</p>`],
    classes: ["10. Colores del mapa (Clasificación)", `<p>Cómo se cortan los valores en pasos de color:</p><ul>
      <li><b>Cuantiles</b>: cada color recibe el mismo número de lugares. Bueno para ordenar.</li>
      <li><b>Cortes naturales</b>: corta donde los valores saltan. Buena opción por defecto.</li>
      <li><b>Geométrica</b>: cuando unos pocos lugares tienen valores enormes y la mayoría pequeños.</li>
      <li><b>Aritmética</b>: pasos del mismo tamaño.</li></ul>
      <p><b>Rangos</b> es el número de colores (3 a 7); <b>Color</b>, el color base. El ▾ oculta o muestra
      la caja.</p>`],
    ogc: ["11. Enlace para programas SIG", `<p>Una dirección web con los mismos datos del mapa, en un formato
      estándar (OGC API Features). Péguela en QGIS o ArcGIS para usar los datos allí. <b>Copiar</b> o
      <b>Abrir</b> en una pestaña nueva.</p>`],
    splitter: ["12. Más espacio para el mapa o los gráficos", `<p>Arrastre este separador a izquierda o
      derecha. Un doble clic lo devuelve a su lugar.</p>`],
    records: ["13. Los registros", `<p>Cuántos registros de desastres cumplen su pregunta.</p><ul>
      <li><b>Ver registros</b> los lista uno por uno (fecha, amenaza, lugar, muertes…).</li>
      <li><b>Descargar Excel</b> guarda todo lo almacenado sobre ellos.</li></ul>`],
    by_geo: ["14. Gráfico por geografía", `<p>El total de cada lugar, de mayor a menor. La lista a la
      izquierda del título (<b>× Amenazas</b>) divide cada barra por amenaza, al nivel de Amenazas de la
      Totalización.</p>
      <p>El icono junto al título abre el <b>Análisis espacial</b>. El botón de la esquina (<b>enfocar</b>)
      da al gráfico toda la columna y abre sus herramientas; otra vez, o Esc, para volver.</p>`],
    by_hazard: ["15. Gráfico por amenaza", `<p>El total de cada amenaza, al nivel de Amenazas de la
      Totalización (amenaza específica si no hay). Cada amenaza conserva su color en los otros gráficos.</p>
      <p>Su icono abre el <b>Análisis multiamenaza</b>: cómo unas amenazas desencadenan otras.</p>`],
    by_time: ["16. Gráfico en el tiempo", `<p>Cómo cambia el total en el tiempo, según la Temporalidad
      elegida arriba. La lista a la izquierda del título dibuja una línea por lugar (<b>× Geografía</b>) o
      por amenaza (<b>× Amenazas</b>): las 10 mayores, el resto en "Otros".</p><p>Su icono abre el <b>Análisis de series de tiempo</b>: tendencias, estaciones y
      pronósticos.</p>`],
    table: ["17. Las cifras (tabla)", `<p>Los números detrás de los gráficos, agrupados por la última
      agrupación que cambió. Anterior / Siguiente pasan de página.</p>`],
    reports: ["18. Informes", `<p>Escribe informes junto al tablero, en el propio informe: haga clic en un
      título o un texto para cambiarlo, señale un bloque para ver sus herramientas (mover, tamaño, editar,
      borrar). <b>+ Current view</b> agrega el mapa del tablero, un gráfico, la tabla o una <b>cifra
      destacada</b> (el total); <b>+ Text</b> agrega un recuadro de texto. <b>Infographic</b> da al informe una
      cabecera con antetítulo y titular y ordena los bloques como tarjetas; <b>Preview</b> lo muestra como lo
      verán sus lectores. Se exporta como PDF, imagen o documento. <b>Volver a la consulta</b> regresa aquí.</p>`],
    tools: ["Las herramientas de los gráficos", `<p>Cada uno de los tres gráficos tiene una ventana de
      herramientas avanzadas. Se abre con el icono junto al título del gráfico o con su botón de enfocar.</p><ul>
      <li>Las ventanas flotan: arrástrelas por el título.</li>
      <li>Sus pestañas numeradas son pasos: la primera vez, sígalas en orden.</li>
      <li>Los resultados se dibujan en el gráfico (y, en el análisis espacial, en el mapa) y se leen en
        cifras debajo de las opciones. Pase el cursor sobre una cifra para ver su explicación.</li>
      <li><b>Restablecer</b> vuelve a las opciones por defecto; <b>Exportar CSV</b> guarda los números.</li>
      <li>El <b>?</b> de una ventana trae a su explicación aquí.</li></ul>
      <p>Los pasos siguientes explican cada opción. Si la ventana está abierta, se ilumina junto al texto.</p>`],

    tsa_view: ["Series de tiempo · 1. Vista", `<p><b>Periodos</b></p><ul>
      <li><b>Reagrupar en</b>: une periodos pequeños en otros más grandes (meses en años), por
        <i>suma</i>, <i>media</i> (promedio), <i>máximo</i>, <i>mínimo</i> o <i>periodos con valores</i>
        (cuántos tuvieron desastres).</li>
      <li><b>Mostrar</b>: solo los últimos 12, 24… periodos, para mirar lo reciente.</li>
      <li><b>Periodos sin datos</b>: la serie siempre recorre todos los periodos de las fechas de la
        consulta. Un periodo sin registros queda <i>en blanco</i>, un corte en la línea, para que se vea la
        falta de datos; o cuenta <i>como 0</i>, un periodo tranquilo, útil para sumas y promedios. Las
        tendencias y pronósticos siempre leen un blanco como 0.</li></ul>
      <p><b>Series</b></p><ul>
      <li><b>Combinar en un solo total</b>: suma todas las líneas en una.</li>
      <li><b>Valores</b>: <i>Acumulado</i> (total corrido: cuánto va); <i>Media móvil</i> (suaviza las
        subidas y bajadas; <i>ventana</i> = cuántos periodos se promedian); <i>Cambio</i> y <i>% de cambio
        frente al periodo anterior</i> (¿está creciendo?); <i>% del total</i> (la parte de cada periodo);
        <i>Índice, media = 100</i> (110 es 10% sobre lo usual); <i>puntaje z</i> (qué tan raro es un
        periodo: más allá de 2 o -2 es poco común).</li></ul>
      <p><b>Gráfico</b>: líneas, áreas, barras o barras apiladas. <b>Escala logarítmica</b> cuando un desastre
        enorme aplasta a todos los demás.</p>
      <p><b>Resumen</b>: cifras clave de la serie (totales, promedios, pruebas de tendencia, los valores más
        grandes y cada cuánto vuelven).</p>`],
    tsa_patterns: ["Series de tiempo · 2. Patrones", `<p>Elija un patrón a buscar; el gráfico lo dibuja y la
      respuesta se escribe debajo.</p><ul>
      <li><b>Tendencia</b>: ¿sube o baja a largo plazo? La línea puede ser <i>recta</i> o <i>suavizada</i>
        (sigue las curvas lentas).</li>
      <li><b>Estacionalidad</b>: ¿se repite cada año en los mismos meses (una temporada de lluvias)? Requiere
        periodos mensuales.</li>
      <li><b>Cíclico</b>: ondas más lentas, de varios años, sin calendario fijo (por ejemplo El Niño).</li>
      <li><b>Ruido</b>: lo que queda al quitar tendencia, estación y ciclo. Muestra los periodos
        excepcionales.</li>
      <li><b>Estacionariedad</b>: ¿la serie mantiene el mismo promedio y la misma dispersión en el tiempo? Si
        no, compare periodos y lea los pronósticos con cuidado.</li></ul>`],
    tsa_forecast: ["Series de tiempo · 3. Pronóstico", `<p>Proyecta la serie hacia adelante.
      <b>Pronosticar con</b>:</p><ul>
      <li><b>Automático</b>: prueba cada método con el pasado y se queda con el que mejor habría acertado.
        La opción más fácil.</li>
      <li><b>Media histórica</b>: el futuro se parece al promedio del pasado.</li>
      <li><b>Ingenuo</b>: el futuro se parece al último periodo. <b>Deriva</b>: el último valor más el cambio
        usual.</li>
      <li><b>Ingenuo estacional</b>: como el mismo mes del año anterior.</li>
      <li><b>Tendencia lineal</b>: continúa la línea recta de tendencia.</li>
      <li><b>Suavizamiento exponencial</b>: un promedio que pesa más lo reciente. <b>Holt</b> agrega una
        tendencia que se aplana poco a poco; <b>Holt-Winters</b> agrega además las estaciones.</li></ul>
      <p><b>Periodos adelante</b>: qué tan lejos mirar. <b>Intervalo</b>: la franja sombreada donde deberían
        caer los valores futuros con 80–99% de probabilidad; mayor % = franja más ancha.</p>
      <p>Los desastres son irregulares: un pronóstico es una guía para planear, no una promesa.</p>`],
    tsa_reference: ["Series de tiempo · 4. Referencia", `<p>Requiere una variable de Referencia elegida en la
      barra superior.</p><ul>
      <li><b>Serie por referencia (tasa)</b>: divide por la referencia, por 1, 100… 1.000.000. Ejemplo:
        muertes por cada 100.000 habitantes, justo entre lugares grandes y pequeños.</li>
      <li><b>Dibujar lo que explica la referencia</b>: una línea de lo que sería la serie si solo siguiera a
        la referencia; la diferencia es lo que la referencia no explica.</li>
      <li><b>Rezagos</b>: ¿una se mueve <i>después</i> de la otra (daños dos meses después de las lluvias)?
        <i>hasta</i> = cuántos periodos de distancia mirar (0 = automático). Léalos sobre <i>los
        cambios</i> cuando ambas simplemente crecen con el tiempo, para evitar falsas coincidencias.</li></ul>`],

    mha_network: ["Multiamenaza · 1. Red", `<p>Unas amenazas desencadenan otras: un sismo puede causar un
      deslizamiento o un tsunami. Esta ventana muestra esa red de vínculos "puede causar" del catálogo de
      amenazas, con los daños de su consulta. Mientras está abierta, su gráfico reemplaza el gráfico por
      amenaza.</p>
      <p><b>Vínculos causales</b> (todas las pestañas): <i>todo el catálogo</i>, o solo <i>entre amenazas
        con daños</i> en su consulta.</p>
      <p><b>Red</b>: cada amenaza específica sobre un círculo, agrupada por tipo; una línea donde una puede
        causar otra; los círculos más grandes cargan más daño. Pase el cursor o haga clic en una amenaza
        para ver sus vínculos. <b>Agrupamiento</b> junta las líneas en haces para limpiar la imagen.</p>`],
    mha_centrality: ["Multiamenaza · 2. Centralidad", `<p>Ordena las amenazas. <b>Ordenar por</b>:</p><ul>
      <li><b>Conexiones</b>: cuántos vínculos tiene; <b>Amenazas que causa</b> / <b>que la causan</b>: solo
        las salientes / entrantes.</li>
      <li><b>Intermediación</b>: cuántas veces es el puente en la cadena entre otras dos amenazas.</li>
      <li><b>PageRank</b>: importante porque amenazas importantes llevan a ella.</li>
      <li><b>Cercanía</b>: con cuán pocos pasos llega a las demás.</li>
      <li><b>Daños propios</b>: el daño registrado para la amenaza misma.</li>
      <li><b>Daños aguas abajo / arriba</b>: el daño de las amenazas que puede desencadenar / que pueden
        desencadenarla.</li>
      <li><b>Puntaje impulsor</b>: el daño de sus efectos directos que se le atribuye (repartido cuando un
        efecto tiene varias causas). Alto = una amenaza que vale la pena prevenir por lo que desata.</li></ul>`],
    mha_cascade: ["Multiamenaza · 3. Cascada", `<p>Sigue una <b>Amenaza</b>: a la izquierda lo que puede
      causarla, a la derecha lo que puede causar, paso a paso, con los daños en el camino.</p><ul>
      <li><b>Pasos</b>: hasta dónde seguir la cadena (1 a 4).</li>
      <li><b>Camino a</b>: la cadena más corta de esta amenaza a otra.</li></ul>
      <p>Haga clic en una amenaza del gráfico para mover la cascada a ella.</p>`],
    mha_flows: ["Multiamenaza · 4. Flujos", `<p>Una tabla de tipo a tipo de amenaza: las filas <i>causan</i>,
      las columnas <i>son causadas</i>. <b>Las celdas muestran</b> el número de vínculos causales o los daños
      que llevan. Haga clic en una celda para listar sus vínculos.</p>`],

    spa_common: ["Análisis espacial · opciones comunes", `<p>Mira los lugares mismos: distancias, quién es vecino
      de quién y si los valores altos se juntan.</p><ul>
      <li><b>Dibujar en</b>: el resultado en <i>el mapa</i>, en <i>el gráfico de barras</i> o en ambos.</li>
      <li><b>Analizar</b> (solo con una variable de Referencia): <i>el objetivo</i>, <i>la referencia</i>,
        <i>objetivo por referencia</i> (una tasa, por 1… 1.000.000) u <i>objetivo neto de la referencia</i>:
        lo que queda una vez descontada la referencia, que muestra lugares más (o menos) golpeados de lo
        esperado.</li></ul>`],
    spa_proximity: ["Análisis espacial · 1. Proximidad", `<p>Qué tan lejos está cada lugar de uno de ellos y cómo
      cambian los valores con la distancia. <b>Origen</b>: el lugar de partida (o haga clic en el mapa).</p>
      <p><b>Distancia</b>: <i>Euclidiana</i>, en línea recta (km); <i>Red</i>, pasando solo por lugares
        vecinos (km); o <i>fronteras cruzadas</i>. No hay vías en los datos: la red va de centro a centro de
        lugares que se tocan.</p>`],
    spa_weights: ["Análisis espacial · 2. Pesos", `<p>Decide quién cuenta como <b>vecino</b>; el paso 3 lo usa.
      Haga clic en un lugar del mapa para listar sus vecinos.</p><ul>
      <li><b>Borde o esquina</b> (reina): lugares que se tocan, aunque sea en un punto.</li>
      <li><b>Borde compartido</b> (torre): solo lugares que comparten un tramo de frontera.</li>
      <li><b>Vecinos más cercanos</b>: los <i>k</i> lugares más próximos, se toquen o no (bueno para
        islas).</li>
      <li><b>Banda de distancia</b>: todo lugar a menos de <i>banda</i> km.</li>
      <li><b>Distancia inversa</b>: todos cuentan, más entre más cerca; <i>potencia</i> = qué tan rápido se
        desvanece.</li></ul>
      <p><b>Estandarizado por fila</b>: los vecinos de cada lugar pesan 1 en total, para que los lugares con
        muchos vecinos no cuenten más. <b>El gráfico de barras muestra</b>: cuántos vecinos tienen los
        lugares, o cada valor junto al promedio de sus vecinos.</p>`],
    spa_correlation: ["Análisis espacial · 3. Correlación", `<p>¿Los valores parecidos se juntan (grupos), se
      separan (dispersos) o caen en cualquier parte (al azar)?</p><ul>
      <li><b>Valores</b>: <i>logaritmo</i> cuando unos pocos lugares tienen valores enormes.</li>
      <li><b>Significancia</b>: qué tan estricta es la prueba; 0,01 es la más estricta (menos hallazgos por
        azar).</li>
      <li><b>Contra la otra variable de los vecinos</b> (con Referencia): compara el objetivo aquí con la
        referencia alrededor.</li>
      <li><b>Mapa local</b>: <i>Grupos de Moran local</i> encuentra lugares altos entre altos (grupos
        calientes), bajos entre bajos y los que no encajan (alto entre bajos, bajo entre altos). <i>Puntos
        calientes y fríos</i> (Getis-Ord Gi*) marca zonas donde se concentran valores altos o bajos.</li></ul>`],
    end: ["Eso es todo", `<p>Empiece sencillo: un objetivo, una amenaza, un lugar. Luego agrupe los totales y
      abra las herramientas de los gráficos cuando quiera ir más a fondo.</p>
      <p>Los botones <b>?</b> traen esta guía de vuelta.</p>`],
  },
};

const Tutorial = {
  index: 0,
  el: null,

  tx(key) {
    const lang = (typeof currentLang !== "undefined" && TUTORIAL_TEXT[currentLang]) ? currentLang : "en";
    return TUTORIAL_TEXT[lang][key] || TUTORIAL_TEXT.en[key];
  },

  init() {
    // the "?" of the top bar, before the settings gear
    const gear = document.getElementById("setupMenu");
    if (gear) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "tutorialBtn";
      btn.className = "theme-toggle-btn tut-open-btn";
      btn.textContent = "?";
      btn.addEventListener("click", () => this.open(0));
      gear.parentNode.insertBefore(btn, gear);
      try { if (!localStorage.getItem("dixTutorialSeen")) btn.classList.add("tut-pulse"); } catch (e) { /* no pulse */ }
    }
    // a "?" in each analysis window: starts at the explanation of its open tab
    [["tsaPanel", "tsaCloseBtn"], ["mhaPanel", "mhaCloseBtn"], ["spaPanel", "spaCloseBtn"]].forEach(([panelId, closeId]) => {
      const close = document.getElementById(closeId);
      if (!close) return;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tsa-close tut-help-btn";
      b.textContent = "?";
      b.addEventListener("click", () => this.openFor(panelId));
      close.parentNode.insertBefore(b, close);
    });
    this.labels();
    const lang = document.getElementById("languageSelect");
    if (lang) lang.addEventListener("change", () => { this.labels(); if (this.el) this.render(); });
  },

  labels() {
    const btn = document.getElementById("tutorialBtn");
    if (btn) { btn.title = this.tx("_open"); btn.setAttribute("aria-label", this.tx("_guide")); }
    document.querySelectorAll(".tut-help-btn").forEach(b => {
      b.title = this.tx("_help_window"); b.setAttribute("aria-label", this.tx("_help_window"));
    });
  },

  openFor(panelId) {
    const panel = document.getElementById(panelId);
    const tab = panel && panel.querySelector(".tsa-tabs [role=tab].active");
    const sel = "#" + panelId;
    let i = TUTORIAL_STEPS.findIndex(s => s.anchor === sel && tab && s.tab === tab.dataset.tab);
    if (i < 0) i = TUTORIAL_STEPS.findIndex(s => s.anchor === sel);
    this.open(Math.max(0, i));
  },

  open(index) {
    try { localStorage.setItem("dixTutorialSeen", "1"); } catch (e) { /* not kept */ }
    document.getElementById("tutorialBtn")?.classList.remove("tut-pulse");
    if (!this.el) this.build();
    this.index = index;
    this.render();
    this.card.focus();
  },

  close() {
    if (!this.el) return;
    window.removeEventListener("resize", this.onResize);
    document.removeEventListener("keydown", this.onKey, true);
    this.el.remove();
    this.el = null;
    document.getElementById("tutorialBtn")?.focus();
  },

  build() {
    const el = document.createElement("div");
    el.className = "tut-root";
    el.innerHTML = `<div class="tut-block"></div><div class="tut-spot" hidden></div>
      <section class="tut-card" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="tutTitle">
        <header class="tut-head">
          <select class="tut-chapters lang-select"></select>
          <button type="button" class="tsa-close tut-x">&times;</button>
        </header>
        <h3 id="tutTitle" class="tut-title"></h3>
        <div class="tut-body"></div>
        <footer class="tut-foot">
          <span class="tut-count"></span>
          <button type="button" class="btn-secondary tut-back"></button>
          <button type="button" class="btn-primary tut-next"></button>
        </footer>
      </section>`;
    document.body.appendChild(el);
    this.el = el;
    this.spot = el.querySelector(".tut-spot");
    this.card = el.querySelector(".tut-card");
    el.querySelector(".tut-block").addEventListener("click", () => this.close());
    el.querySelector(".tut-x").addEventListener("click", () => this.close());
    el.querySelector(".tut-back").addEventListener("click", () => this.go(-1));
    el.querySelector(".tut-next").addEventListener("click", () => {
      if (this.index >= TUTORIAL_STEPS.length - 1) this.close(); else this.go(1);
    });
    el.querySelector(".tut-chapters").addEventListener("change", (e) => {
      this.index = TUTORIAL_STEPS.findIndex(s => s.ch === e.target.value);
      this.render();
    });
    this.onResize = () => this.place();
    this.onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.close(); }
      else if (e.target.closest && e.target.closest("select")) return;
      else if (e.key === "ArrowRight") { e.preventDefault(); this.go(1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); this.go(-1); }
    };
    window.addEventListener("resize", this.onResize);
    document.addEventListener("keydown", this.onKey, true);
  },

  go(delta) {
    const i = this.index + delta;
    if (i < 0 || i >= TUTORIAL_STEPS.length) return;
    this.index = i;
    this.render();
  },

  render() {
    const step = TUTORIAL_STEPS[this.index];
    const n = TUTORIAL_STEPS.length;
    const [title, body] = this.tx(step.key);
    const chapters = this.el.querySelector(".tut-chapters");
    chapters.innerHTML = ["areas", "tools", "tsa", "mha", "spa"]
      .map(c => `<option value="${c}">${this.tx("_ch_" + c)}</option>`).join("");
    chapters.value = step.ch;
    chapters.setAttribute("aria-label", this.tx("_guide"));
    this.el.querySelector(".tut-title").textContent = title;
    const bodyEl = this.el.querySelector(".tut-body");
    bodyEl.innerHTML = body + (this.index === 0 ? `<p class="tut-keys">${this.tx("_keys")}</p>` : "");
    bodyEl.scrollTop = 0;
    this.el.querySelector(".tut-count").textContent = this.tx("_of").replace("{i}", this.index + 1).replace("{n}", n);
    const back = this.el.querySelector(".tut-back");
    back.textContent = this.tx("_back");
    back.disabled = this.index === 0;
    this.el.querySelector(".tut-next").textContent = this.tx(this.index === n - 1 ? "_done" : "_next");
    this.el.querySelector(".tut-x").title = this.tx("_close");
    this.el.querySelector(".tut-x").setAttribute("aria-label", this.tx("_close"));
    // an open analysis window shows the tab being explained
    if (step.tab) {
      const panel = document.querySelector(step.anchor);
      const tabBtn = panel && !panel.hidden && panel.querySelector(`.tsa-tabs [data-tab="${step.tab}"]`);
      if (tabBtn && !tabBtn.classList.contains("active")) tabBtn.click();
    }
    this.place();
  },

  // The anchor's box (joined boxes for a list), or null when nothing is visible.
  anchorRect(step) {
    if (!step.anchor) return null;
    const sels = Array.isArray(step.anchor) ? step.anchor : [step.anchor];
    const lift = step.parent || step.parents;
    let box = null;
    sels.forEach(sel => {
      let node = document.querySelector(sel);
      if (node && lift) node = node.parentElement;
      if (!node || node.closest("[hidden]")) return;
      const r = node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      box = box ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top),
                    right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) }
                : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    return box;
  },

  place() {
    if (!this.el) return;
    const step = TUTORIAL_STEPS[this.index];
    const vw = window.innerWidth, vh = window.innerHeight, pad = 6, gap = 14, m = 10;
    const card = this.card;
    card.classList.toggle("tut-wide", !!step.tab || step.ch !== "areas");
    const r = this.anchorRect(step);
    this.el.classList.toggle("tut-dim", !r);
    if (!r) {
      this.spot.hidden = true;
      card.style.left = `${Math.max(m, (vw - card.offsetWidth) / 2)}px`;
      card.style.top = `${Math.max(m, (vh - card.offsetHeight) / 2)}px`;
      return;
    }
    const s = { left: Math.max(2, r.left - pad), top: Math.max(2, r.top - pad),
                right: Math.min(vw - 2, r.right + pad), bottom: Math.min(vh - 2, r.bottom + pad) };
    this.spot.hidden = false;
    Object.assign(this.spot.style, { left: `${s.left}px`, top: `${s.top}px`,
      width: `${s.right - s.left}px`, height: `${s.bottom - s.top}px` });
    // beside the lit area: right, left, below, above; else over its corner
    const cw = card.offsetWidth, ch = card.offsetHeight;
    const clampY = y => Math.min(Math.max(m, y), vh - ch - m);
    const clampX = x => Math.min(Math.max(m, x), vw - cw - m);
    let x, y;
    if (vw - s.right - gap >= cw + m) { x = s.right + gap; y = clampY(s.top); }
    else if (s.left - gap >= cw + m) { x = s.left - gap - cw; y = clampY(s.top); }
    else if (vh - s.bottom - gap >= ch + m) { x = clampX(s.left); y = s.bottom + gap; }
    else if (s.top - gap >= ch + m) { x = clampX(s.left); y = s.top - gap - ch; }
    else { x = clampX(s.right - cw - m); y = clampY(s.bottom - ch - m); }
    card.style.left = `${x}px`;
    card.style.top = `${y}px`;
  },
};

document.addEventListener("DOMContentLoaded", () => Tutorial.init());
