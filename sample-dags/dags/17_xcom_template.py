"""Hand the exported file path to a shell step through XCom."""
import os
import tempfile

import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG


def export(ti):
    ti.xcom_push(key="path", value=os.path.join(tempfile.gettempdir(), "sales", "export.csv"))


with DAG("xcom_template", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    first = PythonOperator(task_id="export", python_callable=export)
    second = BashOperator(task_id="upload", bash_command="echo uploading {{ ti.xcom_pull(task_ids='export', key='path') }}")
    first >> second
