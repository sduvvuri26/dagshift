"""Clear the shop's temporary export folder every night."""
import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.providers.standard.operators.empty import EmptyOperator
from airflow.sdk import DAG

with DAG("cleanup_tmp", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False) as dag:
    start = EmptyOperator(task_id="start")
    purge = BashOperator(task_id="purge", bash_command="find /tmp/shop-exports -mtime +2 -delete")
    done = EmptyOperator(task_id="done")
    start >> purge >> done
