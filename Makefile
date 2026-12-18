export AIRFLOW_HOME := $(CURDIR)/.dagshift/airflow-home

AF2_VERSION := 2.11.2
AF3_VERSION := 3.4.1
RUFF_VERSION := 0.16.9
PY := 3.12
CONSTRAINTS_URL := https://raw.githubusercontent.com/apache/airflow/constraints

.PHONY: setup-airflow
setup-airflow:
	mkdir -p "$(AIRFLOW_HOME)"
	uv venv --python $(PY) .venv-af2
	uv pip install --python .venv-af2/bin/python "apache-airflow==$(AF2_VERSION)" \
		--constraint "$(CONSTRAINTS_URL)-$(AF2_VERSION)/constraints-$(PY).txt"
	.venv-af2/bin/airflow db migrate
	uv venv --python $(PY) .venv-af3
	uv pip install --python .venv-af3/bin/python "apache-airflow==$(AF3_VERSION)" "ruff==$(RUFF_VERSION)" \
		--constraint "$(CONSTRAINTS_URL)-$(AF3_VERSION)/constraints-$(PY).txt"
