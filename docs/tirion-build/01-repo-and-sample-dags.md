# Task 01: repository skeleton and the sample Airflow 2.x DAGs

We are building **DAGshift**: an overnight crew of agents that migrates Apache Airflow 2.x DAGs to Airflow 3,
one DAG at a time, and opens a pull request per DAG. This task creates the repo skeleton and the DAGs the crew
will migrate. Keep everything vendor-neutral: open-source Apache Airflow only, no managed-service names.

## Create
1. `.gitignore` first: `.env`, `.env.*` (but not `.env.example`), `*.pem`, `*.key`, `secrets*`, `credentials*`,
   `.claude/`, `.DS_Store`, `.idea/`, `.vscode/`, `.dagshift/`, `.omega/`, `node_modules/`, `__pycache__/`,
   `*.pyc`, `.pytest_cache/`, `.ruff_cache/`, `.scannerwork/`, `.venv*/`, `dist/`, `crew/coverage/`.
2. `pyproject.toml` with only a Ruff section: line-length 120, target py310.
3. `LICENSE`: MIT, copyright 2026 sduvvuri26.
4. `Makefile` with a `setup-airflow` target that uses uv to create two Python 3.12 venvs, pinned with the
   official constraints files:
   - `.venv-af2`: `apache-airflow==2.11.2` (constraints-2.11.2/constraints-3.12.txt)
   - `.venv-af3`: `apache-airflow==3.4.1` and `ruff==0.16.9` (constraints-3.4.1/constraints-3.12.txt)
   Export `AIRFLOW_HOME=$(CURDIR)/.dagshift/airflow-home` so nothing lands in the user's home folder.
   Run `make setup-airflow` yourself and check both installs work (`airflow version`).
5. `sample-dags/dags/`: 28 small, realistic Airflow **2.11** DAGs for an imaginary small online shop
   (weather, orders, inventory, marketing, finance). Each file has a one-line module docstring, is 10 to 35
   lines, and plants the breakage listed below. File names exactly as listed.

| File | Airflow 3 breakage it must contain |
|---|---|
| 01_weather_ingest.py | `schedule_interval="@hourly"`, `airflow.operators.bash` / `.python` imports, a loop of PythonOperators |
| 02_orders_daily.py | TaskFlow with `from airflow.decorators import dag, task`, `schedule_interval` |
| 03_cleanup_tmp.py | `airflow.operators.bash_operator.BashOperator`, `airflow.operators.dummy_operator.DummyOperator` |
| 04_branch_by_weekday.py | `airflow.operators.dummy.DummyOperator`, BranchPythonOperator using `context["logical_date"]` |
| 05_wait_for_file.py | `airflow.sensors.filesystem.FileSensor` in reschedule mode |
| 06_trigger_downstream.py | `airflow.operators.trigger_dagrun.TriggerDagRunOperator` |
| 07_email_on_failure.py | `from airflow.utils.dates import days_ago`, `start_date=days_ago(1)`, EmailOperator |
| 08_external_sensor.py | `airflow.sensors.external_task.ExternalTaskSensor` |
| 09_short_circuit.py | ShortCircuitOperator, `Variable.get(..., default_var=...)` inside a lambda |
| 10_task_group_etl.py | `from airflow.decorators import dag, task, task_group`, groups built in a loop |
| 11_partition_by_execution_date.py | `context["execution_date"]` in Python and `{{ execution_date.strftime(...) }}` in a template |
| 12_compare_with_yesterday.py | template using `{{ yesterday_ds }}` and `{{ prev_ds }}` |
| 13_window_next_ds.py | python_callable with parameters `(ds, next_ds, **_)` |
| 14_tomorrow_ds_template.py | templates using `{{ tomorrow_ds }}`, `{{ execution_date }}`, `{{ next_execution_date }}` |
| 15_prev_execution_date.py | `get_current_context()["prev_execution_date_success"]` and `["execution_date"]` |
| 16_xcom_without_task_ids.py | `ti.xcom_pull(key="batch")` with no `task_ids` |
| 17_xcom_template.py | `{{ ti.xcom_pull(key='path') }}` in a template, no `task_ids` |
| 18_cron_backfill.py | cron `schedule_interval`, **no `catchup` argument** (relies on Airflow 2's default True) |
| 19_timedelta_schedule.py | `schedule_interval=timedelta(minutes=20)` |
| 20_default_args_sla.py | `sla_miss_callback=...` and `default_args={"sla": timedelta(hours=1)}` |
| 21_dataset_producer.py | `from airflow.datasets import Dataset`, `outlets=[Dataset(...)]` |
| 22_dataset_consumer.py | `schedule=[Dataset(...)]`, `context["triggering_dataset_events"]` |
| 23_subdag_regions.py | SubDagOperator built by a factory, DummyOperator start/end |
| 24_subdag_nested_deps.py | SubDagOperator with internal dependencies, classic `dag=` style (no context manager) |
| 25_db_session_in_task.py | `@provide_session` task doing `session.query(TaskInstance)` |
| 26_dagrun_cleanup_db.py | `settings.Session()` deleting old `DagRun` rows |
| 27_contrib_and_api_client.py | `from airflow.api.client.local_client import Client`, `client.trigger_dag(...)` |
| 28_custom_timetable_plugin.py | `dag.following_schedule(execution_date)` inside a task |

Every DAG except 18 sets `catchup=False`. No DAG may depend on anything outside Airflow 2.11 core and its
standard providers. Do not use real email addresses (use team@example.com).

## Done when
Run from the repo root, with `AIRFLOW_HOME` set as in the Makefile:

    for f in sample-dags/dags/*.py; do .venv-af2/bin/python -c "from airflow.models import DagBag; import sys; b=DagBag('$f', include_examples=False); sys.exit(1 if b.import_errors or not b.dag_ids else 0)" || echo "FAIL 2.11 $f"; done

prints nothing, and the same loop with `.venv-af3/bin/python` and `from airflow.dag_processing.dagbag import DagBag; b=DagBag('$f')`
prints FAIL for all 28 files. `ruff check sample-dags` passes.
