import os
#import sqlalchemy
#from sqlalchemy import Table, Column, String, MetaData
#from sqlalchemy.orm import sessionmaker
#import sqlite3
import logging
import requests
import json

# Logger initialization
logging.basicConfig(format='[%(levelname)s]: %(message)s', level=logging.INFO)

# Env variables
#from dotenv import load_dotenv
# Recover env variables
#load_dotenv()
# Database Location
#DATABASE_LOCATION = os.getenv('DATABASE_LOCATION')

## (1): Load DTS_URL, DTS_KEY 
## (2): Run HUMANEFF, ASSETS, SECTORS
## (3): Run RECORDS, HUMAN, DAMAGES, DISRUPTIONS
##
def uploadRecords(dix):
    """
    Function that allows loading data into DTS
    (1) /disaster-record/add
    (2a) /human-effects/category-presence-save?recordId=e9faaa06-0e53-4ba1-b555-d444dbc02dbf
    (2b) /human-effects/save?recordId=e9faaa06-0e53-4ba1-b555-d444dbc02dbf
    (3) /sector-disaster-record-relation/add
    (4) /damage/add
    (5) /disruption/add
    """
    reg = dix.getRegion()[dix.region]
    # ADD RECORD
    action = "disaster-record/add"
    action2 = "sector-disaster-record-relation/add"
    action3 = "damage/add"
    action4 = "human-effects/category-presence-save?recordId="
    headers = {"X-Auth": reg['key']}
    data = dix.getDTSdisasterrecord()
    for record in data:
        response = requests.post(reg['url'] + action, headers=headers, json=record)
        if response.status_code == 201 or response.status_code == 200:
            res = response.json()['res']
            dtsid = res[0]['id']
            print(f"RECORD (ID: {dtsid}) added successfully!")
            orgid = record[0]["legacyData"]
            # ADD RECORD-SECTOR Relation
            damage = dix.getDTSdamages(dtsid, orgid['DIID'])
            if damage:
                sect = [{ "sectorId": "23", "disasterRecordId": f"{dtsid}", "withDamage": True, "damageCost": "0", "damageCostCurrency": "MWK", "withDisruption": False }]
                response = requests.post(reg['url'] + action2, headers=headers, json=sect)
                if response.status_code == 201 or response.status_code == 200:
                    print(f"Sector presence added successfully. ID: {dtsid}")
                    print(response.json())
                    for dmg in damage:
                        response = requests.post(reg['url'] + action3, headers=headers, json=dmg)
                        if response.status_code == 201 or response.status_code == 200:
                            print(f"Damages values added successfully. ID: {dtsid}")
                            print(response.json())
                        else:
                            print(f"Error adding damages value. ID: {dtsid}: ", response.status_code)
                            print(response.text)
                else:
                    print(f"Error adding sector presence ID: {dtsid}: ", response.status_code)
                    print(response.text)
            else:
                print(f"No damages reported for ID {dtsid}")
            # ADD RECORD-HUMANEFF Relation
            humeff = dix.getDTShumaneff(dtsid, orgid['DIID'])
            for heff in humeff:
                response = requests.post(reg['url'] + action4 + dtsid, headers=headers, json=heff)
                if response.status_code == 201 or response.status_code == 200:
                    print(f"Human presence added successfully. ID: {dtsid}")
                    print(response.json())
                else:
                    print(f"Error adding human presence ID: {dtsid}:", response.status_code)
                    print(response.text)
        else:
            print("Error adding RECORD:", response.status_code)
            print(response.text)
    """
    data = [{"hipTypeId": "1042", "approvalStatus": "approved", "primaryDataSource": "DI", "validatedBy": "Mario", 
    "originatorRecorderInst": "UNDRR", "spatialFootprint": [{ "geojson": {"dts_info": {"division_id": "1748715140028"} } }]}]
    headers = {"X-Auth": reg['key']}
    response = requests.post(reg['url'] + action, headers=headers, json=data)
    if response.status_code == 201 or response.status_code == 200:
        print("RECORD added successfully!")
        res = response.json()['res']
        id = res[0]['id']
        # ADD HUMAN
        #{'ok': True, 'res': [{'id': '95514a7f-ffb0-424b-bf2d-eafcab0beef5'}]}
        action = "human-effects/category-presence-save?recordId=" + id
        data = { "table": "Injured", "data": { "injured": True } }
        response = requests.post(reg['url'] + action, headers=headers, json=data)
        if response.status_code == 201 or response.status_code == 200:
            print(f"Human presence added successfully. ID: {id}")
            print(response.json())
            action = "human-effects/save?recordId=" + id
            data = { "table":"Injured", "columns":["sex,age,disability,globalPovertyLine,nationalPovertyLine,injured"], 
                    "data": { "updates":{}, "deletes":[], "newRows": {"_temp1": [None, None, None, None, None, 88]} } }
            response = requests.post(reg['url'] + action, headers=headers, json=data)
            if response.status_code == 201 or response.status_code == 200:
                print("Human value added successfully!")
                print(response.json())
            else:
                print("Error adding human value:", response.status_code)
                print(response.text)
        else:
            print(f"Error adding human presence ID: {id}:", response.status_code)
            print(response.text)
        # ADD ASSET
        action = "sector-disaster-record-relation/add"
        data = [{
          "sectorId": "23",
          "disasterRecordId": f"{id}",
          "withDamage": True,
          "damageCost": "0",
          "damageCostCurrency": "MWK",
          "withDisruption": True
        }]
        response = requests.post(reg['url'] + action, headers=headers, json=data)
        if response.status_code == 201 or response.status_code == 200:
            print(f"Sector presence added successfully. ID: {id}")
            print(response.json())
            action = "damage/add"
            data = [{
              "recordId": f"{id}",
              "sectorId": 23,
              "assetId": "46d0756c-173a-46ec-a109-63d4f9f06378",
              "unit": "number_count",
              "totalDamageAmount": 123,
              "totalDamageAmountOverride": True,
              "tdDamageAmount": 100
            }]
            headers = {"X-Auth": reg['key']}
            response = requests.post(reg['url'] + action, headers=headers, json=data)
            if response.status_code == 201 or response.status_code == 200:
                print(f"Damages values added successfully. ID: {id}")
                print(response.json())
            else:
                print(f"Error adding damages value. ID: {id}: ", response.status_code)
                print(response.text)
        else:
            print("Error adding sector presence ID: {id}: ", response.status_code)
            print(response.text)
    else:
        print("Error adding RECORD:", response.status_code)
        print(response.text)
    """
    logging.info('Upload records to DTS in process....')