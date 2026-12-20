"""Count running task instances so ops can spot a backed-up shop pipeline."""
import json
import os
import urllib.parse
import urllib.request

import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG

API_BASE_URL = os.environ.get("AIRFLOW_API_BASE_URL", "http://localhost:8080")


def _api_request(path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(
        urllib.parse.urljoin(API_BASE_URL, path),
        data=data,
        headers={"Content-Type": "application/json"},
    )
    return request


def _get_token():
    request = _api_request(
        "/auth/token",
        {
            "username": os.environ.get("AIRFLOW_API_USERNAME", "admin"),
            "password": os.environ.get("AIRFLOW_API_PASSWORD", ""),
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)["access_token"]


def count_running():
    request = _api_request("/api/v2/dags/~/dagRuns/~/taskInstances?state=running&limit=1")
    request.add_header("Authorization", f"Bearer {_get_token()}")
    with urllib.request.urlopen(request, timeout=30) as response:
        running = json.load(response)["total_entries"]
    print(f"{running} task instances running")


with DAG("db_session_in_task", start_date=pendulum.datetime(2024, 1, 1), schedule="@hourly", catchup=False):
    PythonOperator(task_id="count_running", python_callable=count_running)
