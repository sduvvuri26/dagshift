"""Pass a batch id between two inventory tasks through XCom."""
import pendulum
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk import DAG


def produce(ti):
    ti.xcom_push(key="batch", value="batch-001")


def consume(ti):
    print(ti.xcom_pull(task_ids="produce", key="batch"))


with DAG("xcom_without_task_ids", start_date=pendulum.datetime(2024, 1, 1), schedule="@daily", catchup=False):
    first = PythonOperator(task_id="produce", python_callable=produce)
    second = PythonOperator(task_id="consume", python_callable=consume)
    first >> second
