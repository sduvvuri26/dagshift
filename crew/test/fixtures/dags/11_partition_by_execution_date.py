"""Write daily sales exports into date-partitioned folders."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.python import PythonOperator


def partition_path(**context):
    print(context["execution_date"].strftime("year=%Y/month=%m/day=%d"))


with DAG("partition_by_execution_date", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False):
    path = PythonOperator(task_id="partition_path", python_callable=partition_path)
    export = BashOperator(
        task_id="export_sales",
        bash_command="mkdir -p /tmp/sales/{{ execution_date.strftime('%Y/%m/%d') }}",
    )
    path >> export
