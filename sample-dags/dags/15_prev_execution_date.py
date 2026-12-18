"""Report how long it has been since the last good inventory sync."""
import pendulum
from airflow import DAG
from airflow.operators.python import PythonOperator, get_current_context


def report_gap():
    context = get_current_context()
    last_ok = context["prev_execution_date_success"]
    this_run = context["execution_date"]
    print(f"last good sync: {last_ok}, this run: {this_run}")


with DAG("prev_execution_date", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    PythonOperator(task_id="report_gap", python_callable=report_gap)
