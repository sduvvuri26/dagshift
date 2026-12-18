"""Close the books each night and flag runs that overshoot the SLA."""
from datetime import timedelta

import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator


def notify_sla_miss(dag, task_list, blocking_task_list, slas, blocking_tis):
    print(f"SLA missed in {dag.dag_id}: {task_list}")


with DAG(
    "default_args_sla",
    start_date=pendulum.datetime(2024, 1, 1),
    schedule_interval="@daily",
    catchup=False,
    default_args={"sla": timedelta(hours=1)},
    sla_miss_callback=notify_sla_miss,
):
    close_books = BashOperator(task_id="close_books", bash_command="echo closing the books")
    reconcile = BashOperator(task_id="reconcile", bash_command="echo reconciling payments")
    close_books >> reconcile
