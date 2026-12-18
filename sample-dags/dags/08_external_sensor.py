"""Wait for the orders DAG before building the finance summary."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.sensors.external_task import ExternalTaskSensor

with DAG("external_sensor", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False) as dag:
    wait_for_orders = ExternalTaskSensor(
        task_id="wait_for_orders",
        external_dag_id="orders_daily",
        external_task_id="summarize",
        timeout=3600,
    )
    build = BashOperator(task_id="build_summary", bash_command="echo building finance summary")
    wait_for_orders >> build
