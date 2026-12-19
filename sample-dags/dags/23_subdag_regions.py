"""Process sales for each region in its own TaskGroup."""
import pendulum
from airflow.providers.standard.operators.empty import EmptyOperator
from airflow.sdk import DAG, TaskGroup

START = pendulum.datetime(2024, 1, 1)


def region_group(region):
    with TaskGroup(group_id=region) as group:
        begin = EmptyOperator(task_id="start")
        end = EmptyOperator(task_id="end")
        begin >> end
    return group


with DAG("subdag_regions", start_date=START, schedule="@daily", catchup=False) as dag:
    for name in ["north", "south", "west"]:
        region_group(name)
