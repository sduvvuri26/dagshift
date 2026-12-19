"""Kick off the inventory refresh once orders are summarised."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.trigger_dagrun import TriggerDagRunOperator

with DAG("trigger_downstream", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False) as dag:
    summarise = BashOperator(task_id="summarise_orders", bash_command="echo summarising orders")
    trigger = TriggerDagRunOperator(
        task_id="trigger_inventory_refresh",
        trigger_dag_id="inventory_refresh",
        wait_for_completion=False,
    )
    summarise >> trigger
