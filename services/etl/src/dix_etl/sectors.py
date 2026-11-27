# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: What a region-defined asset is (kind: a physical asset, or
# metadata / money / indicator / people / relief / response, kept out of the
# asset totals) and its sector, from its name, description and DesInventar
# variable: multilingual keywords (en, es, fr, pt) and the country variable
# codes seen in the assets review (2026-11-02; docs/reviews/effects).
import re
import unicodedata

# What a region "asset" really is. Anything but "asset" is kept out of the asset totals.
KINDS = [
    ("metadata", (r"\butm\b|\bhuso\b|auxid|\bext id\b|^id\b|\bid id\b|year event|\byear\b|event ?type|eventype|risk ?type|risktype|"
                 r"\bkib\b|jumlah kejadian|numof|kebele|\bzones?\b|districts?|villages?|vill affe|\bvlge\b|gn divisions|gn affe|serial|"
                 r"observ|accessible|tipol|\bage\b|\bstatus\b|durum|afectacion|is the tourism|istourism|extensive|figury|znacaj|vanredna|"
                 r"onplpu|numberofinfrastructurelost|hh:mm|\bhoras\b|\bfecha\b|fuentes de informacion|\bdate\b|"
                 r"tipo ?(de ?)?cultivo|affectedtype|damagedtype|\(text\)|\(yes/no\)")),
    ("indicator", r"per 100|relative to gdp|rainfall|rain fall|wind speed|win spe|\(mm\)|kph"),
    ("money", (r"\bvon0[0-9]\b|\bphr1[34]\b|\bimporte|\bmontant|subvencion|indemniz|\bprice\b|\bprecio|\bbudget|presupuesto|"
              r"\busd\b|\bdollars?\b|\bpesos\b|\bbirr\b|\briel\b|\bkip\b|\bkyat\b|\bfcfa\b|\bcfa\b|\btugrik|"
              r"euro|ext perdidas|perdas agricolas|\bloss\b|losses|\bloss \d|ext loss|ext los |\bloos |economic|\brs\b|lbp|szl|\$|amount|payment|"
              r"\bcosts?\b|\bcosto|expense|donation|valor|value|monto|dala|reported|propertydamage|cash|\bks\)|togrog")),
    ("relief", (r"\(cant(idad)?\)|\bkit\b|colchon|catre|hamaca|sabana|sobrecama|toldillo|\bsacos\b|cemento|tejas|blanket|matt?ress|\btents?\b|"
               r"distributed|pulses|hay bales|new structures|relief|idp camp|beneficiar|\brel eme")),
    ("response", r"involved|\bworked\b"),
    ("people", (r"\bng0[0-9]+\b|b 1a|total affected|\bkids?\b|children|chldrn|\bwomen\b|\bwmn\b|\bmen\b|ninas|ninos|survivor|cases|population ?affected|"
               r"populationaffected|\bhuman\b|deaths?|killed|injured|njured|blesse|deces|olumler|yaralilar|evakuisani|preseljeni|"
               r"ugrozeni|zrtve|bolesni|nastradali|obitos|\bhurt\b|suffer|vict|\bhh\b|diarrh|malaria|food poison|redeye|"
               r"haemorhagic|typiod|snake|respiration|drown|\bsaved\b|vaccinated|families|\bfamily\b|burnt (boy|girl)|boy burnt|girl burnt|fallecidos")),
]

ANIMALS = (r"\b(livestock|animals?|cattle|cows?|camels?|horses?|goats?|sheep|pigs?|poultry|chickens?|ducks?|buffalo\w*|"
           r"rabbits?|wildlife|bees?|hives?|vacas|cabras|porcinos)\b|\bmal\b|амьтан|ကၽြဲ|ၾကက္|ႏြား|ဘဲ|ဆိတ္|၀က္|نفوق")

