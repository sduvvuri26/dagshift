"""Schedule tomorrow's flash-sale banner with templated dates."""
import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import DAG

with DAG("tomorrow_ds_template", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    banner = BashOperator(
        task_id="schedule_banner",
        bash_command="echo 'banner for {{ macros.ds_add(ds, 1) }} (run {{ logical_date }})'",
    )
    report = BashOperator(
        task_id="log_next_run",
        bash_command="echo 'next run at {{ data_interval_end }}'",
    )
    banner >> report
