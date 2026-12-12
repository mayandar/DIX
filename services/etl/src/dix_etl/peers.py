# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: REST clients of DIX_ETL for the systems outside DIX: the
# DesInventar source API and a region's DTS/DELTA API. DIX itself is read
# and written in its database (dix.py), not through its services.

import os
import time
from typing import Any

import httpx

from dix_etl import USER_AGENT
from dix_etl.config import settings

clients: dict[str, httpx.Client] = {}


# ------------------------------------------------------------ DesInventar

def di_get(action: str) -> Any:
    """GET <ETL_DI_URL><action> from the DesInventar API (JSON)."""
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
    if settings.etl_di_token:
        headers["Authorization"] = f"Bearer {settings.etl_di_token}"
    if "di" not in clients:
        clients["di"] = httpx.Client(timeout=httpx.Timeout(600.0, connect=10.0))
    r = clients["di"].get(settings.etl_di_url.rstrip("/") + "/" + action, headers=headers)
    r.raise_for_status()
    if not r.content.strip():
        return {}  # past the last datacards page the API answers 200 with an empty body
    return r.json()


# ------------------------------------------------------------- DTS/DELTA

class Delta:
    """
    A region's DTS/DELTA API (X-Auth key). Only what DELTA cannot have
    processed is retried (3 tries): connection failures and 429/502/503
    answers; anything else is returned (or raised) as it is, so an add is
    never sent twice.
    """

    RETRIES = 3
    RETRY_STATUS = (429, 502, 503)

    def __init__(self, url: str, key: str | None, client: httpx.Client | None = None):
        if not url:
            raise ValueError("the region has no DTS/DELTA URL - set it with --setup URL=...,KEY=...")
        self.url = url if url.endswith("/") else url + "/"
        self.client = client or httpx.Client(timeout=httpx.Timeout(30.0, connect=10.0))
        self.headers = {"X-Auth": key or "", "User-Agent": USER_AGENT}

    def _request(self, method: str, action: str, **kwargs) -> httpx.Response:
        for attempt in range(self.RETRIES):
            try:
                r = self.client.request(method, self.url + action, headers=self.headers, **kwargs)
            except (httpx.ConnectError, httpx.ConnectTimeout):
                # the request never reached DELTA (a read timeout may have, so it is not retried)
                if attempt == self.RETRIES - 1:
                    raise
            else:
                if r.status_code not in self.RETRY_STATUS or attempt == self.RETRIES - 1:
                    return r
            time.sleep(2 ** attempt)
        raise RuntimeError("unreachable")

    def get(self, action: str) -> httpx.Response:
        return self._request("GET", action)

    def post(self, action: str, body: Any, timeout: float | None = None) -> httpx.Response:
        kwargs = {"timeout": timeout} if timeout else {}
        return self._request("POST", action, json=body, **kwargs)

    def upload(self, action: str, path, timeout: float | None = 600) -> httpx.Response:
        """POST a file as multipart/form-data (field "file"); the bytes are read once, so a retry resends them."""
        data = open(path, "rb").read()
        return self._request("POST", action, files={"file": (os.path.basename(path), data, "application/zip")},
                             timeout=timeout)

    def delete(self, action: str) -> httpx.Response:
        return self._request("DELETE", action)

    def pages(self, action: str):
        """Items of a paginated DTS list (page 1, 2, ...), as DIX_4's sync functions read them."""
        page = 1
        while True:
            r = self.get(f"{action}{page}")
            r.raise_for_status()
            data = r.json()["data"]
            pag = data["pagination"]
            yield from data["items"]
            if data["items"] and page * int(pag["pageSize"]) < int(pag["totalItems"]):
                page += 1
            else:
                break
