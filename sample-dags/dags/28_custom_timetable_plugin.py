"""Work out the next scheduled run time for the nightly price sync."""
import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG


def next_run(data_interval_end, **_):
    # For the @daily timetable the next scheduled run starts where the current data interval ends.
    print(f"next price sync at {data_interval_end}")


with DAG("custom_timetable_plugin", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    PythonOperator(task_id="next_run", python_callable=next_run)
