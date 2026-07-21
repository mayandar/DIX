import psycopg2

import geopandas as gpd
from pathlib import Path
import json

conn = psycopg2.connect(host="localhost", database="DIX", user="postgres", password="postgres")
cur = conn.cursor()
qry = "SELECT r.region_id, r.name FROM region r, layer_data l WHERE r.region_id=l.code and l.geom is null ORDER BY region_id"
cur.execute(qry)
for row in cur.fetchall():
    mypath = ""
    myshp = Path(f"/tmp/shapefile_temp/gadm41_{row[0]}_0.shp")
    if myshp.is_file():
        print(f"Processing GADM: {row[1]} ...")
        gdf = gpd.read_file(f"{myshp}")
        geojson_data = gdf.to_json()
        geojson_obj = json.loads(geojson_data)
        for feature in geojson_obj['features']:
            geometry = feature['geometry']
            geometry_json = json.dumps(geometry)
            #if myshp[-5:] == "0.shp":
            lay_id = row[0] + "_country"
            qry2 = f"UPDATE layer_data SET geom=ST_SetSRID(ST_GeomFromGeoJSON('{geometry_json}'), 4326) WHERE lay_id='{lay_id}' AND geom is null"
            cur.execute(qry2)
            conn.commit()
cur.close()
conn.close()
