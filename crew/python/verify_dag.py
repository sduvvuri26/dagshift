"""Check one DAG file against Airflow 3 and print a single @@RESULT@@ JSON line."""

import ast
import inspect
import json
import os
import re
import sys

REMOVED_CONTEXT = {
    "execution_date": "use logical_date",
    "next_execution_date": "use data_interval_end",
    "prev_execution_date": "use data_interval_start (or look up the previous run via dag_run)",
    "prev_execution_date_success": "look up the previous successful run via dag_run; no direct replacement",
    "next_ds": "use data_interval_end (e.g. data_interval_end | ds)",
    "next_ds_nodash": "use data_interval_end | ds_nodash",
    "prev_ds": "use macros.ds_add(ds, -1) or data_interval_start",
    "prev_ds_nodash": "use data_interval_start | ds_nodash",
    "tomorrow_ds": "use macros.ds_add(ds, 1)",
    "tomorrow_ds_nodash": "use macros.ds_add(ds, 1) with dashes removed",
    "yesterday_ds": "use macros.ds_add(ds, -1)",
    "yesterday_ds_nodash": "use macros.ds_add(ds, -1) with dashes removed",
    "triggering_dataset_events": "use triggering_asset_events",
}
METADATA_MODELS = {"TaskInstance", "DagRun", "DagModel", "XCom", "Log"}
SESSION_NAMES = {"provide_session", "create_session", "Session"}
REMOVED_METHODS = {"following_schedule", "previous_schedule", "get_run_dates"}
TEMPLATE = re.compile(r"\{[{%](.*?)[}%]\}", re.DOTALL)
IDENT = re.compile(r"[A-Za-z_]\w*")
XCOM_IN_TEMPLATE = re.compile(r"xcom_pull\(([^)]*)\)")


