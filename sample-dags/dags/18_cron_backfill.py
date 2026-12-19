"""Rebuild the weekday sales rollup at 06:00, catching up on missed runs."""
import pendulum
from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import DAG
from airflow.timetables.interval import CronDataIntervalTimetable

with DAG(
    "cron_backfill",
    start_date=pendulum.datetime(2024, 1, 1),
    schedule=CronDataIntervalTimetable("0 6 * * 1-5", timezone="UTC"),
    catchup=True,
):
    rollup = BashOperator(task_id="rollup", bash_command="echo rolling up sales for {{ ds }}")
    publish = BashOperator(task_id="publish", bash_command="echo publishing rollup for {{ ds }}")
    notify = BashOperator(task_id="notify", bash_command="echo rollup ready for {{ ds }}")
    rollup >> publish >> notify
