"""Count running task instances so ops can spot a backed-up shop pipeline."""
import pendulum
from airflow import DAG
from airflow.models import TaskInstance
from airflow.operators.python import PythonOperator
from airflow.utils.session import provide_session


@provide_session
def count_running(session=None):
    running = session.query(TaskInstance).filter(TaskInstance.state == "running").count()
    print(f"{running} task instances running")


with DAG("db_session_in_task", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@hourly", catchup=False):
    PythonOperator(task_id="count_running", python_callable=count_running)
