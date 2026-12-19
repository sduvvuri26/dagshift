"""Compute daily order totals with the TaskFlow API."""
import pendulum
from airflow.decorators import dag, task


@dag(schedule_interval="@daily", start_date=pendulum.datetime(2024, 1, 1), catchup=False)
def orders_daily():
    @task
    def extract():
        return [{"order_id": 1, "total": 25.0}, {"order_id": 2, "total": 40.5}]

    @task
    def summarize(orders):
        print(sum(o["total"] for o in orders))

    summarize(extract())


orders_daily()
