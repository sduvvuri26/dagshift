"""Skip the promo push on days when marketing has paused it."""
import pendulum
from airflow import DAG
from airflow.models import Variable
from airflow.operators.bash import BashOperator
from airflow.operators.python import ShortCircuitOperator

with DAG("short_circuit_promo", start_date=pendulum.datetime(2024, 1, 1), schedule_interval="@daily", catchup=False) as dag:
    promo_enabled = ShortCircuitOperator(
        task_id="promo_enabled",
        python_callable=lambda: Variable.get("promo_enabled", default_var="true") == "true",
    )
    send = BashOperator(task_id="send_promo", bash_command="echo sending promo")
    promo_enabled >> send
