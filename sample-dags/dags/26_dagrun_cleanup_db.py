"""Delete DAG run history older than ninety days."""
import json
import os
from datetime import timedelta
from urllib import parse, request

import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG

PAGE_SIZE = 100


def _call(method, path, query=None):
    base_url = os.environ.get("AIRFLOW_API_URL", "http://localhost:8080").rstrip("/")
    url = f"{base_url}/api/v2{path}"
    if query:
        url += "?" + parse.urlencode(query)
    headers = {"Accept": "application/json"}
    token = os.environ.get("AIRFLOW_API_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = request.Request(url, method=method, headers=headers)
    with request.urlopen(req, timeout=60) as response:
        body = response.read()
    return json.loads(body) if body else None


def purge_old_runs():
    cutoff = pendulum.now("UTC") - timedelta(days=90)
    old_runs = []
    offset = 0
    while True:
        page = _call(
            "GET",
            "/dags/~/dagRuns",
            {"logical_date_lte": cutoff.isoformat(), "limit": PAGE_SIZE, "offset": offset},
        )
        runs = page["dag_runs"]
        old_runs.extend((run["dag_id"], run["dag_run_id"]) for run in runs)
        offset += len(runs)
        if not runs or offset >= page["total_entries"]:
            break
    for dag_id, dag_run_id in old_runs:
        _call("DELETE", f"/dags/{parse.quote(dag_id, safe='')}/dagRuns/{parse.quote(dag_run_id, safe='')}")


with DAG("dagrun_cleanup_db", start_date=pendulum.datetime(2024, 1, 1), schedule="@weekly", catchup=False):
    PythonOperator(task_id="purge_old_runs", python_callable=purge_old_runs)
