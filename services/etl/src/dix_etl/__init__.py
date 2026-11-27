# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DIX_ETL - imports DesInventar (DI.net) geography, effects,
# hazard rules and datacards into DIX once, then uploads DIX records to
# DTS/DELTA. It works on the DIX database directly (schemas geo, dmg and its
# own etl), independently of the DIX services. Licensed GPL-3.0-or-later.

NAME = "DIX_ETL"
__version__ = "5.0.0"
USER_AGENT = f"{NAME}/{__version__}"
