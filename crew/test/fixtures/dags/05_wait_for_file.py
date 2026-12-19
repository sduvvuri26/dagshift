"""Wait for the supplier's stock file before loading inventory."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.sensors.filesystem import FileSensor

with DAG("wait_for_file", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False) as dag:
    wait = FileSensor(
        task_id="wait_for_stock_file",
        filepath="/data/inbound/stock.csv",
        mode="reschedule",
        poke_interval=300,
    )
    load = BashOperator(task_id="load_stock", bash_command="echo loading /data/inbound/stock.csv")
    wait >> load
