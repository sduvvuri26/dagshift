# Airflow example DAGs

These files are **unmodified copies** of the example DAGs that ship with Apache Airflow 2.11.2
(`airflow/example_dags/`). They are used under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0),
and every file keeps its original license header.

Copyright 2013-2025 The Apache Software Foundation. Apache Airflow is a trademark of the Apache Software Foundation.

Left out: `__init__.py`, and the examples that import `airflow.example_dags.*` or Kubernetes
(`example_bash_decorator`, `example_kubernetes_executor`, `example_local_kubernetes_executor`,
`example_subdag_operator`, `example_workday_timetable`).

The crew migrates these like any other DAG, on its own branches. When Airflow 3 ships a file of the same name, the crew
compares its fix with the official one.
