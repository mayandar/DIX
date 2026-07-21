from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    pg_host: str = "localhost"
    pg_port: int = 5432
    pg_db: str = "DIX"
    pg_user: str = "postgres"
    pg_password: str = "postgres"
    reg_id: str = "LAO"
    cors_origins: str = "*"

    class Config:
        env_file = ".env"


settings = Settings()