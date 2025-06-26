# `DIX - Disaster Information eXchange`

Based on python-etl example:
In the following repo, you will find a simple ETL process, using different kinds of tools, but basically, `Python`.

# `ETL` Concept
**Extract**, **Transform** and **Load** it's the process that allows to move data from multiple sources, clean them and load them into a SQL database, that could be used into a Data warehouse.

# Installation steps

With pip, you can follow this steps:
1. Clone the repository
1. Create a virtual environment called `env`
1. Activate the environment and install the requirements with `pip install -r requirements.txt`
1. Copy the `.env.example` and call it `env`
1. Change the variables for the ones that you need: `DATABASE_LOCATION`, and from Spotify, `USER_ID`, `TOKEN`.
1. Then, you can run your code with `python3 main.py`

Python version: `3.9.5`
