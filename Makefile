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

AF3_PYTHON := $(CURDIR)/.venv-af3/bin/python

.PHONY: setup
setup: setup-airflow
	cd crew && npm ci

.PHONY: test
test:
	cd crew && DAGSHIFT_AIRFLOW3_PYTHON="$(AF3_PYTHON)" npm test

.PHONY: plug-test
plug-test:
	cd crew && DAGSHIFT_AIRFLOW3_PYTHON="$(AF3_PYTHON)" npm run plug-test

# Run the night. Reads .env when it exists and keeps a copy of the output in .dagshift/night.log.
.PHONY: night
night:
	mkdir -p .dagshift
	set -a; [ -f .env ] && . ./.env; set +a; \
	  export DAGSHIFT_REPO_DIR="$${DAGSHIFT_REPO_DIR:-$(CURDIR)}"; \
	  export DAGSHIFT_AIRFLOW3_PYTHON="$${DAGSHIFT_AIRFLOW3_PYTHON:-$(AF3_PYTHON)}"; \
	  cd crew && node src/cli.ts run 2>&1 | tee "$(CURDIR)/.dagshift/night.log"

.PHONY: report
report:
	set -a; [ -f .env ] && . ./.env; set +a; \
	  export DAGSHIFT_REPO_DIR="$${DAGSHIFT_REPO_DIR:-$(CURDIR)}"; \
	  cd crew && node src/cli.ts report

# Prepare a clean re-run: close the crew's open PRs, delete its branches and clear its state. Reads .env like night.
# Without ARGS=--yes it only prints what it would do:  make reset  /  make reset ARGS=--yes
.PHONY: reset
reset:
	set -a; [ -f .env ] && . ./.env; set +a; \
	  export DAGSHIFT_REPO_DIR="$${DAGSHIFT_REPO_DIR:-$(CURDIR)}"; \
	  cd crew && node src/cli.ts reset $(ARGS)

.PHONY: clean
clean:
	-git worktree prune
	rm -rf .dagshift/report .dagshift/worktrees .dagshift/tasks .dagshift/crew.sqlite* .dagshift/night.log \
	  crew/dist crew/coverage .scannerwork
