import requests
import pandas as pd

url = "http://localhost:8081/geographylist?country=lao"
response = requests.get(url)
geo_df = pd.DataFrame(response.json())
geo = geo_df['geo']
for index, val in geo.items():
    print(f"Level {index}")
    vl = val['items']
    idx = int(index)
    for k,v in vl.items():
        print(f"UPDATE layer_data SET label='{v['label']}' WHERE code='{k}' and lay_id='LAO_lev{idx+1}';")
