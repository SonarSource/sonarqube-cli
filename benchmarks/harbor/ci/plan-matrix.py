#!/usr/bin/env python3
from __future__ import annotations

import json
import os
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


def select_tasks(inputs: dict, comparison: bool) -> list[str]:
    available = sorted(path.name for path in TASKS_DIR.iterdir() if path.is_dir())
    if comparison:
        task = inputs["task"]
        if task == "All tasks":
            return available
        if task not in available:
            fail(f"Unknown Harbor task '{task}'")
        return [task]
    missing = [task for task in available if task_input(task) not in inputs]
    if missing:
        fail(f"No checkbox in the workflow for task(s): {', '.join(missing)}")
    tasks = [task for task in available if inputs[task_input(task)] is True]
    if not tasks:
        fail("Select at least one task")
    if inputs["reference"] is True and len(tasks) != len(available):
        fail("A reference run needs all the tasks: check them all or uncheck the reference box")
    return tasks


def ls_remote(patterns: list[str]) -> dict[str, str]:
    result = subprocess.run(["git", "ls-remote", AGENT_PLUGIN_REPO, *patterns], capture_output=True, text=True)
    if result.returncode != 0:
        fail(f"git ls-remote {AGENT_PLUGIN_REPO} failed: {result.stderr.strip()}")
    refs = {}
    for line in result.stdout.splitlines():
        sha, _, name = line.partition("\t")
        refs[name] = sha
    return refs


def plugin_variant(variant: str, ref: str) -> dict:
    ref = ref.strip()
    if not ref:
        fail(f"The plugin {variant} is empty")
    if variant == "baseline" and ref == "none":
        return {"plugin": variant, "plugin_ref": "", "plugin_commit": ""}
    branch_only = variant == "candidate" and ref != "release"
    if ref == "release":
        ref = os.environ["AGENT_PLUGIN_REF"]
    branch = f"refs/heads/{ref}"
    tag = f"refs/tags/{ref}"
    # An exact tag pattern excludes its peeled ref, so request the commit explicitly.
    names = [branch] if branch_only else [f"{tag}^{{}}", tag, branch]
    refs = ls_remote(names)
    for name in names:
        if name in refs:
            return {"plugin": variant, "plugin_ref": ref, "plugin_commit": refs[name]}
    ref_type = "branch" if branch_only else "branch or a tag"
    fail(f"'{ref}' is not a {ref_type} of {AGENT_PLUGIN_REPO}")


def select_plugins(inputs: dict, comparison: bool) -> list[dict]:
    if not comparison:
        return [{"plugin": "without", "plugin_ref": "", "plugin_commit": ""}]
    variants = [
        plugin_variant("baseline", inputs["baseline"]),
        plugin_variant("candidate", inputs["candidate"]),
    ]
    if variants[0]["plugin_commit"] == variants[1]["plugin_commit"]:
        fail(f"The base and the candidate are the same commit {variants[0]['plugin_commit']}: nothing to compare")
    return variants


def select_attempts(choice: str) -> list[int]:
    if not choice.isascii() or not choice.isdigit() or not MIN_ATTEMPTS <= int(choice) <= MAX_ATTEMPTS:
        fail(f"attempts must be a number from {MIN_ATTEMPTS} to {MAX_ATTEMPTS}, got '{choice}'")
    return list(range(1, int(choice) + 1))


def plan(inputs: dict, comparison: bool) -> list[dict]:
    tasks = select_tasks(inputs, comparison)
    attempts = select_attempts(inputs["attempts"])
    plugins = select_plugins(inputs, comparison)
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
    if not job["plugin_ref"]:
        return "No plugin"
    return f"`{job['plugin_ref']}` ({job['plugin_commit'][:7]})"


def summary(jobs: list[dict]) -> str:
    tasks = list(dict.fromkeys(job["task"] for job in jobs))
    agents = list(dict.fromkeys((job["agent"]["name"], job["agent"]["model"]) for job in jobs))
    attempts = max(job["attempt"] for job in jobs)
    plugins = {job["plugin"]: plugin_title(job) for job in jobs}
    variants = f" \u00d7 {plural(len(plugins), 'plugin variant')}" if len(plugins) > 1 else ""
    plugin_summary = "No plugin" if "without" in plugins else f"{plugins['baseline']} → {plugins['candidate']}"
    lines = [
        "## Harbor benchmark plan",
        "",
        f"{plural(len(jobs), 'job')} to run: {plural(len(tasks), 'task')} \u00d7 {plural(len(agents), 'agent')}{variants} \u00d7 {plural(attempts, 'attempt')}",
        "",
        f"SonarQube agent plugin: {plugin_summary}",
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
    comparison = os.environ.get("PLUGIN_COMPARISON") == "true"
    jobs = plan(json.loads(os.environ["INPUT_SELECTION"]), comparison)
    matrix = json.dumps({"include": jobs}, separators=(",", ":"))
    with Path(os.environ.get("GITHUB_OUTPUT", "/dev/stdout")).open("a", encoding="utf-8") as output:
        output.write(f"matrix={matrix}\n")
        if comparison:
            report = {
                "tasks": list(dict.fromkeys(job["task"] for job in jobs)),
                "attempts": max(job["attempt"] for job in jobs),
                "variants": {job["plugin"]: plugin_title(job) for job in jobs},
            }
            output.write(f"comparison={json.dumps(report, separators=(',', ':'))}\n")
    with Path(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/stderr")).open("a", encoding="utf-8") as output:
        output.write(summary(jobs))


if __name__ == "__main__":
    main()
