import os

DB_CONFIG = {
    "host": os.getenv("PG_HOST", "localhost"),
    "port": os.getenv("PG_PORT", "5432"),
    "dbname": os.getenv("PG_DBNAME", "DIX"),
    "user": os.getenv("PG_USER", "postgres"),
    "password": os.getenv("PG_PASSWORD", "postgres"),
}

HIPS_CAT_ID = "hips2.1.0"

# Default region used across queries (matches original SQL reg_id='COL')
DEFAULT_REG_ID = os.getenv("DEFAULT_REG_ID", "LAO")

CORS_ORIGINS = ["*"]