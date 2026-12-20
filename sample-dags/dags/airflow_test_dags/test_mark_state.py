#
# Licensed to the Apache Software Foundation (ASF) under one
# or more contributor license agreements.  See the NOTICE file
# distributed with this work for additional information
# regarding copyright ownership.  The ASF licenses this file
# to you under the Apache License, Version 2.0 (the
# "License"); you may not use this file except in compliance
# with the License.  You may obtain a copy of the License at
#
#   http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing,
# software distributed under the License is distributed on an
# "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
# KIND, either express or implied.  See the License for the
# specific language governing permissions and limitations
# under the License.
from __future__ import annotations

import json
import os
import time
from datetime import datetime
from time import sleep
from urllib import request

from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG

# Task states, as accepted and reported by the Airflow REST API.
RUNNING = "running"
SUCCESS = "success"
FAILED = "failed"
SKIPPED = "skipped"

DEFAULT_DATE = datetime(2016, 1, 1)

args = {
    "owner": "airflow",
    "start_date": DEFAULT_DATE,
}


dag_id = "test_mark_state"
dag = DAG(dag_id=dag_id, schedule=None, catchup=True, default_args=args)


def _api_request(method, ti, payload=None):
    """Call the task instance endpoint of the Airflow REST API (tasks cannot use the metadata DB)."""
    base_url = os.environ.get("AIRFLOW_API_URL", "http://localhost:8080").rstrip("/")
    url = f"{base_url}/api/v2/dags/{ti.dag_id}/dagRuns/{ti.run_id}/taskInstances/{ti.task_id}"
    headers = {"Content-Type": "application/json"}
    token = os.environ.get("AIRFLOW_API_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(payload).encode() if payload is not None else None
    req = request.Request(url, data=data, headers=headers, method=method)
    with request.urlopen(req, timeout=30) as response:  # noqa: S310
        return json.load(response)


def _get_state(ti):
    return _api_request("GET", ti)["state"]


def _set_state(ti, new_state):
    _api_request("PATCH", ti, {"new_state": new_state})


def success_callback(context):
    assert context["dag_run"].dag_id == dag_id


def sleep_execution():
    time.sleep(1)


def slow_execution():
    import re

    re.match(r"(a?){30}a{30}", "a" * 30)


def test_mark_success_no_kill(ti):
    assert _get_state(ti) == RUNNING
    # Simulate marking this successful in the UI
    _set_state(ti, SUCCESS)
    # The below code will not run as heartbeat will detect change of state
    sleep(10)


PythonOperator(
    task_id="test_mark_success_no_kill",
    python_callable=test_mark_success_no_kill,
    dag=dag,
    on_success_callback=success_callback,
)


def check_failure(context):
    assert context["dag_run"].dag_id == dag_id
    assert context["exception"] == "task marked as failed externally"


def test_mark_failure_externally(ti):
    assert RUNNING == _get_state(ti)
    print("Marking TI as failed 'externally'")
    _set_state(ti, FAILED)

    sleep(10)
    msg = "This should not happen -- the state change should be noticed and the task should get killed"
    raise RuntimeError(msg)


PythonOperator(
    task_id="test_mark_failure_externally",
    python_callable=test_mark_failure_externally,
    on_failure_callback=check_failure,
    dag=dag,
)


def test_mark_skipped_externally(ti):
    assert RUNNING == _get_state(ti)
    sleep(0.1)  # for timeout
    print("Marking TI as skipped 'externally'")
    _set_state(ti, SKIPPED)

    sleep(10)
    msg = "This should not happen -- the state change should be noticed and the task should get killed"
    raise RuntimeError(msg)


PythonOperator(task_id="test_mark_skipped_externally", python_callable=test_mark_skipped_externally, dag=dag)

PythonOperator(task_id="dummy", python_callable=lambda: True, dag=dag)

PythonOperator(task_id="slow_execution", python_callable=slow_execution, dag=dag)

PythonOperator(task_id="sleep_execution", python_callable=sleep_execution, dag=dag)
