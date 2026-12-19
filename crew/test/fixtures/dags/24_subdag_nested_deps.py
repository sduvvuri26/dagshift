"""Run the campaign pipeline as a SubDAG with its own task dependencies."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.subdag import SubDagOperator

START = pendulum.datetime(2024, 1, 1)


def campaign_subdag(parent_id, child_id):
    sub = DAG(f"{parent_id}.{child_id}", start_date=START, schedule_interval="@daily", catchup=False)
    pick = BashOperator(task_id="pick_audience", bash_command="echo picking audience", dag=sub)
    render = BashOperator(task_id="render_email", bash_command="echo rendering email", dag=sub)
    send = BashOperator(task_id="send_email", bash_command="echo sending email", dag=sub)
    pick >> render >> send
    return sub


parent = DAG("subdag_nested_deps", start_date=START, schedule_interval="@daily", catchup=False)
campaign = SubDagOperator(task_id="campaign", subdag=campaign_subdag("subdag_nested_deps", "campaign"), dag=parent)
