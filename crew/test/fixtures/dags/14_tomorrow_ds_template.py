"""Schedule tomorrow's flash-sale banner with templated dates."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator

with DAG("tomorrow_ds_template", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    banner = BashOperator(
        task_id="schedule_banner",
        bash_command="echo 'banner for {{ tomorrow_ds }} (run {{ execution_date }})'",
    )
    report = BashOperator(
        task_id="log_next_run",
        bash_command="echo 'next run at {{ next_execution_date }}'",
    )
    banner >> report
