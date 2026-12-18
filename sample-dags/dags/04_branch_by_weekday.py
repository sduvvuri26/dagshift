"""Run the weekend restock job only on Saturdays and Sundays."""
import pendulum
from airflow import DAG
from airflow.operators.dummy import DummyOperator
from airflow.operators.python import BranchPythonOperator


def choose(**context):
    if context["logical_date"].weekday() >= 5:
        return "weekend_restock"
    return "weekday_noop"


with DAG("branch_by_weekday", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False) as dag:
    branch = BranchPythonOperator(task_id="branch", python_callable=choose)
    weekend = DummyOperator(task_id="weekend_restock")
    weekday = DummyOperator(task_id="weekday_noop")
    branch >> [weekend, weekday]
