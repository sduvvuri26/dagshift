"""Publish the cleaned orders table for downstream consumers."""
import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import DAG, Asset

ORDERS = Asset("file:///data/warehouse/orders.parquet")

with DAG("dataset_producer", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    BashOperator(
        task_id="write_orders",
        bash_command="echo writing orders table",
        outlets=[ORDERS],
    )
