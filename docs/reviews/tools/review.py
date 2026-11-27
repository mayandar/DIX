# Review of DIX HIPs classifications against DesInventar event and cause.
# Expected HIP per event (multilingual patterns + overrides), refined by cause
# for disease and generic events; each region/event/cause/HIP combination is
# graded ok / wrong / fallback / vague / sibling / non-hazard / unknown-event.
import collections
import csv
import json
import re
import sys
import unicodedata

sys.stdout.reconfigure(encoding="utf-8")
SP = sys.argv[1]
H = {r["id"]: r for r in csv.DictReader(open(SP + "/hips.csv", encoding="utf-8"))}
P = lambda n: f"hips210_{n}"
def chain(h):
    out = []
    while h in H:
        out.insert(0, h); h = H[h]["parent_id"]
    return out
def path(h): return " / ".join(H[x]["name"].replace("&amp;", "&") for x in chain(h))

def key(s):
    s = unicodedata.normalize("NFC", (s or "").strip().lower())
    return re.sub(r"\s+", " ", s)

NONE = "NONE"      # not a hazard (drowning, search, rescue...): Societal fallback is the convention
UNK = "UNKNOWN"    # generic event (other, otro...): hazard only from the cause
# (regex, expected HIP) - first match wins; order from specific to general
PAT = [
    # explicit non-hazards and generic
    (r"^(otro|other|others|autres?|outro|seluk|lainnya|diğer|остало|اخرى|ساير|other_ac|2|w|النوهَّ|эко. изменение атмосферы|null|)$", UNK),
    (r"drown|ahogamiento|noyade|boğulma|inmersi|غرق شدگی|^الغرق$|^غرق$|b[uú]squeda|rescate|traslados|desaparecido|mahsur|murder|home accident|سقوط الى بئر|طلق ناري|perdition en mer|intervention en mer|jeomedikal|perubahan iklim|slippery road|وفاة/مصاب", NONE),
    (r"famine|hambruna|kıtlık|hunger|food insecurity|malnutrition", UNK),
    # biological
    (r"chol[eé]ra|colera", P(78402)), (r"m[ae]l[ae]ria", P(78444)), (r"meningit", P(78437)), (r"rougeole|measles|الحصبة", P(78436)),
    (r"fievre jaune|yellow fever", P(78442)), (r"monkey ?pox", P(78411)), (r"aflatoxin", P(78493)),
    (r"yellow rust|maladie foliaire|plant disease|болезни растений", P(78397)), (r"rice yellow mottle", P(78398)),
    (r"variole aviaire|epizoot|livestock disease|animal disease|малын халдварт|инфекции животных", P(78410)),
    (r"acridien|locust|criquet|ravagers", P(78387)),
    (r"plag|^peste$|(?<!tem)pest|insect|armyworm|army worm|mealy|coleopt|chenille|vermin|rongeur|^rat$|rate in field|granivores|infestation aviaire|^birds$|ສັດຕູພືດ|آفات|^آفت$|најезда|សត្វល្អិត", P(78386)),
    (r"mauvaises herbes", P(78389)),
    (r"snake", P(78390)),
    (r"animal|animau|fauna|hippo|elephant|wild animals|shark|ຊ້າງ|attaque", P(78391)),
    (r"food poison|intoxica|zehirlenme", P(78403)),
    (r"epid[eé]m|pandem|outbreak|^disease|وباء|епидем|инфекции людей|хүний халдварт|ພະຍາດລະບາດ|ជំងឺរាតត្បាត|بيماري مسري", P(1053)),
    (r"biol[oó]gi|biološka|бiolo|биолошка|بيولوجي|كارثة بيولوجية|biological migration", P(1037)),
    # geological
    (r"tsunami|تسونامي|tidal wave", P(78569)),
    (r"lahar", P(78543)), (r"volc|erup|letusan|ativid", P(1069)),
    (r"liquef|licuaci|روانگرايي", P(78552)),
    (r"subsiden|hundimiento|просадка|^effondrement$", P(78554)),
    (r"sismo|seism|earthquake|quake|tremor|tremblement|terremoto|gempa|deprem|زلزال|زمین لرزه|земљотрес|землетрясение|газар хөдлөлт|nakdoko", P(78531)),
    (r"aluvi[oó]n|alluvi|huayco|detritos|escombros|debris|mud ?slide|mudflow|flujo lodo|çamur|napolo|сель|سيل جارف", P(94403)),
    (r"rock ?fall|kaya düşmesi|камнепад|обвал|انهيار صخور|boulder|eboulement", P(78562)),
    (r"landslid|land slide|deslizamiento|deslizamento|glissement|tanah longsor|heyelan|sạt lở|rai monu|оползень|клизиште|زمين لغزش|انهيار ارضي|انزلاق|ດິນເຈື່ອນ|earth slip|cutting failure", P(94093)),
    (r"avalanch|^alud|çığ|лавина|بهمن|цасны нуранги|انهيار جبلي", P(78615)),
    (r"coastal flood|high tide|maré alta", P(78569)),
    (r"coast|costa|côtière|litoral|erosão costeira|تآكل السواحل", P(78514)),
    (r"erosi|eross|erosão|socavamiento|bank|បាក់ច្រាំង", P(1070)),
    (r"sediment", P(1070)), (r"fissure", P(78553)), (r"mud volcano", P(1070)), (r"geo-geohazards", P(1041)),
    # meteorological and hydrological
    (r"glof", P(78578)), (r"прорыв плотин", P(78680)), (r"аварии коммунал", P(78649)), (r"^إعصار$", P(78622)), (r"затор", P(78590)),
    (r"подтопление грунт", P(78573)), (r"urban flood|depressao", P(78577)),
    (r"flash|fash|falsh|flsah|repentina|torrencial|torrential flow|torrent$|avenida|enxurrada|raudal|spate|cabeza de agua|lũ quét|سيول|سيولة|فيضان مفاجئ|سيل ناگهاني|бујични|ນ້ຳຖົ້ມຊູ", P(78571)),
    (r"coastal flood|high tide|maré alta", P(78569)),
    (r"surge|marejada|oleaje|houle|rough seas|high waves|laloran|gelombang|nước dâng|امواج عالية|montagne wave|tidal surge|tidal waves", P(78592)),
    (r"resaca|port area", P(1074)),
    (r"inunda|innond|inond|flood|banjir|cheia|riada|desbordamiento|lũ|sel / su|^سيل$|فيضان|ទឹកជំនន់|ນ້ຳຖ້ວມ|поплава|подтопление|паводок|үер|breach|stormy rains", P(94492)),
    (r"hurac|hurricane|typhoon|ouragan|bão|tropical|طوفان گونو|cyclone wind|ciclone tropical|^cyclones?$|^ciclone$|^ciclon$|cyclone & flood|cyclone and", P(78622)),
    (r"tornad|hortum|торнадо|زوبعة|lốc tố", P(78624)),
    (r"lightn|lighten|foudre|rayo|relâmpago|descarga|electrical storm|electric storm|tormenta el[eé]ctrica|thunder lighting|yıldırım|молния|រន្ទះ|ຟ້າຜ່າ", P(78567)),
    (r"thunder|tondering|orage|trovoada|гром|رعد|عاصفة رعدية|ລົມທ້ອງຖິ່ນ", P(78568)),
    (r"hail|granizo|granizada|grele|grêle|dolu|град|تگرگ|mưa đá", P(78601)),
    (r"sand ?storm|\bdust|غبار|عاصفة رملية|хүчтэй салхи шуурга", P(78580)),
    (r"blizzard|snow ?storm|winter storm|метель|снежная буря|کولاک|عاصفة ثلجية", P(78599)),
    (r"nevada|snow|neige|^kar$|снегопад|снежне", P(78603)),
    (r"gale", P(78619)),
    (r"wind|wnd|winst|vendaval|viento|vent|vientos|bura|anin bot|puting beliung|ветер|салхи|عاصفة رياح|رياح|تندباد|tempestade de vento", P(78625)),
    (r"tempest|tormenta|storm|tempête|tempete|fırtına|олуја|طوفان|عاصفة|ខ្យល់ព្យុះ|ພະຍູ", P(1079)),
    (r"heavy rain|rains?$|rainfall|rainstorm|lluvia|pluie|chuva|udan|yağış|киша|дождь|أمطار|بارش|ฝน|ຝົນ|хүйтэн бороо|gió mùa", P(94464)),
    (r"drought|sequ[ií]a|s[eé]cheresse|seca|kekeringan|kuraklık|dry spell|déficit hídrico|pauses pluvio|racionamiento|суша|جفاف|خشكسالي|រាំងស្ងួត|ແຫ້ງແລ້ງ", P(78600)),
    (r"heat|calor|chaleur|canicule|жара|موجة حارة", P(78612)),
    (r"cold|fr[ií][oa]|froid|frente fr|soğuk|không khí lạnh|ໄພໜາວ|موجة باردة|мороз|frostbite|зуд", P(78605)),
    (r"freezing rain", P(78609)), (r"заморозок", P(78607)),
    (r"helada|frost|gel$|^don$|صقيع|мраз|изморозь|يخ بندان", P(78611)),
    (r"rastapanje", P(78614)),
    (r"neblina|^fog$|^sis$|ضباب", P(78581)),
    (r"temp[ée]ratures extr", P(1077)),
    (r"heavy rainfall & strong winds", P(1042)),
    # environmental
    (r"deforest", P(78519)),
    (r"forest|for[eêô]t|fôret|forestal|feux|feu de|bush ?fire|wild ?fire|wf-wild|incendio de campo|interfase|steppe|queimadas|orman|kebakaran hutan|шумски|хээрийн түймэр|ойн түймэр|природный пожар|آتش سوزي جنگل|حريق غابات|ໄຟໄໝ້ປ່າ|végétation", P(78521)),
    (r"deforest", P(78519)), (r"dégradation des terres", P(78501)), (r"wetland|tourbe", P(78510)),
    (r"acid rain|asit", P(78598)), (r"hava kirlili|ozono", P(78499)), (r"water affected", UNK),
    # technological
    (r"fire|inc[eê]nd|kebakaran|fogo|yangın|пожар|آتش سوزي|حريق|អគ្គីភ័យ|ອັກຄີໄພ|түймэр", P(78665)),
    (r"explos|patlama|взрыв|انفجار|експлоз|тэсрэлт", P(78662)),
    (r"leak|spill|escape|fuga|emission|نشت|تسرب|цурење", P(78663)),
    (r"pollution marine|contamina|pollution|контаминац|تلوث", P(78661)),
    (r"pipeline|gas spills", P(78667)), (r"gas poisoning", P(78474)), (r"اختناق", P(94366)),
    (r"nükleer", P(78646)), (r"radiolog|радиоактив", P(78635)),
    (r"mine|mining|minero|maden", P(78666)),
    (r"road|tr[aá]fico|tránsito|circulation|trafik|carro|vehic|حوادث الطرق|حوادث سير|ອຸປະຕິເຫດຖະໜົນ", P(78685)),
    (r"rail|train|tren|القطارات", P(78684)),
    (r"boat|naufrag|navega|marine accident|deniz|ferry|السفن|ເຮືອ|усны осол|lake/river", P(78682)),
    (r"air ?crash|aircraft|aviaci|aviação|aviao|uçak|avião|авиа", P(1093)),
    (r"transport|transportasi|аварии транспорт", P(1093)),
    (r"power system|энергосистем", P(78647)), (r"basic services", P(1086)),
    (r"collapse|colapso|effondrement|ecroulement|çökme|struct|سازه|انهيار مبنى|انهيار الأبنية|обрушение|хаварија|wall|retaining|desprendimiento de techo|building slide", P(78639)),
    (r"electrocution|electric shock|technological|chemical|химийн|major accident|industrial|endüstriyel|catastrophes industrielles|^accident|^acidente|^accidente|aksidente|تصادف|حادثة|удес", P(1044)),
    (r"conflict|conflit|konflik|conflitu|social unrest|civil strife|kerusuhan|نزاع مسلح|حرب|гражданские", P(1080)),
    (r"terror|teror|sabotase", P(1080)),
    (r"ammunition|explosive|сум илэрсэн|военные происшествия|مقذوف", P(78629)),
    (r"p[aá]nico|panic|panique|stampede|هلع", P(78632)),
    (r"tree|[aá]rbol|arvore|árvore", UNK),
]
OVERRIDE = {
    "fire outbreak": P(78665), "fire out break": P(78665), "fire outbreak(shop)": P(78665), "freezing rain": P(78609),
    "chemical": P(1038), "chemical poisoning": P(1038), "химийн бодисын осол": P(1038), "gempa bumi dan tsunami": P(78531),
    "breach": P(94492), "stormy rains": P(94492), "water affected": UNK, "ground vibratio": P(78531),
    "accidente de transporte": P(1093), "kecelakaan transportasi": P(1093), "biological": P(1037), "biologique": P(1037),
    "torrent": P(78571), "heavy winds": P(78625), "high winds": P(78625), "cyclone": P(78622), "ciclone": P(78622),
    "cyclones": P(78622), "ciclon": P(78622), "lốc+ mưa đá": P(78601), "strong winds and bush fire": P(78521),
    "fire in mine": P(78666), "pollution marine": P(78661), "ahi han": P(78521), "ahi han rai": P(78521),
    "struct.collapse": P(78639), "structure": P(1086), "structura": P(1086), "effondrement structure": P(1086), "سازه": P(1086),
    "colapso estructural": P(1086), "structural collapse": P(1086), "sc-structural collapse": P(1086),
    "storm/gale": P(78619), "tormenta tropical": P(78622), "intoxicación": P(78403), "intoxicado": P(78403), "intoxication": P(78403),
    "hundimiento": P(78554), "effondrement": P(1086), "volcano": P(1069), "socavamiento": P(1070), "tidal waves": P(78592),
    "chuvas forts c/ventos relampag": P(94464), "pluies et vents violents": P(1079), "hsw-hail storms & strong winds": P(78601),
    "hailstorm & cyclone winds": P(78601), "strong winds/hailstrom": P(78601), "windstorm with heavy rain": P(1079),
    "flash flood, windstrom": P(78571), "rai halai": P(78531), "fl-floods": P(94492), "st-stampedes": P(78632),
    "cutting failure": P(94093), "electrocution": P(1044), "outbreak": P(1053), "disease": P(1053), "epidemic": P(1053),
    "epidemia": P(1053), "épidémie": P(1053), "epidemias": P(1053), "epidémies": P(1053), "epidemics": P(1053),
    "disease epidemics": P(1053), "epidemic/pandemic": P(1053), "animals/ insects": P(78386), "wild animals": P(78391),
    "harmful animals": P(78391), "animal incident": P(78391), "dégat d'animaux": P(78391), "degats d'animaux sauvages": P(78391),
    "contamination": P(78661), "تلوث": P(78661), "industrial pollution": P(78661), "hava kirliliği": P(78499),
    "rainstorm": P(94464), "rainstorms": P(94464), "rain storm": P(94464), "heavy rainstorm": P(94464), "heavy rain storm": P(94464),
    "frente frío": P(78605), "corriente de resaca": P(1074), "tempestad": P(1079), "tormenta": P(1079), "storm": P(1079),
    "tormenta severa": P(1079), "tempête": P(1079), "fırtına": P(1079), "tempestade": P(1079), "bão": P(78622),
    "cambio línea de costa": P(78514), "change in coastline": P(78514), "coastline": P(78514), "lốc tố": P(78624),
    "water": UNK, "gel": P(78611), "riverbank erosion": P(1070), "land subsidence": P(78554), "subsidence": P(78554),
    "pr. обвал": P(78562), "пр. обвал": P(78562), "пр. просадка грунта": P(78554), "пр:затор": P(78590),
}
# cause -> HIP, for disease events (cluster level) and generic / consequence events
CAUSE_DISEASE = [
    (r"dengue|حمى الضنك", P(78443)), (r"malaria|paludisme|الملاريا", P(78444)), (r"cholera|c[oó]lera|الكوليرا", P(78402)),
    (r"measles|sarampi|rougeole|الحصبة", P(78436)), (r"tubercul|^tb$|السل", P(78448)), (r"rabies|rabia|\brage\b", P(78451)),
    (r"leptospir", P(78430)), (r"enteric|typho(?!us)|tifoid|fi[eè]vre typho", P(78421)), (r"typhus", P(78407)),
    (r"hepatitis a|hépatite a|التهاب الكبد أ", P(78422)), (r"hepatitis b", P(78414)), (r"hepatitis c", P(78415)),
    (r"viral hepatitis|hepatit", P(1053)), (r"dysent|shigell", P(78425)), (r"diarrh|الاسهالات|diarrea", P(78412)),
    (r"diphth|difteria", P(78435)), (r"pertussis|whooping|tos ferina|السعال الديكي|coqueluche", P(78438)),
    (r"ebola", P(78446)), (r"yellow fever|fiebre amarilla|fièvre jaune", P(78442)), (r"mening", P(78437)),
    (r"chikung", P(78433)), (r"zika", P(78434)), (r"covid|coronavirus", P(78417)), (r"influenza|gripe|grippe|h1n1", P(78428)),
    (r"anthrax|carbunco|charbon", P(78399)), (r"plague|peste", P(78431)), (r"lassa", P(78447)), (r"leprosy|lepra", P(78432)),
    (r"brucel", P(78455)), (r"schisto|bilharz|البلهارسيا", P(78405)), (r"chicken ?pox|varicel", P(78400)),
    (r"encephal", P(78407)), (r"food poison|intoxicaci[oó]n alimentaria", P(78403)), (r"hiv|aids|sida", P(78416)),
    (r"polio", P(1053)), (r"tetanus|tétanos", P(1053)), (r"conjuncti", P(1053)),
]
CAUSE_HAZARD = [
    (r"sequ[ií]a|drought|s[eé]cheresse|el niño", P(78600)), (r"lluvia|rain|pluie|chuva|udan|дождь|مطر", P(94464)),
    (r"vendaval|fuertes vientos|high wind|strong wind|wind", P(78625)), (r"inunda|flood|desbord|crecida", P(94492)),
    (r"deslizamiento|landslide", P(94093)), (r"sismo|earthquake", P(78531)), (r"hurac|tormenta tropical|trop.*depres|cyclone", P(78622)),
    (r"plaga|plague|(?<!tem)pest", P(78386)), (r"deforest|tala", P(78519)), (r"contamina", P(78661)), (r"ola de calor|heat", P(78612)),
    (r"onda fr[ií]a|cold", P(78605)), (r"hail", P(78601)),
]
GENERIC_SPECIFIC = {P(1053)}  # disease cluster: refined by the disease cause

