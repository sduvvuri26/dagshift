"""Trigger the weekly reorder DAG through the Airflow 3 API-backed trigger operator."""
import pendulum
from airflow.providers.standard.operators.trigger_dagrun import TriggerDagRunOperator
from airflow.sdk import DAG

with DAG(
    "contrib_and_api_client",
    start_date=pendulum.datetime(2024, 1, 1),
    schedule="@weekly",
    catchup=False,
):
    TriggerDagRunOperator(
        task_id="trigger_reorder",
        trigger_dag_id="weekly_reorder",
        trigger_run_id="manual-reorder",
    )
