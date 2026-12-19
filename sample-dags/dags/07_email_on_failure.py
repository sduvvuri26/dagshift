"""Email the finance team when the nightly ledger export fails."""
from datetime import datetime, timezone

from airflow.providers.smtp.operators.smtp import EmailOperator
from airflow.providers.standard.operators.bash import BashOperator
from airflow.sdk import DAG, TriggerRule

with DAG(
    "email_on_failure",
    start_date=datetime(2024, 1, 1, tzinfo=timezone.utc),
    schedule="@daily",
    catchup=False,
) as dag:
    export = BashOperator(task_id="export_ledger", bash_command="echo exporting ledger")
    alert = EmailOperator(
        task_id="alert_finance",
        to="team@example.com",
        subject="Ledger export failed",
        html_content="The nightly ledger export failed.",
        trigger_rule=TriggerRule.ONE_FAILED,
    )
    export >> alert
