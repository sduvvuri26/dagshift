"""Log the date window covered by each marketing campaign run."""
import pendulum
from airflow import DAG
from airflow.operators.python import PythonOperator


def log_window(ds, next_ds, **_):
    print(f"campaign window: {ds} -> {next_ds}")


with DAG("window_next_ds", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    PythonOperator(task_id="log_window", python_callable=log_window)
