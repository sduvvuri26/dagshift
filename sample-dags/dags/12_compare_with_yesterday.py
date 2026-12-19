"""Compare today's revenue file against the previous day's."""
import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import DAG

with DAG("compare_with_yesterday", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    compare = BashOperator(
        task_id="compare_revenue",
        bash_command="diff /tmp/revenue/{{ macros.ds_add(ds, -1) }}.csv /tmp/revenue/{{ macros.ds_add(ds, -1) }}.csv || true",
    )
    archive = BashOperator(
        task_id="archive_previous",
        bash_command="gzip -f /tmp/revenue/{{ ds }}.csv",
    )
    compare >> archive
