"""Run the per-channel sales ETL as one task group per channel."""
import pendulum
from airflow.decorators import dag, task, task_group


@dag(schedule_interval="@daily", start_date=pendulum.datetime(2024, 1, 1), catchup=False)
def task_group_etl():
    for channel in ["web", "mobile", "marketplace"]:

        @task_group(group_id=f"etl_{channel}")
        def etl(channel=channel):
            @task
            def extract(name):
                return f"{name}-rows"

            @task
            def load(rows):
                print(rows)

            load(extract(channel))

        etl()


task_group_etl()
