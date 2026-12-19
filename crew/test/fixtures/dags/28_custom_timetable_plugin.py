"""Work out the next scheduled run time for the nightly price sync."""
import pendulum
from airflow import DAG
from airflow.operators.python import PythonOperator


def next_run(dag, execution_date, **_):
    print(f"next price sync at {dag.following_schedule(execution_date)}")


with DAG("custom_timetable_plugin", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    PythonOperator(task_id="next_run", python_callable=next_run)
