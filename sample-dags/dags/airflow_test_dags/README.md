# Airflow test DAGs

These files are **unmodified copies** of the DAGs in `tests/dags/` of Apache Airflow 2.11.0
(https://github.com/apache/airflow/tree/2.11.0/tests/dags). They are used under the
[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0), and every file keeps its original license header.

Copyright The Apache Software Foundation. Apache Airflow is a trademark of the Apache Software Foundation.

Sub-folders are kept as they are. Left out: every `__init__.py`, and the non-Python files of the upstream folder
(`.airflowignore` files, the `.zip` packaged DAGs and its README).

Airflow's own test suite uses these DAGs, so several are deliberately broken or odd (invalid parameters, duplicate task
ids, no DAGs at all). The crew migrates them like any other DAG and parks the ones that cannot be fixed safely.
