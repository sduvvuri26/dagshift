"""Email the finance team when the nightly ledger export fails."""
from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.email import EmailOperator
from airflow.utils.dates import days_ago
from airflow.utils.trigger_rule import TriggerRule

with DAG("email_on_failure", start_date=days_ago(1), schedule_interval="@daily", catchup=False) as dag:
    export = BashOperator(task_id="export_ledger", bash_command="echo exporting ledger")
    alert = EmailOperator(
        task_id="alert_finance",
        to="team@example.com",
        subject="Ledger export failed",
        html_content="The nightly ledger export failed.",
        trigger_rule=TriggerRule.ONE_FAILED,
    )
    export >> alert
