#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

TASKS_DIR = Path(__file__).resolve().parents[1] / "tasks"
AGENT_PLUGIN_REPO = "https://github.com/SonarSource/sonarqube-agent-plugins.git"
MIN_ATTEMPTS = 5
MAX_ATTEMPTS = 20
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


PLUGIN_CHOICES = ("without", "with", "compare")
PULL_REQUEST = re.compile(r"(?:#|pull/|refs/pull/|https://github\.com/SonarSource/sonarqube-agent-plugins/pull/)(\d+)(?:/.*)?")
COMMIT = re.compile(r"[0-9a-f]{40}")


def ls_remote(patterns: list[str]) -> dict[str, str]:
    result = subprocess.run(["git", "ls-remote", AGENT_PLUGIN_REPO, *patterns], capture_output=True, text=True)
    if result.returncode != 0:
        fail(f"git ls-remote {AGENT_PLUGIN_REPO} failed: {result.stderr.strip()}")
    refs = {}
    for line in result.stdout.splitlines():
        sha, _, name = line.partition("\t")
        refs[name] = sha
    return refs


def resolve_plugin_ref(ref: str) -> tuple[str, str]:
    """Returns the label of a ref of the agent plugin repository and the commit it points to."""
    ref = ref.strip()
    if not ref:
        fail("An agent plugin ref is empty")
    if COMMIT.fullmatch(ref):
        return ref[:7], ref
    pull = PULL_REQUEST.fullmatch(ref)
    if pull:
        name = f"refs/pull/{pull.group(1)}/head"
        sha = ls_remote([name]).get(name)
        if not sha:
            fail(f"No pull request #{pull.group(1)} in {AGENT_PLUGIN_REPO}")
        return f"pull/{pull.group(1)}", sha
    refs = ls_remote([f"refs/tags/{ref}", f"refs/heads/{ref}"])
    # An annotated tag lists its own object and, with ^{}, the commit it points to.
    for name in (f"refs/tags/{ref}^{{}}", f"refs/tags/{ref}", f"refs/heads/{ref}"):
        if name in refs:
            return ref, refs[name]
    fail(f"'{ref}' is not a branch, a tag, a pull request (#123 or pull/123) or a full commit of {AGENT_PLUGIN_REPO}")


def plugin_variant(variant: str, ref: str) -> dict:
    label, commit = resolve_plugin_ref(ref)
    return {"plugin": variant, "plugin_ref": label, "plugin_commit": commit}


def select_plugin(inputs: dict) -> list[dict]:
    choice = inputs.get("agent_plugin", "without")
    if choice not in PLUGIN_CHOICES:
        fail(f"Unknown agent_plugin '{choice}', expected one of: {', '.join(PLUGIN_CHOICES)}")
    if inputs["reference"] is True and choice != "without":
        fail("A reference run compares releases without the agent plugin: set agent_plugin to without or uncheck the reference box")
    if choice == "without":
        return [{"plugin": "without", "plugin_ref": "", "plugin_commit": ""}]
    if choice == "with":
        return [plugin_variant("with", os.environ.get("AGENT_PLUGIN_REF", ""))]
    candidate = (inputs.get("agent_plugin_candidate_ref") or "").strip()
    if not candidate:
        fail("agent_plugin compare needs agent_plugin_candidate_ref: a pull request (#123 or pull/123), a branch, a tag or a commit")
    variants = [
        plugin_variant("base", inputs.get("agent_plugin_base_ref") or "master"),
        plugin_variant("candidate", candidate),
    ]
    if variants[0]["plugin_commit"] == variants[1]["plugin_commit"]:
        fail(f"The base and the candidate are the same commit {variants[0]['plugin_commit']}: nothing to compare")
    return variants


def select_attempts(choice: str) -> list[int]:
    if not choice.isascii() or not choice.isdigit() or not MIN_ATTEMPTS <= int(choice) <= MAX_ATTEMPTS:
        fail(f"attempts must be a number from {MIN_ATTEMPTS} to {MAX_ATTEMPTS}, got '{choice}'")
    return list(range(1, int(choice) + 1))


def plan(inputs: dict) -> list[dict]:
    tasks = select_tasks(inputs)
    plugins = select_plugin(inputs)
    attempts = select_attempts(inputs["attempts"])
    jobs = [
        {"os": "linux", "task": task, "agent": AGENT, **plugin, "attempt": attempt}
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


def plugin_title(job: dict) -> str:
    if job["plugin"] == "without":
        return "without"
    return f"{job['plugin']} `{job['plugin_ref']}` ({job['plugin_commit'][:7]})"


def summary(jobs: list[dict]) -> str:
    tasks = list(dict.fromkeys(job["task"] for job in jobs))
    agents = list(dict.fromkeys((job["agent"]["name"], job["agent"]["model"]) for job in jobs))
    attempts = max(job["attempt"] for job in jobs)
    plugins = list(dict.fromkeys(plugin_title(job) for job in jobs))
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
