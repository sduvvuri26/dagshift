"""Log the date window covered by each marketing campaign run."""
import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG


def log_window(ds, data_interval_end, **_):
    next_ds = data_interval_end.strftime("%Y-%m-%d")
    print(f"campaign window: {ds} -> {next_ds}")


with DAG("window_next_ds", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    PythonOperator(task_id="log_window", python_callable=log_window)
