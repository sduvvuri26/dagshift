"""Hand the exported file path to a shell step through XCom."""
import os
import tempfile

import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.python import PythonOperator


def export(ti):
    ti.xcom_push(key="path", value=os.path.join(tempfile.gettempdir(), "sales", "export.csv"))


with DAG("xcom_template", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    first = PythonOperator(task_id="export", python_callable=export)
    second = BashOperator(task_id="upload", bash_command="echo uploading {{ ti.xcom_pull(key='path') }}")
    first >> second
