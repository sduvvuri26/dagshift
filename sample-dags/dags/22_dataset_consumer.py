"""Rebuild the revenue dashboard whenever the orders table updates."""
import pendulum
from airflow import DAG
from airflow.datasets import Dataset
from airflow.operators.python import PythonOperator

ORDERS = Dataset("file:///data/warehouse/orders.parquet")


def rebuild(**context):
    events = context["triggering_dataset_events"]
    print(f"rebuilding after {len(events)} dataset update(s)")


with DAG("dataset_consumer", start_date=pendulum.datetime(2024, 1, 1), schedule=[ORDERS], catchup=False):
    PythonOperator(task_id="rebuild_dashboard", python_callable=rebuild)
