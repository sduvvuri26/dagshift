"""Publish the cleaned orders table for downstream consumers."""
import pendulum
from airflow import DAG
from airflow.datasets import Dataset
from airflow.operators.bash import BashOperator

ORDERS = Dataset("file:///data/warehouse/orders.parquet")

with DAG("dataset_producer", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    BashOperator(
        task_id="write_orders",
        bash_command="echo writing orders table",
        outlets=[ORDERS],
    )
