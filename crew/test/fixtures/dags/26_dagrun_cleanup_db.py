"""Delete DAG run history older than ninety days."""
from datetime import timedelta

import pendulum
from airflow import DAG, settings
from airflow.models import DagRun
from airflow.operators.python import PythonOperator
from airflow.utils import timezone


def purge_old_runs():
    cutoff = timezone.utcnow() - timedelta(days=90)
    session = settings.Session()
    session.query(DagRun).filter(DagRun.execution_date < cutoff).delete()
    session.commit()


with DAG("dagrun_cleanup_db", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@weekly", catchup=False):
    PythonOperator(task_id="purge_old_runs", python_callable=purge_old_runs)
