"""Clear the shop's temporary export folder every night."""
import pendulum
from airflow import DAG
from airflow.operators.bash_operator import BashOperator
from airflow.operators.dummy_operator import DummyOperator

with DAG("cleanup_tmp", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False) as dag:
    start = DummyOperator(task_id="start")
    purge = BashOperator(task_id="purge", bash_command="find /tmp/shop-exports -mtime +2 -delete")
    done = DummyOperator(task_id="done")
    start >> purge >> done
