"""Process sales for each region in its own TaskGroup."""
import pendulum
from airflow.providers.standard.operators.empty import EmptyOperator
from airflow.sdk import DAG, TaskGroup

START = pendulum.datetime(2024, 1, 1)


with DAG("subdag_regions", start_date=START, schedule="@daily", catchup=False) as dag:
    for name in ["north", "south", "west"]:
        with TaskGroup(group_id=name):
            begin = EmptyOperator(task_id="start")
            end = EmptyOperator(task_id="end")
            begin >> end
