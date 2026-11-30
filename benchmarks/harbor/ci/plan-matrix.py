#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

TASKS_DIR = Path(__file__).resolve().parents[1] / "tasks"
MIN_ATTEMPTS = 5
MAX_ATTEMPTS = 10
MAX_JOBS = 256

AGENT = {"name": "claude-code", "provider": "anthropic", "model": "claude-sonnet-5-5"}


def fail(message: str) -> None:
    print(f"::error::{message}", file=sys.stderr)
    sys.exit(1)


def task_input(task: str) -> str:
    return "task_" + task.replace("--", "_").replace("-", "_")


def select_tasks(inputs: dict) -> list[str]:
    available = sorted(path.name for path in TASKS_DIR.iterdir() if path.is_dir())
    missing = [task for task in available if task_input(task) not in inputs]
    if missing:
        fail(f"No checkbox in the workflow for task(s): {', '.join(missing)}")
    tasks = [task for task in available if inputs[task_input(task)] is True]
    if not tasks:
        fail("Select at least one task")
    if inputs["reference"] is True and len(tasks) != len(available):
        fail("A reference run needs all the tasks: check them all or uncheck the reference box")
    return tasks


PLUGIN_CHOICES = {"without": ["without"], "with": ["with"], "with and without": ["without", "with"]}


def select_plugin(inputs: dict) -> list[str]:
    choice = inputs.get("agent_plugin", "without")
    if choice not in PLUGIN_CHOICES:
        fail(f"Unknown agent_plugin '{choice}', expected one of: {', '.join(PLUGIN_CHOICES)}")
    if inputs["reference"] is True and choice != "without":
        fail("A reference run compares releases without the agent plugin: set agent_plugin to without or uncheck the reference box")
    return PLUGIN_CHOICES[choice]


def select_attempts(choice: str) -> list[int]:
    if not choice.isdigit() or not MIN_ATTEMPTS <= int(choice) <= MAX_ATTEMPTS:
        fail(f"attempts must be a number from {MIN_ATTEMPTS} to {MAX_ATTEMPTS}, got '{choice}'")
    return list(range(1, int(choice) + 1))


def plan(inputs: dict) -> list[dict]:
    tasks = select_tasks(inputs)
    plugins = select_plugin(inputs)
    attempts = select_attempts(inputs["attempts"])
    jobs = [
        {"os": "linux", "task": task, "agent": AGENT, "plugin": plugin, "attempt": attempt}
        for task in tasks
        for plugin in plugins
        for attempt in attempts
    ]
    if len(jobs) > MAX_JOBS:
        fail(f"{len(jobs)} jobs exceed the GitHub matrix limit of {MAX_JOBS}")
    return jobs


AGENT_TITLES = {"claude-code": "Claude Code", "codex": "Codex"}
INDENT = "&emsp;&emsp;"


def plural(count: int, word: str) -> str:
    return f"{count} {word}{'' if count == 1 else 's'}"


def hard_breaks(lines: list[str]) -> list[str]:
    return [f"{line}  " for line in lines[:-1]] + lines[-1:]


def summary(jobs: list[dict]) -> str:
    tasks = list(dict.fromkeys(job["task"] for job in jobs))
    agents = list(dict.fromkeys((job["agent"]["name"], job["agent"]["model"]) for job in jobs))
    attempts = max(job["attempt"] for job in jobs)
    plugins = list(dict.fromkeys(job["plugin"] for job in jobs))
    variants = f" \u00d7 {plural(len(plugins), 'plugin variant')}" if len(plugins) > 1 else ""
    lines = [
        "## Harbor benchmark plan",
        "",
        f"{plural(len(jobs), 'job')} to run: {plural(len(tasks), 'task')} \u00d7 {plural(len(agents), 'agent')}{variants} \u00d7 {plural(attempts, 'attempt')}",
        "",
        f"SonarQube agent plugin: {' and '.join(plugins)}",
        "",
        "#### Agents",
        "",
        *hard_breaks([f"{INDENT}{AGENT_TITLES.get(name, name)} ({model})" for name, model in agents]),
        "",
        "#### Tasks",
        "",
        *hard_breaks([f"{INDENT}`{task}`" for task in tasks]),
    ]
    return "\n".join(lines) + "\n"


def main() -> None:
    jobs = plan(json.loads(os.environ["INPUT_SELECTION"]))
    matrix = json.dumps({"include": jobs}, separators=(",", ":"))
    with Path(os.environ.get("GITHUB_OUTPUT", "/dev/stdout")).open("a", encoding="utf-8") as output:
        output.write(f"matrix={matrix}\n")
    with Path(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/stderr")).open("a", encoding="utf-8") as output:
        output.write(summary(jobs))


if __name__ == "__main__":
    main()
