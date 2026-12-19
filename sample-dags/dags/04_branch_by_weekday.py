"""Run the weekend restock job only on Saturdays and Sundays."""
import pendulum
from airflow.providers.standard.operators.empty import EmptyOperator
from airflow.providers.standard.operators.python import BranchPythonOperator
from airflow.sdk import DAG


def choose(**context):
    if context["logical_date"].weekday() >= 5:
        return "weekend_restock"
    return "weekday_noop"


with DAG("branch_by_weekday", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False) as dag:
    branch = BranchPythonOperator(task_id="branch", python_callable=choose)
    weekend = EmptyOperator(task_id="weekend_restock")
    weekday = EmptyOperator(task_id="weekday_noop")
    branch >> [weekend, weekday]
