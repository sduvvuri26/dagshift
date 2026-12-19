"""Process sales for each region in its own SubDAG."""
import pendulum
from airflow import DAG
from airflow.operators.dummy import DummyOperator
from airflow.operators.subdag import SubDagOperator

START = pendulum.datetime(2024, 1, 1)


def region_subdag(parent_id, region):
    sub = DAG(f"{parent_id}.{region}", start_date=START, schedule_interval="@daily", catchup=False)
    begin = DummyOperator(task_id="start", dag=sub)
    end = DummyOperator(task_id="end", dag=sub)
    begin >> end
    return sub


with DAG("subdag_regions", start_date=START, schedule_interval="@daily", catchup=False) as dag:
    for name in ["north", "south", "west"]:
        SubDagOperator(task_id=name, subdag=region_subdag("subdag_regions", name))
