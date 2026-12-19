"""Refresh the live stock levels every twenty minutes."""
from datetime import timedelta

import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator

with DAG(
    "timedelta_schedule",
    start_date=pendulum.datetime(2024, 1, 1),
    schedule_interval=timedelta(minutes=20),
    catchup=False,
):
    BashOperator(task_id="refresh_stock", bash_command="echo refreshing stock levels")
