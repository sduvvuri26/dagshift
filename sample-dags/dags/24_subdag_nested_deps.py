"""Run the campaign pipeline as a TaskGroup with its own task dependencies."""
import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import DAG, TaskGroup

START = pendulum.datetime(2024, 1, 1)

with DAG("subdag_nested_deps", start_date=START, schedule="@daily", catchup=False) as parent:
    with TaskGroup(group_id="campaign") as campaign:
        pick = BashOperator(task_id="pick_audience", bash_command="echo picking audience")
        render = BashOperator(task_id="render_email", bash_command="echo rendering email")
        send = BashOperator(task_id="send_email", bash_command="echo sending email")
        pick >> render >> send
