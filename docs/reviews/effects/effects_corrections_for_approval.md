# Effects review - corrections for approval (2026-11-02)

Rule S (structural, applies to all 552 region human effects): region-defined effects (`<REG>=var`) stop
being added to the headline totals (deaths, missing, injured, affected, displaced...) in `dmg.record_impacts`.
They stay available one by one (Human Effect filter). Today every region effect is summed into its type,
so breakdowns (men/women/children) double count and wrong types inflate totals (MNG deaths 4,549,838 from
livestock vs 764 people; LKA injured 393,126,765 from relief payments).

## A. Animals counted as human deaths -> region livestock assets (heads lost) (25)

1. `MMR=ext_de_buffalo` "ကၽြဲ- ေသ: Death Buffalo" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
2. `MMR=ext_de_chicken` "ၾကက္-ေသ: Death Chicken" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
3. `MMR=ext_de_cow` "ႏြား- ေသ: Death Cow" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
4. `MMR=ext_de_duck` "ဘဲ-ေသ: Death Duck" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
5. `MMR=ext_de_goat` "ဆိတ္/သိုး-ေသ: Death Goat/Sheep" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
6. `MMR=ext_de_pig` "၀က္-ေသ: Death Pig" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
7. `MMR=ext_de_v_buffalo` "ကၽြဲ- ေသ -တန္ဖိုး က်ပ္: Death Buffalos (Value Ks)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
8. `MMR=ext_de_v_chicken` "ၾကက္-ေသ -တန္ဖိုး က်ပ္: Death Chicken (Value Ks)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
9. `MMR=ext_de_v_cow` "ႏြား- ေသ-တန္ဖိုး က်ပ္: Death Cows (Value Ks)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
10. `MMR=ext_de_v_duck` "ဘဲ-ေသ -တန္ဖိုး က်ပ္: Death Ducks (Value Ks)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
11. `MMR=ext_de_v_goat` "ဆိတ္-သိုး-ေသ -တန္ဖိုး က်ပ္: Death Goats/Sheep (Value Ks)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
12. `MMR=ext_de_v_pig` "၀က္-ေသ -တန္ဖိုး က်ပ္: Death Pigs (Value Ks)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
13. `MNG=ext_camel_dead` "үхсэн тэмээ" deaths -> **livestock asset (heads lost)** (animals, not people) - 30 records, sum 46
14. `MNG=ext_cow_dead` "үхсэн үхэр" deaths -> **livestock asset (heads lost)** (animals, not people) - 213 records, sum 27905
15. `MNG=ext_goat_dead` "үхсэн ямаа" deaths -> **livestock asset (heads lost)** (animals, not people) - 88 records, sum 27442
16. `MNG=ext_horse_dead` "үхсэн адуу" deaths -> **livestock asset (heads lost)** (animals, not people) - 27 records, sum 204
17. `MNG=ext_pet_dead` "үхсэн гэрийн тэжээвэр амьтан" deaths -> **livestock asset (heads lost)** (animals, not people) - 68 records, sum 2500
18. `MNG=ext_sheep_dead` "үхсэн хонь" deaths -> **livestock asset (heads lost)** (animals, not people) - 167 records, sum 4477002
19. `NAM=ext_no_of_poultry_died` "No of Poultry died" deaths -> **livestock asset (heads lost)** (animals, not people) - no data
20. `UGA=ext_goats_deaths` "Goats (Deaths)" deaths -> **livestock asset (heads lost)** (animals, not people) - 17 records, sum 200
21. `UGA=ext_pigs_deaths` "Pigs (Deaths)" deaths -> **livestock asset (heads lost)** (animals, not people) - 12 records, sum 1241
22. `UGA=ext_poultry_deaths` "Poultry (Deaths)" deaths -> **livestock asset (heads lost)** (animals, not people) - 9 records, sum 441
23. `UGA=ext_rabbits_deaths` "Rabbits (Deaths)" deaths -> **livestock asset (heads lost)** (animals, not people) - 1 records, sum 5
24. `UGA=ext_sheep_deaths` "Sheep (Deaths)" deaths -> **livestock asset (heads lost)** (animals, not people) - 5 records, sum 31
25. `UGA=ext_wildlife_deaths` "Wildlife (Deaths)" deaths -> **livestock asset (heads lost)** (animals, not people) - no data

