# Task 02: the Airflow 3 checker

Write `crew/python/verify_dag.py`. The crew runs it with the Airflow 3 venv's Python, one DAG file at a time:

    .venv-af3/bin/python -I crew/python/verify_dag.py sample-dags/dags/16_xcom_without_task_ids.py

It prints exactly one line on stdout that starts with `@@RESULT@@` followed by JSON (Airflow may log to stdout
too, so the marker matters):

    {"file": "...", "airflow": "3.4.1", "passed": false, "findings": [{"check": "xcom", "line": 13, "message": "..."}]}

## Checks (each finding names one of these `check` values)
- `parse`: load the file with `DagBag` (import from `airflow.dag_processing.dagbag`, fall back to
  `airflow.models.dagbag`; pass `include_examples=False` only if the signature accepts it). Every import error is
  a finding (line 0, the last line of the traceback). No DAG found is a finding.
- `context`: context variables Airflow 3 removed, found (a) inside `{{ ... }}` in any string literal,
  (b) as `context["name"]` subscripts, (c) as function parameter names. The removed names are execution_date,
  next_execution_date, prev_execution_date, prev_execution_date_success, next_ds, next_ds_nodash, prev_ds,
  prev_ds_nodash, tomorrow_ds, tomorrow_ds_nodash, yesterday_ds, yesterday_ds_nodash, triggering_dataset_events.
  Each message says what to use instead (logical_date, data_interval_start/end, macros.ds_add, triggering_asset_events).
- `xcom`: a `xcom_pull(...)` call with no positional args and no `task_ids=` keyword.
- `metadata_db`: `provide_session` / `create_session` / `Session` calls or decorators; `.query(Model)` with a
  metadata model (TaskInstance, DagRun, DagModel, XCom, Log); any `from airflow.api.client...` import.
- `catchup`: a `DAG(...)` / `dag(...)` call or bare `@dag` decorator without a `catchup` keyword.
- `dataset`: any use of the name `Dataset`.
- `removed_api`: `.following_schedule(`, `.previous_schedule(`, `.get_run_dates(` calls; a `sla_miss_callback=`
  keyword; an `"sla"` dict key or `sla=` keyword (SLAs silently do nothing in Airflow 3).
Deduplicate findings and sort them by line. Use only the standard library plus Airflow. Keep it under 250 lines.

## Done when
- `ruff check crew/python` passes.
- Run against the 28 DAGs: every file fails. Spot checks: 12 has two `context` findings on the template line;
  16 has an `xcom` finding at the `xcom_pull` line; 18 has a `catchup` finding; 20 has `removed_api` findings;
  22 has `dataset` and `context` findings; 25 and 27 have `metadata_db`; 28 has `removed_api` and `context`.
- Writing a fixed copy of 16 (Airflow 3 imports, `schedule=`, `task_ids="fetch"`) to /tmp and checking it gives `passed: true`.