# Country codes seen in the variables (SRB, TUR, KHM, BTN, MNG, LKA, numbered DELTA codes...), before the general rules.
CODES = [
    ("0201", r"\byt0[0-9]+\b|bolnic|\bdzo\b|\bjzo\b|\bjzu\b|\bamb\b|socstrhc|\bbhu\b|hospitais|fdzo|fjzo|fjzu|famb"),
    ("0202", r"\bgd0[0-9]+\b|skole|socstr sch"),
    ("0203", r"\b(semi )?permanent (damaged|destroyed)\b|permanentdamaged|temporary destroyed|kuce|ger affected|ger burnt|building affected|case incendiee|\bfield xls 240\b"),
    ("0204", r"chorten|lhakhang|dzong"),
    ("0301", r"\bgt0[0-9]+\b|bicycle|ferry|\bf?u?o?most\b|fmost|fomost|fumost|putevi|pruge"),
    ("0302", r"\btt0[23]\b|\bcn0[0-9]\b|petrol"),
    ("0304", r"pipeline|\bf?voda\b|fvoda|pocos"),
    ("030503", r"gutter"),
    ("0101", (r"\btlb?0[0-9]+\b|\bnn[0-9]+\b|\bts0[0-9]+\b|\bdel0[0-9]\b|\bphr1[0-9]\b|simsim|soya|cabbage|onion|groundnut|tomato|\byams\b|pet dead|pet deseased|sume|usevi|stoka|watergate|wway|irregation|anicut|ani da|anic|tanks affected|no tank|loos tank|rfps|out boa|craft|\brnr\b|fences|"
             r"sty affected|mowing|apiar|\bpeas?\b|grenier|foret|mangrove|seagrass|\bpool\b|"
             r"(damaged|destryd|total) (17\d|18\d|49\d|50\d|51[0-7])\b")),
    ("0102", r"\bxd0[0-9]\b|\bf?trg\b|ftrg|turizam|rudar|isyeri|\bbs(d|hgh|low|medum|nd)\b|auto camp|(damaged|destryd|total) 519"),
    ("0403", r"kamu binasi|publcb|socstr pubuilding|\brpb\b|fasum|gov si|centros comunitarios"),
    ("0405", r"wetland|wsyscomdam"),
]

