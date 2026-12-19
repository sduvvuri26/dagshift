"""Count running task instances so ops can spot a backed-up shop pipeline."""
import json
import os
import urllib.request

import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG


def count_running():
    base_url = os.environ.get("AIRFLOW_API_BASE_URL", "http://localhost:8080")
    url = f"{base_url}/api/v2/dags/~/dagRuns/~/taskInstances?state=running&limit=1"
    headers = {"Accept": "application/json"}
    token = os.environ.get("AIRFLOW_API_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as response:
        running = json.load(response)["total_entries"]
    print(f"{running} task instances running")


with DAG("db_session_in_task", start_date=pendulum.datetime(2024, 1, 1), schedule="@hourly", catchup=False):
    PythonOperator(task_id="count_running", python_callable=count_running)
