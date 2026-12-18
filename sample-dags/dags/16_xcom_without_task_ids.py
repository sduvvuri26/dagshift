"""Pass a batch id between two inventory tasks through XCom."""
import pendulum
from airflow import DAG
from airflow.operators.python import PythonOperator


def produce(ti):
    ti.xcom_push(key="batch", value="batch-001")


def consume(ti):
    print(ti.xcom_pull(key="batch"))


with DAG("xcom_without_task_ids", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    first = PythonOperator(task_id="produce", python_callable=produce)
    second = PythonOperator(task_id="consume", python_callable=consume)
    first >> second
