from utils.extract import extract_datacards, extract_geo, extract_effects, extract_hazards 
from utils.validation import transform_datacards, transform_geo, transform_eff, transform_hzd
from utils.load import uploadAssets, uploadRecords, exportGeoFiles, syncAssets, syncGeography, deleteDisrecords, syncDisasterRecords
from utils.DIX import DIX
from datetime import datetime
import logging
import argparse

# Logger initialization
logging.basicConfig(format='[%(levelname)s]: %(message)s', level=logging.INFO)

if __name__ == '__main__':
    # Initialize parser
    parser = argparse.ArgumentParser(prog='python main.py', usage='%(prog)s [options]', description='DIX: An ETL tool to import Disasters LDD data to DELTA')
    # Adding optional argument
    parser.add_argument("-c", "--Country",  help = "Set a country, ISO3code in capital letters")
    parser.add_argument("-d", "--Download", help = "geography, hazards, effects, datacards")
    parser.add_argument("-u", "--Upload",   help = "geofiles, setup, disrecords, deleteDR, syncDR")
    #parser.add_argument("-s", "--Server",   help = "To use with -u setup ADD URL")
    #parser.add_argument("-k", "--Key",      help = "To use with -u setup ADD KEY")
    # Read arguments from command line
    args = parser.parse_args()
    if args.Country:
        """
        COL_bog, COL_ant, COL_cal
        IND_033, IND_005, IND_019
        PAC_asm, PAC_cok, PAC_etm, PAC_fsm, PAC_fji, PAC_pyf, PAC_gum, PAC_kir, PAC_mhl, PAC_nru, PAC_ncl, 
        PAC_niu, PAC_mnp, PAC_pwl, PAC_png, PAC_wsm, PAC_slb, PAC_tkl, PAC_ton, PAC_tuv, PAC_vut, PAC_wlf
        """
        cty = args.Country
        dix = DIX(cty)
#        myurl =  "https://desinventar-api.undrr.org/api/"
        myurl =  "http://localhost:8081/"
#        head = {'Content-Type':'application/json', 'Authorization': 'Bearer {}'.format("cj7pmujA1Zu99H1ZBhsr")} #{'Content-Type':'application/json'}
        head = {'Content-Type':'application/json'}
        logging.info(f'[{cty}]: Starting ETL process {datetime.now()}')
        for reg in dix.getRegion():
            if reg:
                if args.Download == "datacards":
                    # Extract process from DIS (Disaster Information System)
                    nextpage = 0 # First page = 0
                    logging.info(f'[{cty}]: Starting datacards transformation process...')
                    while True:
                        cards_df = extract_datacards(myurl, head, reg, nextpage)
                        # Validation of datacards process
                        if not cards_df.empty:
                            nextpage = cards_df.iloc[0]['nextPage']
                            logging.info(f"[{cty}]: Next page {nextpage}")
                            transform_datacards(dix, cards_df['datacards'])
                            if nextpage == "nonext":
                                logging.info(f"[{cty}]: Total datacards: {cards_df.iloc[0]['records']}")
                                break
                        else:
                            break
                if args.Download == "geography":
                    # Extract and Transform Geography items
                    logging.info(f'[{cty}]: Starting DBSetup Extract & transform to GEO')
                    geo_df = extract_geo(dix, myurl, head, reg)
                    transform_geo(dix, geo_df)
                elif args.Download == "effects":
                    # Extract and Transform list of Effects
                    logging.info(f'[{cty}]: Starting DBSetup Extract & transform to EFFECTS')
                    eff_df = extract_effects(dix, myurl, head, reg)
                    transform_eff(dix, eff_df)
                elif args.Download == "hazards":
                    # Extract and Transform list of Hazards
                    logging.info(f'[{cty}]: Starting DBSetup Extract & transform to HAZARDS')
                    hzd_df = extract_hazards(dix, myurl, head, reg)
                    transform_hzd(dix, hzd_df)
                if args.Upload == "geofiles":
                    # Generate CSV and GeoJSON files in DTS format
                    logging.info(f'[{cty}]: Generation of DTS geofiles')
                    exportGeoFiles(dix)
                elif args.Upload == "setup":
                    region = dix.getRegion()[reg]
                    complete = "NEW"
                    """
                    complete = "ERR"
                    server = str(args.Server)
                    # Checking SERVER URL
                    if server: #and server[0,4].lower() == "http":
                        complete = "NEW"
                        logging.info(f'[{cty}]: setup: Using defined URL')
                    elif region['url']:
                        complete = "CURRENT"
                        logging.info(f'[{cty}]: setup: Using existing URL')
                    else:
                        complete = "ERR"
                        logging.info(f'[{cty}]: ERROR: URL is not defined')
                    # Checking SERVER KEY
                    if args.Key:
                        complete = "NEW"
                        logging.info(f'[{cty}]: setup: Using defined KEY')
                    elif region['key']:
                        complete = "CURRENT"
                        logging.info(f'[{cty}]: setup: Using existing KEY')
                    else:
                        complete = "ERR"
                        logging.info(f'[{cty}]: ERROR: URL is not defined')
                    if complete == "NEW":
                        logging.info(f'[{cty}]: Setting API server and Key')
                        dix.setRegionURLKEY(server, str(args.Key))
                    """
                    if complete == "NEW" or complete == "CURRENT":
                        # Loading data process
                        logging.info(f'[{cty}]: Setting Assets and IDs of Geography items')
                        uploadAssets(dix)
                        syncAssets(dix) # get API assets and set external Ids
                        syncGeography(dix) # get API geography and set external Ids
                    else:
                        logging.info(f'[{cty}]: ERROR region is no configured')
                elif args.Upload == "disrecords":
                    # Loading data process
                    logging.info(f'[{cty}]: Starting process to upload Disasters Records')
                    uploadRecords(dix)
                elif args.Upload == "deleteDR":
                    # Loading data process
                    logging.info(f'[{cty}]: Starting process to upload Disasters Records')
                    deleteDisrecords(dix)
                elif args.Upload == "syncDR":
                    # Loading data process
                    logging.info(f'[{cty}]: Starting process to sync Disasters Records')
                    syncDisasterRecords(dix)
            else:
                logging.info(f'[{reg}]: Error. Invalid Region. Exiting..')
        logging.info(f'[{cty}]: Finishing ETL process {datetime.now()}')
        dix.closedb()