def expect(event):
    k = key(event)
    if k in OVERRIDE: return OVERRIDE[k], "override"
    for rx, h in PAT:
        if re.search(rx, k): return h, "pattern"
    return None, "unreviewed"

def by_cause(table, cause):
    c = key(cause)
    for rx, h in table:
        if re.search(rx, c): return h
    return None

def grade(assigned, exp):
    if exp is None: return "unreviewed"
    if exp == NONE: return "non-hazard" if H[assigned]["level"] == "1" and H[assigned]["name"] == "Societal" else "non-hazard-misfiled"
    if exp == UNK: return "unknown-event" if H[assigned]["name"] == "Societal" else "unknown-event-misfiled"
    if assigned == exp: return "ok"
    ca, ce = chain(assigned), chain(exp)
    if H[assigned]["name"] == "Societal" and H[assigned]["level"] == "1": return "fallback"
    if assigned in ce: return "vague"           # an ancestor of the right HIP
    if H[assigned]["level"] != "3" and ca[0] == ce[0]: return "vague"  # cluster of the right type, cause names the hazard
    if exp in ca: return "ok"                   # more specific than expected, inside it
    if len(ca) > 1 and len(ce) > 1 and ca[1] == ce[1]: return "sibling"
    return "wrong"

rows = list(csv.DictReader(open(SP + "/combos.csv", encoding="utf-8")))
out = []
for r in rows:
    exp, how = expect(r["ev"])
    if exp == P(1053) or (exp and exp.endswith("_1053")):
        d = by_cause(CAUSE_DISEASE, r["ca"])
        if d: exp, how = d, "cause"
    elif exp == UNK or key(r["ev"]) in ("famine", "hambruna", "racionamiento", "déficit hídrico", "caída de arbol", "árbol caído", "tree fallen", "socavamiento"):
        d = by_cause(CAUSE_HAZARD, r["ca"])
        if d: exp, how = d, "cause"
    out.append({**r, "n": int(r["n"]), "expected": exp, "basis": how, "verdict": grade(r["grp_id"], exp)})
json.dump(out, open(SP + "/graded.json", "w", encoding="utf-8"), ensure_ascii=False)
tot = sum(o["n"] for o in out)
v = collections.Counter(); vc = collections.Counter()
for o in out: v[o["verdict"]] += o["n"]; vc[o["verdict"]] += 1
print("records", tot)
for k, n in v.most_common(): print(f"  {k:24} {n:8} records {100*n/tot:5.1f}%  {vc[k]:5} combos")
un = collections.Counter()
for o in out:
    if o["verdict"] == "unreviewed": un[o["ev"]] += o["n"]
print("unreviewed events:", len(un), un.most_common(60))
