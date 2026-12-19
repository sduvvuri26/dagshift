"""Trigger the weekly reorder DAG through the local API client."""
import pendulum
from airflow import DAG
from airflow.api.client.local_client import Client
from airflow.operators.python import PythonOperator


def trigger_reorder():
    client = Client(None, None)
    client.trigger_dag(dag_id="weekly_reorder", run_id="manual-reorder")


with DAG("contrib_and_api_client", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@weekly", catchup=False):
    PythonOperator(task_id="trigger_reorder", python_callable=trigger_reorder)
