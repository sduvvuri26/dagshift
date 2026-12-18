"""Pull hourly weather readings for the shop's delivery regions."""
import pendulum
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.python import PythonOperator

REGIONS = ["north", "south", "east", "west"]


def fetch_region(region, **_):
    print(f"fetching weather for {region}")


with DAG("weather_ingest", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@hourly", catchup=False) as dag:
    start = BashOperator(task_id="start", bash_command="echo starting weather pull")
    for region in REGIONS:
        fetch = PythonOperator(task_id=f"fetch_{region}", python_callable=fetch_region, op_kwargs={"region": region})
        start >> fetch