## B. Not a count of people (rates, yes/no flags, money, ages, places, relief items) -> kept, out of totals (82)

26. `AGO=ext_a_1` "A-1 Deaths and Missing per 100,000" deaths -> **otherhuman, out of totals** (rate per 100,000) - 3 records, sum 3
27. `AGO=ext_a_2` "A-2 Deaths per 100,000" deaths -> **otherhuman, out of totals** (rate per 100,000) - 3 records, sum 3
28. `AGO=ext_a_3` "A-3 Missing per 100,000" missing -> **otherhuman, out of totals** (rate per 100,000) - no data
29. `ZMB=ext_a_1` "A-1 Deaths and Missing per 100,000" deaths -> **otherhuman, out of totals** (rate per 100,000) - no data
30. `ZMB=ext_a_2` "A-2 Deaths per 100,000" deaths -> **otherhuman, out of totals** (rate per 100,000) - no data
31. `ZMB=ext_a_3` "A-3 Missing per 100,000" missing -> **otherhuman, out of totals** (rate per 100,000) - no data
32. `MNG=ext_age_of_dead` "нас барсан хүний нас" deaths -> **otherhuman, out of totals** (age of the dead (years), summed as deaths) - 455 records, sum 13962
33. `LKA=ext_rel_injur` "Payment for relief _injury and disability" injured -> **otherhuman, out of totals** (relief payment (money) for injury, summed as injured) - 207 records, sum 393126765
34. `NAM=ext_evacuation_from` "If evacuation ordered, From Area" displaced -> **otherhuman, out of totals** (place name) - no data
35. `NAM=ext_evacuation_to` "If evacuation ordered, To Area" displaced -> **otherhuman, out of totals** (place name) - no data
36. `NAM=ext_no_of_relocation_camps` "No of relocation camps" displaced -> **otherhuman, out of totals** (count of camps) - no data
37. `NAM=ext_no_of_relocation_sites` "No of relocation sites" displaced -> **otherhuman, out of totals** (count of sites) - no data
38. `PRY=ext_eef006` "the date of response: the date on which the event was respon" otherhuman -> **otherhuman, out of totals** (a date) - no data
39. `URY=ext_eef024` "author: person who searched the source and created the corre" otherhuman -> **otherhuman, out of totals** (the record's author) - no data
40. `COL=ext_eef027` "Cepillo Niño (Cant): " otherhuman -> **otherhuman, out of totals** (relief item (toothbrushes)) - no data
41. `COL=ext_eef028` "Cepillo Niño (Valor): " otherhuman -> **otherhuman, out of totals** (relief item value) - no data
42. `RWA=ext_womenbucket_provided` "Women bucket (#): Women bucket provided" otherhuman -> **otherhuman, out of totals** (relief item) - no data
43. `SWZ=ext_no_households_benefitted` "No of Households Benefitted (#)" otherhuman -> **otherhuman, out of totals** (assistance beneficiaries) - 50 records, sum 85248
44. `MOZ=ext_existemcriacasevacuadas` "there are evacuated children: confirmation of existence of e" displaced -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 3 records, sum 3
45. `MOZ=ext_existemcriancasafectadas` "there are children affected: confirmation of the existence o" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 72 records, sum 72
46. `MOZ=ext_existemcriancasdesaparecidas` "there are missing children: confirmation" missing -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 1 records, sum 1
47. `MOZ=ext_existemcriancasferidas` "there are injured children: confimação" injured -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 16 records, sum 16
48. `MOZ=ext_existemcriancastrasnferidas` "there are children transferred: confirmation of existence of" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 2 records, sum 2
49. `MOZ=ext_existemcriancasvitimas` "there are children - victims: confirmation of the existence " directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 18 records, sum 18
50. `MOZ=ext_existemfamiliasevacuadas` "there are evacuated families: confirmation of existence of e" displaced -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 19 records, sum 19
51. `MOZ=ext_existemfamiliastransferidas` "there are transferred families: confirmation of the existenc" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 16 records, sum 16
52. `MOZ=ext_existemfamiliasvitimas` "there are families - victims: confirmation of existence of f" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 80 records, sum 80
53. `MOZ=ext_existemhomensafectados` "there are men affected: number of men affected" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 86 records, sum 86
54. `MOZ=ext_existemhomensdesaparecidos` "there are missing men: confirmation" missing -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 2 records, sum 2
55. `MOZ=ext_existemhomensevacuados` "there are evacuated men: confirmation of existence of evacua" displaced -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 1 records, sum 1
56. `MOZ=ext_existemhomensferidos` "there are wounded men: confirmation" injured -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 19 records, sum 19
57. `MOZ=ext_existemhomenstransferidos` "there are men transferred: confirmation of existence of men " otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - no data
58. `MOZ=ext_existemhomensvitimas` "there are men - victims: confirmation of existence of male v" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 7 records, sum 7
59. `MOZ=ext_existemidososafectados` "there are elderly affected: confirmation of existence of aff" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 9 records, sum 9
60. `MOZ=ext_existemidososdesaparecidos` "there are missing elderly: confimação" missing -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - no data
61. `MOZ=ext_existemidososevacuados` "there are elderly evacuated: confirmation of existence of ev" displaced -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 1 records, sum 1
62. `MOZ=ext_existemidososferidos` "there are injured elderly: confination" injured -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 3 records, sum 3
63. `MOZ=ext_existemidosostransferidos` "there are elderly transferred: confirmation of existence of " otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - no data
64. `MOZ=ext_existemidososvitimas` "there are elderly victims: confirmation of existence of elde" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 3 records, sum 3
65. `MOZ=ext_existemmulheresafectadas` "there are women affected: confirmation of the existence of a" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 55 records, sum 55
66. `MOZ=ext_existemmulheresdesaparecidas` "there are missing women: confirmation" missing -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - no data
67. `MOZ=ext_existemmulheresevacuadas` "there are women evacuated: confirmation of existence of evac" displaced -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 1 records, sum 1
68. `MOZ=ext_existemmulheresferidas` "there are injured women: confimação" injured -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 7 records, sum 7
69. `MOZ=ext_existemmulherestransferidas` "there are women transferred: confirmation of the existence o" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - no data
70. `MOZ=ext_existemmulheresvitimas` "there are women - victims: confirmation of existence of wome" directaffected -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 6 records, sum 6
71. `MOZ=ext_existemobitomulheres` "there are habits - women: confirmation" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 33 records, sum 33
72. `MOZ=ext_existemobitoshomens` "there are habits - men: confirmation" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 42 records, sum 42
73. `MOZ=ext_existemobitosidosos` "there are habits - elderly: confirmation" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 3 records, sum 3
74. `MOZ=ext_existemopbitoscriancas` "there are habits - children: confirmation" otherhuman -> **otherhuman, out of totals** (yes/no flag ('there are ...'), value 1) - 60 records, sum 60
75. `MOZ=ext_existemalunosafect` "Existem Alunos afect em Escolas Danificadas: Confimação" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 54 records, sum 54
76. `MOZ=ext_existemalunosafectados` "Existem alunos Afectados - Escolas Destr: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 65 records, sum 65
77. `MOZ=ext_existemcabecasdegadoafectados` "Existem cabecas de gado afectadas" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 162 records, sum 162
78. `MOZ=ext_existemcasadestruidas` "Existem Casas Destruidas - Precarias: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 166 records, sum 166
79. `MOZ=ext_existemcasasdanif` "Existem Casas Danificadas - Convencionais: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 52 records, sum 52
80. `MOZ=ext_existemcasasdanificadas` "Existem Casas Danificadas - Precarias: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 63 records, sum 63
81. `MOZ=ext_existemcasasdestruidas` "Existem Casas Destruidas - Convencionais: Confirmacao de exi" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 60 records, sum 60
82. `MOZ=ext_existemcentrossaudedanificados` "Existem C. Saude - Danificados: confirmaçaõ de existencia de" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 28 records, sum 28
83. `MOZ=ext_existemcentrossaudedestruidos` "Existem C.Saude - Destruidos: Existencia de C. Saude destrui" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 30 records, sum 30
84. `MOZ=ext_existemculturasdanificadas` "Existem Culturas Danificadas: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 244 records, sum 244
85. `MOZ=ext_existemculturasdestruidas` "Existem Culturas Destruidas: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 2414 records, sum 2414
86. `MOZ=ext_existemedificioaadminist` "Existem  Edificios Administrativos Danificados: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 20 records, sum 20
87. `MOZ=ext_existemedificiosadministrat` "Existem  Edificios Administrativos Destruidos: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 43 records, sum 43
88. `MOZ=ext_existemedificiosrelig` "Existem Edificios Religiosos - Danificados: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 41 records, sum 41
89. `MOZ=ext_existemedificiosreligiosos` "Existem Edificios Religiosos - Destruidos: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 65 records, sum 65
90. `MOZ=ext_existemescolasdanificadas` "Existem Escolas Danificadas: confirmação de existencia de es" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 208 records, sum 208
91. `MOZ=ext_existemescolasdestruidas` "Existem Escolas Destruidas: confirmação de existencia de esc" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 255 records, sum 255
92. `MOZ=ext_existemestradasafectadas` "Existem Estradas Afectadas: Confirmação" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 139 records, sum 139
93. `MOZ=ext_existemestradasdestruidas` "Existem Estradas Destruidas: Confirmaçao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 66 records, sum 66
94. `MOZ=ext_existemfontesdeaguaafect` "Existem Fontes de Agua afectadad: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 124 records, sum 124
95. `MOZ=ext_existemhospitaisdanificados` "Existem Hospitais Danificados: confirmação de existencia de " asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 11 records, sum 11
96. `MOZ=ext_existemhospitaisdestruidos` "Existem Hospitais Destruidos: confirmação de existencia de h" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 7 records, sum 7
97. `MOZ=ext_existempocodestruidos` "Existem Poços Destruidos: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 13 records, sum 13
98. `MOZ=ext_existempocosdanificados` "Existem Poços Danificados: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 11 records, sum 11
99. `MOZ=ext_existempontesdanificadas` "Existem Pontes Danificadas: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 32 records, sum 32
100. `MOZ=ext_existempontesdestruidas` "Existem Pontes Destruidas: Confirmacao" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 73 records, sum 73
101. `MOZ=ext_existempostossaudedanificados` "Existem P. Saude Danificados: Confirmacoa de existencia de P" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 16 records, sum 16
102. `MOZ=ext_existempostossaudedestruidos` "Existem P.Saude - Destruidos: Confirmacao de existencia de P" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 15 records, sum 15
103. `MOZ=ext_existemsalasdeaulasdanificadas` "Existem Salas de aulas Danificadas: confirmação de existenci" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 141 records, sum 141
104. `MOZ=ext_existemsalasdeaulasdestruidas` "Existem Salas de Aulas Destruidas: Confirmação de existencia" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 179 records, sum 179
105. `TZA=ext_a_1` "A-1 Deaths and Missing per 100,000" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 79 records, sum 6.03899
106. `TZA=ext_a_2` "A-2 Deaths per 100,000" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 85 records, sum 57.6903
107. `TZA=ext_a_3` "A-3 Missing per 100,000" asset -> **unlink (not an asset)** (rate per 100,000 or yes/no flag) - 5 records, sum 3.34868

## C. Wrong human-effect type -> corrected type (85)

108. `COL=ext_eef094` "Número de afectados por racionamiento de servicios públicos," otherhuman -> **indirectaffected** (affected by service rationing) - 6 records, sum 1410000
109. `ECU=ext_eef002` "number of persons housed" otherhuman -> **displaced** (sheltered / in host families) - 770 records, sum 39417
110. `ECU=ext_eef004` "people in host families: host families" otherhuman -> **displaced** (sheltered / in host families) - 3883 records, sum 37771
111. `GIN=ext_number_of_people_needed_medica` "# people in need of medical care" otherhuman -> **injured** (needed medical care (Sendai: injured or ill)) - no data
112. `IDN=ext_adult_l_lost` "adult l lost" otherhuman -> **missing** (Indonesian 'hilang' (lost) = missing) - 48 records, sum 114
113. `IDN=ext_adult_l_suffers` "adult l suffers" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 7 records, sum 12
114. `IDN=ext_adult_p_suffer` "adult p suffer" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 5 records, sum 11
115. `IDN=ext_adult_refugees` "adult refugees" otherhuman -> **displaced** (refugees / displaced) - 6 records, sum 731
116. `IDN=ext_adult_suffers` "adult suffers" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 7 records, sum 23
117. `IDN=ext_elderly_l_lost` "elderly l lost" otherhuman -> **missing** (Indonesian 'hilang' (lost) = missing) - 4 records, sum 5
118. `IDN=ext_elderly_l_suffered` "elderly l suffered" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 1 records, sum 1
119. `IDN=ext_elderly_p_suffer` "elderly p suffer" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 2 records, sum 2
120. `IDN=ext_elderly_refugees` "elderly refugees" otherhuman -> **displaced** (refugees / displaced) - 1 records, sum 1
121. `IDN=ext_elderly_suffer` "elderly suffer" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 2 records, sum 3
122. `IDN=ext_pregnant_women_die` "pregnant women die" otherhuman -> **deaths** (died) - no data
123. `IDN=ext_pregnant_women_lost` "pregnant women lost" otherhuman -> **missing** (Indonesian 'hilang' (lost) = missing) - no data
124. `IDN=ext_pregnant_women_suffer` "pregnant women suffer" otherhuman -> **directaffected** ('menderita' (suffer) = affected) - 3 records, sum 57
125. `KEN=ext_number_of_children_killed` "Number of children killed" otherhuman -> **deaths** (children killed) - no data
126. `KHM=ext_num_aff_children` "មនុស្សរងការប៉ះពាល់ - កុមារ" otherhuman -> **directaffected** (affected / victims) - 10 records, sum 2264
127. `KHM=ext_num_aff_elderly` "មនុស្សរងការប៉ះពាល់ - ជរា" otherhuman -> **directaffected** (affected / victims) - 2 records, sum 912
128. `KHM=ext_num_aff_women` "មនុស្សរងការប៉ះពាល់ - ស្រី" otherhuman -> **directaffected** (affected / victims) - 17 records, sum 8158
129. `KHM=ext_num_diarrhea_women` "មនុស្សកើតជម្ងឺរាគ ៖ ស្រី" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 47889
130. `KHM=ext_num_drown_women` "មនុស្សលង់ទឹក ៖ ស្រី" otherhuman -> **deaths** (drowned people) - no data
131. `KHM=ext_num_food_poison_people` "មនុស្សពុលអាហារ" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 587
132. `KHM=ext_num_food_poison_women` "មនុស្សពុលអាហារ ៖ ស្រី" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - no data
133. `KHM=ext_num_haemorhagic_people` "មនុស្សកើតជម្ងឺគ្រុនឈាម" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 165
134. `KHM=ext_num_haemorhagic_women` "មនុស្សកើតជម្ងឺគ្រុនឈា​ម ៖ ស្រី" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 81
135. `KHM=ext_num_malaria_people` "មនុស្សកើតជម្ងឺគ្រុនចាញ់" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 2359
136. `KHM=ext_num_malaria_women` "មនុស្សកើតជម្ងឺគ្រុនចាញ់ ៖ ស្រី" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 256
137. `KHM=ext_num_people_drown` "មនុស្សលង់ទឹក" otherhuman -> **deaths** (drowned people) - no data
138. `KHM=ext_num_redeye_people` "មនុស្សកើតជម្ងឺភ្នែកក្រហម" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 6652
139. `KHM=ext_num_respiration_people` "មនុស្សកើតជម្ងឺរលាកផ្លូវដង្ហើម" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 183436
140. `KHM=ext_num_snakebit_people` "មនុស្សពស់ចឹក" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 342
141. `KHM=ext_num_snakebit_women` "មនុស្សពស់ចឹក ៖ ស្រី" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 109
142. `KHM=ext_num_typiod_people` "មនុស្សកើតជម្ងឺគ្រុនពោះវៀន" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 8640
143. `KHM=ext_num_typiod_women` "មនុស្សកើតជម្ងឺគ្រុនពោះវៀន ៖ ស្រី" otherhuman -> **injured** (ill or injured (Sendai: injured or ill)) - 1 records, sum 5018
144. `KHM=ext_num_vict_elderly` "មនុស្សរងគ្រោះ - ជរា" otherhuman -> **directaffected** (affected / victims) - 3 records, sum 24
145. `KHM=ext_num_victdeath_people` "ស្លាប់ - កុមារ" otherhuman -> **deaths** (Khmer 'ស្លាប់' = dead) - 161 records, sum 241
146. `KHM=ext_num_victdeath_women` "ស្លាប់ - ស្រី" otherhuman -> **deaths** (Khmer 'ស្លាប់' = dead) - 195 records, sum 308
147. `KHM=ext_num_victevct_children` "មនុស្សជំលៀស - កុមារ" otherhuman -> **displaced** (evacuated) - 10 records, sum 2332
148. `KHM=ext_num_victevct_women` "មនុស្សជំលៀស - ស្រី" otherhuman -> **displaced** (evacuated) - 106 records, sum 41097
149. `LAO=ext_affected_children` "ຈໍານວນເດັກນ້ອຍໄດ້ຮັບຜົນກະທົບ: number of children was injured" injured -> **directaffected** (Lao text says affected) - no data
150. `LBR=ext_number_of_people_needed_medica` "# of people needed medical attention due to disaster" otherhuman -> **injured** (needed medical care (Sendai: injured or ill)) - no data
151. `LKA=ext_pe_camp` "No. of people in the camps: No. of people in the camps " otherhuman -> **displaced** (people in camps) - 1312 records, sum 1630591
152. `MDG=ext_s_nb_pers_ax` "Nombre de personne asphyxiées par le fumé: " otherhuman -> **injured** (asphyxiated by smoke) - no data
153. `MMR=ext_mi_a_fmale` "ေပ်ာက္ဆံုးလူၾကီး(မ): Missed of the Adults (Female)" otherhuman -> **missing** ('missed' = missing) - no data
154. `MMR=ext_mi_a_male` "ေပ်ာက္ဆံုးလူၾကီး(က်ား): Missed of the Adults (Male)" otherhuman -> **missing** ('missed' = missing) - no data
155. `MMR=ext_mi_a_total` "ေပ်ာက္ဆံုးလူၾကီး(ေပါင္း): Total Missed Adults" otherhuman -> **missing** ('missed' = missing) - no data
156. `MMR=ext_mi_c_fmale` "ေပ်ာက္ဆံုးကေလး (မ): Missed of the Children(Female)" otherhuman -> **missing** ('missed' = missing) - no data
157. `MMR=ext_mi_c_male` "ေပ်ာက္ဆံုးကေလး (က်ား): Missed of the Children(Male)" otherhuman -> **missing** ('missed' = missing) - no data
158. `MMR=ext_mi_c_total` "ေပ်ာက္ဆံုးကေလး (ေပါင္း): Total missed Children" otherhuman -> **missing** ('missed' = missing) - no data
159. `MMR=ext_mi_t_fmale` "ေပ်ာက္ဆံုး မ(ေပါင္း): missed of the female total" otherhuman -> **missing** ('missed' = missing) - no data
160. `MMR=ext_mi_t_male` "ေပ်ာက္ဆံုး က်ား(ေပါင္း): missed of the male total" otherhuman -> **missing** ('missed' = missing) - no data
161. `MNG=ext_children_burnt` "бэртэж гэмтсэн хүүхэд" otherhuman -> **injured** (burnt / ill (Sendai: injured or ill)) - 2 records, sum 2
162. `MNG=ext_children_deseased` "өвчилсөн хүүхэд" otherhuman -> **injured** (burnt / ill (Sendai: injured or ill)) - 1 records, sum 69
163. `MNG=ext_children_disappearance` "сураггүй алга болсон хүүхэд" otherhuman -> **missing** (disappeared) - no data
164. `MNG=ext_man_deseased` "өвчилсөн эрэгтэй хүн" otherhuman -> **injured** (burnt / ill (Sendai: injured or ill)) - 46 records, sum 52
165. `MNG=ext_man_disappearance` "сураггүй алга болсон эрэгтэй хүн" otherhuman -> **missing** (disappeared) - no data
166. `MNG=ext_men_burnt` "Түлэгдсэн эрэгтэй хүн" otherhuman -> **injured** (burnt / ill (Sendai: injured or ill)) - 19 records, sum 46
167. `MNG=ext_woman_burnt` "Түлэгдсэн эмэгтэй хүн" otherhuman -> **injured** (burnt / ill (Sendai: injured or ill)) - 5 records, sum 6
168. `MNG=ext_woman_deseased` "өвчилсөн эмэгтэй хүн" otherhuman -> **injured** (burnt / ill (Sendai: injured or ill)) - 16 records, sum 18
169. `MNG=ext_woman_disappearance` "сураггүй алга болсон эмэгтэй хүн" otherhuman -> **missing** (disappeared) - no data
170. `MOZ=ext_criancasferidas` "# children hurt" otherhuman -> **injured** (injured children) - 14 records, sum 28
171. `MOZ=ext_familiastransferidas` "# transferred families" otherhuman -> **displaced** (transferred = relocated) - 16 records, sum 3451
172. `MOZ=ext_numerocriancastransferidas` "# transferred children" otherhuman -> **displaced** (transferred = relocated) - 2 records, sum 93
173. `MOZ=ext_numerohomenstransferidos` "# men transferred" otherhuman -> **displaced** (transferred = relocated) - no data
174. `MOZ=ext_numeroidosostransferidos` "# older people transferred" otherhuman -> **displaced** (transferred = relocated) - no data
175. `MOZ=ext_numeromulherestransferidas` "# women transferred" otherhuman -> **displaced** (transferred = relocated) - no data
176. `MOZ=ext_obitoscriancas` "# children's habits" otherhuman -> **deaths** ('óbitos' = deaths (translated as 'habits')) - 60 records, sum 181
177. `MOZ=ext_obitoshomens` "# men's habits" otherhuman -> **deaths** ('óbitos' = deaths (translated as 'habits')) - 42 records, sum 2922
178. `MOZ=ext_obitosmulheres` "# women's habits" otherhuman -> **deaths** ('óbitos' = deaths (translated as 'habits')) - 34 records, sum 98
179. `SLE=ext_number_of_people_needed_medica` "# of people needed medical attention due to disaster" otherhuman -> **injured** (needed medical care (Sendai: injured or ill)) - no data
180. `SWZ=ext_men_injured` "Men killed (#)" deaths -> **injured** (variable is men_injured (description copied from killed)) - no data
181. `YEM=ext_childrenvictims` "a baby" otherhuman -> **directaffected** (victims) - no data
182. `YEM=ext_damagedbridges` "adults affected" directaffected -> **infrastructure asset (bridges)** (bridges (description is wrong)) - no data
183. `YEM=ext_destroyedbridges` "destroyed adults" otherhuman -> **infrastructure asset (bridges)** (bridges (description is wrong)) - no data
184. `YEM=ext_eldervictims` "old" otherhuman -> **directaffected** (victims) - no data
185. `YEM=ext_killedmen` "man" otherhuman -> **deaths** (killed) - no data
186. `YEM=ext_killedwomen` "a woman" otherhuman -> **deaths** (killed) - no data
187. `YEM=ext_menvictims` "man" otherhuman -> **directaffected** (victims) - no data
188. `YEM=ext_missingelder` "older persons" otherhuman -> **missing** (missing) - no data
189. `YEM=ext_missingmen` "male" otherhuman -> **missing** (missing) - no data
190. `YEM=ext_missingwomen` "female" otherhuman -> **missing** (missing) - no data
191. `YEM=ext_womenvictims` "a woman" otherhuman -> **directaffected** (victims) - no data
192. `ZMB=ext_men_injured` "Men killed (#)" deaths -> **injured** (variable is men_injured (description copied from killed)) - no data

## D. Copies of standard fields (Spain) -> out of totals (3)

193. `ESP=ext_no_evacuados` "not evacuated" displaced -> **out of totals** (same value as 'evacuated' in 600 of 600 records) - 600 records, sum 95356
194. `ESP=ext_no_heridos` "not injured" injured -> **out of totals** (same value as 'injured' in 66 of 66 records) - 66 records, sum 369
195. `ESP=ext_no_fallecidos` "No fallecidos" asset -> **unlink asset** (deaths stored as an asset; same as 'deaths' in 410 of 410) - 410 records, sum 24385

## E. Region assets that are people -> human effects (3)

196. `ECU=ext_eef025` "Flia. Damnificados" asset -> **otherhuman (families)** (families affected ('Flia. Damnificados')) - 3715 records, sum 17346
197. `MOZ=ext_numeroalunosafectados` "# Alunos afectados em Escolas destruidas" asset -> **indirectaffected** (students whose school was destroyed/damaged) - 57 records, sum 671403
198. `MOZ=ext_numeroalunosafectadosed` "# Alunos Afectados em Escolas Danificadas" asset -> **indirectaffected** (students whose school was destroyed/damaged) - 40 records, sum 150441
