disaster-dashboard/
├── backend/
│   ├── app/
│   │   ├── __init__.py
│   │   ├── main.py
│   │   ├── config.py
│   │   ├── database.py
│   │   ├── cql_parser.py
│   │   ├── models.py
│   │   └── routers/
│   │       ├── __init__.py
│   │       ├── ogc.py
│   │       ├── trees.py
│   │       ├── analytics.py
│   │       └── charts.py
│   ├── requirements.txt
│   └── .env.example
└── frontend/
    ├── index.html
    ├── css/
    │   └── style.css
    └── js/
        ├── api.js
        ├── tree.js
        ├── map.js
        ├── charts.js
        ├── timeslider.js
        └── app.js


python -m uvicorn app.main:app --reload --port 8000