def name_of(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def context_message(name):
    return f"'{name}' was removed in Airflow 3: {REMOVED_CONTEXT[name]}"


def xcom_message():
    return "xcom_pull() without task_ids returns nothing useful in Airflow 3: pass task_ids explicitly"


def check_template(text, base_line, add):
    for match in TEMPLATE.finditer(text):
        line = base_line + text.count("\n", 0, match.start())
        expr = match.group(1)
        for ident in IDENT.findall(expr):
            if ident in REMOVED_CONTEXT:
                add("context", line, context_message(ident))
        for call in XCOM_IN_TEMPLATE.finditer(expr):
            parts = [p.strip() for p in call.group(1).split(",") if p.strip()]
            if not any("=" not in p for p in parts) and not any(p.startswith("task_ids") for p in parts):
                add("xcom", line, xcom_message())


def check_call(node, add):
    fname = name_of(node.func)
    kwargs = {k.arg for k in node.keywords}
    if fname == "xcom_pull" and not node.args and "task_ids" not in kwargs and None not in kwargs:
        add("xcom", node.lineno, xcom_message())
    if fname in SESSION_NAMES:
        add("metadata_db", node.lineno, f"{fname}() touches the metadata DB, which tasks cannot access in Airflow 3")
    if fname == "query" and any(name_of(a) in METADATA_MODELS for a in node.args):
        add("metadata_db", node.lineno, ".query() on a metadata model is not allowed in tasks in Airflow 3")
    if fname in ("DAG", "dag") and "catchup" not in kwargs and None not in kwargs:
        add("catchup", node.lineno, "no catchup= set: Airflow 3 defaults to False, Airflow 2 defaulted to True")
    if fname in REMOVED_METHODS and isinstance(node.func, ast.Attribute):
        add("removed_api", node.lineno, f".{fname}() was removed in Airflow 3: use the timetable API")
    for kw in node.keywords:
        if kw.arg == "sla_miss_callback":
            add("removed_api", kw.value.lineno, "sla_miss_callback was removed in Airflow 3 and silently does nothing")
        if kw.arg == "sla":
            add("removed_api", kw.value.lineno, "sla= was removed in Airflow 3 and silently does nothing")


def check_ast(tree, add):
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            check_template(node.value, node.lineno, add)
        elif isinstance(node, ast.Subscript):
            key = node.slice
            if isinstance(key, ast.Constant) and key.value in REMOVED_CONTEXT:
                add("context", node.lineno, context_message(key.value))
        elif isinstance(node, ast.arg) and node.arg in REMOVED_CONTEXT:
            add("context", node.lineno, context_message(node.arg))
        elif isinstance(node, ast.Call):
            check_call(node, add)
        elif isinstance(node, ast.Dict):
            for key in node.keys:
                if isinstance(key, ast.Constant) and key.value == "sla":
                    add("removed_api", key.lineno, '"sla" was removed in Airflow 3 and silently does nothing')
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for deco in node.decorator_list:
                target = deco.func if isinstance(deco, ast.Call) else deco
                if name_of(target) in SESSION_NAMES:
                    add("metadata_db", deco.lineno, f"@{name_of(target)} gives tasks direct metadata DB access")
                if isinstance(deco, ast.Name) and deco.id == "dag":
                    add("catchup", deco.lineno, "bare @dag has no catchup= set: Airflow 3 defaults to False")
        elif isinstance(node, ast.ImportFrom):
            if (node.module or "").startswith("airflow.api.client"):
                add("metadata_db", node.lineno, "airflow.api.client reaches the metadata DB directly: use the REST API")
            if any(a.name == "Dataset" for a in node.names):
                add("dataset", node.lineno, "Dataset was renamed to Asset in Airflow 3 (airflow.sdk.Asset)")
        elif isinstance(node, ast.Import) and any(a.name.startswith("airflow.api.client") for a in node.names):
            add("metadata_db", node.lineno, "airflow.api.client reaches the metadata DB directly: use the REST API")
        if isinstance(node, (ast.Name, ast.Attribute)) and name_of(node) == "Dataset":
            add("dataset", node.lineno, "Dataset was renamed to Asset in Airflow 3 (airflow.sdk.Asset)")


def check_parse(path, add):
    try:
        try:
            from airflow.dag_processing.dagbag import DagBag
        except ImportError:
            from airflow.models.dagbag import DagBag
        kwargs = {}
        if "include_examples" in inspect.signature(DagBag.__init__).parameters:
            kwargs["include_examples"] = False
        bag = DagBag(path, **kwargs)
    except Exception as exc:  # noqa: BLE001 - any failure to load is a finding
        add("parse", 0, f"{type(exc).__name__}: {exc}")
        return
    for trace in bag.import_errors.values():
        lines = [ln.strip() for ln in str(trace).strip().splitlines() if ln.strip()]
        add("parse", 0, lines[-1] if lines else "import error")
    if not bag.dag_ids:
        add("parse", 0, "no DAG found in file")


def emit(path, version, findings):
    result = {"file": path, "airflow": version, "passed": not findings, "findings": findings}
    sys.stdout.write("@@RESULT@@" + json.dumps(result) + "\n")
    sys.stdout.flush()


def resolve_inside(argument, root):
    """The real path of `argument` when it lies inside `root`, else None."""
    base = os.path.realpath(root)
    resolved = os.path.realpath(os.path.join(base, argument))
    if resolved == base or not resolved.startswith(base + os.sep):
        return None
    return resolved


def main():
    argument = sys.argv[1]
    root = sys.argv[2] if len(sys.argv) > 2 else os.getcwd()
    path = resolve_inside(argument, root)
    if path is None:
        message = f"refusing to read {argument}: it is outside {os.path.realpath(root)}"
        sys.stderr.write(message + "\n")
        emit(argument, "unknown", [{"check": "checker", "line": 0, "message": message}])
        sys.exit(2)
    found = set()

    def add(check, line, message):
        found.add((line, check, message))

    try:
        import airflow

        version = airflow.__version__
    except Exception:  # noqa: BLE001
        version = "unknown"
    try:
        with open(path, encoding="utf-8") as handle:
            tree = ast.parse(handle.read(), filename=path)
        check_ast(tree, add)
    except SyntaxError as exc:
        add("parse", exc.lineno or 0, f"SyntaxError: {exc.msg}")
    except OSError as exc:
        add("parse", 0, f"cannot read file: {exc}")
    check_parse(path, add)
    findings = [{"check": c, "line": ln, "message": m} for ln, c, m in sorted(found)]
    emit(argument, version, findings)


if __name__ == "__main__":
    main()
