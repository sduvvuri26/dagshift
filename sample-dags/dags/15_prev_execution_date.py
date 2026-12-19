"""Report how long it has been since the last good inventory sync."""
import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG, get_current_context


def report_gap():
    context = get_current_context()
    # Start of the previous successful run's data interval (the old execution_date semantics).
    last_ok = context["prev_data_interval_start_success"]
    this_run = context["logical_date"]
    print(f"last good sync: {last_ok}, this run: {this_run}")


with DAG("prev_execution_date", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    PythonOperator(task_id="report_gap", python_callable=report_gap)
