"""Compare today's revenue file against the previous day's."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator

with DAG("compare_with_yesterday", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    compare = BashOperator(
        task_id="compare_revenue",
        bash_command="diff /tmp/revenue/{{ yesterday_ds }}.csv /tmp/revenue/{{ prev_ds }}.csv || true",
    )
    archive = BashOperator(
        task_id="archive_previous",
        bash_command="gzip -f /tmp/revenue/{{ ds }}.csv",
    )
    compare >> archive