# Order matters: the first match wins (specific before general).
RULES = [
    ("030503", r"waste|garbage|rubbish|basura|residuos?|desechos|d[eé]chets|lixo|ordures"),
    ("0305", r"sewer|sewage|alcantarill|desag[uü]e|letrin|latrin|sanit|saneamiento|toilet|wc\b|drenaje|drainage|egout|assainis|esgoto|septic|fosa"),
    ("0304", (r"aqueduct|acueduct|water ?(supply|system|point|source|tank|well|pump|pipe|network|scheme)|agua potable|abastecimiento|"
             r"\bpozos?\b|\bwells?\b|borehole|cistern|cisterna|tanque|reservoir|reservorio|dep[oó]sito de agua|\bpotable|"
             r"fontes? (de )?agua|fontesagua|adduction|\beau\b|captaci|bocatoma|\bwater\b|\bagua\b|\bnuoc\b|nuoc sach")),
    ("0302", (r"electri|energ|power|\bpostes?\b|\bpoles?\b|transformer|transformador|substation|generator|generador|"
             r"\bluz\b|alumbrado|lighting|solar|hydro ?power|turbine|\belec\b|\bfuel\b")),
    ("0303", r"\btt0[5-7]\b|telecom|telephon|tel[eé]fono|phone|communic|comunicaci|antenn?a|radio|internet|\bmobile\b|cable|broadcast|telegraph|\bpost office"),
    ("0201", (r"hospital|health|salud|sa[uú]de|sant[eé]|clinic|cl[ií]nica|dispensar|medical|m[eé]dic|puesto de salud|centro de salud|"
             r"maternit|pharmac|farmacia|ambulanc|\byte\b|\bbenh vien")),
    ("0202", (r"school|escuel|escola|[eé]cole|educa|colegio|classroom|\baulas?\b|college|universit|kindergarten|preschool|"
             r"\bjardin infantil|\btruong\b|liceo|\blyc[eé]e|teacher|alunos|students?|library|biblioteca")),
    ("0204", (r"church|iglesia|igreja|[eé]glise|temple|templo|pagoda|mosque|mezquita|mesquita|chapel|capilla|cultural|cultura|"
             r"heritage|patrimoni|museum|museo|monument|\bculto|religious|religios|cemeter|cementerio|\bwat\b|shrine|worship")),
    ("0203", (r"house|housing|dwelling|vivienda|casas?\b|hogar|homes?\b|logement|maison|habitation|habita[cç]|moradia|residen|"
             r"\bnha\b|shelters? destroyed|huts?\b|roof|techo|\btoit|apartment|apartamento|building.{0,20}residential")),
    ("0301", (r"\broads?\b|road|carretera|camino|\bv[ií]as?\b|\bvia\b|street|calle|highway|autopista|estrada|routes?\b|\bpistes?\b|"
             r"bridges?|puentes?|\bponts?\b|\bpontes?\b|culvert|alcantarilla de paso|rail|ferrocarril|railway|train|vehic|veh[ií]cul|"
             r"\bcars?\b|\btrucks?\b|\bbus\b|\bboats?\b|barco|lancha|canoe|\bships?\b|vessel|airport|aeropuerto|aerodrom|\bports?\b|\bpuerto|"
             r"\bportos\b|harbour|harbor|muelle|wharf|jetty|\bpier\b|transport|\bkm\b|tunnel|t[uú]nel|pasarela|footbridge|\btrails?\b|sender")),
    ("0101", (r"crop|cultivo|cosecha|harvest|hect|\bha\b|\bmz\b|manzana|farm|granja|finca|agric|agr[ií]col|agropec|livestock|ganado|"
             r"cattle|cows?\b|vacas?|bovin|oxen|buffalo|sheep|ovej|goats?|cabras?|pigs?|cerdos?|porcin|poultry|chicken|gallina|aves|"
             r"ducks?|horses?|caballos?|camels?|mules?|donkey|burros?|animal|fish|pesca|peces|aquacult|acuicult|\bponds?\b|estanque|forest|"
             r"bosque|tree|[aá]rbol|timber|madera|pasture|pasto|grazing|irrigat|riego|canal de riego|seed|semilla|rice|arroz|paddy|"
             r"maize|ma[ií]z|corn\b|wheat|trigo|bean|frijol|fr[ij]ol|coffee|caf[eé]|cocoa|cacao|banana|banano|platano|pl[aá]tano|"
             r"sugar|ca[nñ]a|potato|papa|patata|cassava|yuca|mandioca|vegetable|hortaliza|fruit|fruta|orchard|vine|vi[nñ]a|olive|"
             r"cereal|millet|mijo|sorghum|sorgo|\btea\b|rubber|cotton|algod|tobacco|tabaco|hives?|colmena|apicult|\bbarns?\b|\bsilos?\b|"
             r"granary|grain|granos|storage of crops|food stock|\bstock\b|\blua\b|\brau\b|hoa mau|gia suc|gia cam|\btrau\b|\blon\b|"
             r"\bvit\b|\bcay\b|\bruong\b|\bperdues\b|\bperdidos\b|ovacado|avocado")),
    ("0102", (r"industr|factor|f[aá]brica|usine|commerc|comercio|shop|store|tienda|almac[eé]n|market|mercado|march[eé]|business|"
             r"empresa|negocio|enterprise|hotel|restaurant|kiosk|kiosco|warehouse|bodega|mill\b|molino|workshop|taller|mine\b|mina\b|"
             r"quarr|cantera|\bsalt\b|\bnha may")),
    ("0403", (r"government|gobierno|gouvern|govern|public building|edificio p[uú]blico|municipal|alcald|mairie|prefect|administr|"
             r"office|oficina|bureau|police|polic[ií]a|court|tribunal|prison|c[aá]rcel|military|militar|army|barrack|cuartel|"
             r"public|p[uú]blic|\bcommune\b|tru so|community (hall|center|centre)|centro comunal|sal[oó]n comunal")),
    ("0405", (r"dyke|dike|dique|levee|embankment|terraplen|retaining wall|muro de contenci|gabion|gavi[oó]n|flood (wall|defen|protect)|"
             r"defensa|protecci[oó]n|protective|seawall|breakwater|rompeolas|shelter|albergue|refugio|evacuation cent|early warning|"
             r"alerta temprana|fire ?station|bomberos|\bdams?\b|\bpresas?\b|represa|embalse|barrage|sluice|compuerta|\bcanal")),
]


def norm(text: str) -> str:
    text = unicodedata.normalize("NFKD", text or "")
    return "".join(c for c in text if not unicodedata.combining(c)).lower().replace("_", " ")


def asset_kind(name: str, description: str, var: str) -> tuple[str, str]:
    """(kind, keyword): asset, or metadata / indicator / money / relief / response / people."""
    text = norm(f"{name} {description} {var}")
    for kind, rx in KINDS:
        m = re.search(rx, text)
        if m:
            if kind == "people" and re.search(ANIMALS, text):
                return "asset", ""  # dead / lost / sick animals are livestock
            return kind, m.group(0).strip()
    return "asset", ""


def asset_sector(name: str, description: str, var: str) -> tuple[str, str]:
    """(sector id, the keyword that decided it); ('04', '') when nothing matches."""
    text = norm(f"{name} {description} {var.replace('ext_', '')}")
    for sector, rx in CODES + RULES:
        m = re.search(rx, text)
        if m:
            return sector, m.group(0).strip()
    return "04", ""
