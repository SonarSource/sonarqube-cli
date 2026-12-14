#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

REQUEST_TIMEOUT_SECONDS = 30
MAX_ATTEMPTS = 3
FIRST_RETRY_PAUSE_SECONDS = 2
FIRST_SERVER_ERROR_STATUS = 500
NOT_FOUND_STATUS = 404
MAX_ERROR_MESSAGE_LENGTH = 200
TOKEN_LIFETIME = timedelta(minutes=30)
BROWSE_ROLE = "user"
EXPIRY_FORMAT = "%Y-%m-%dT%H:%M:%SZ"


def require_environment(*names: str) -> dict[str, str]:
    missing = [name for name in names if not os.environ.get(name)]
    if missing:
        sys.exit(f"sonar-run-token: {', '.join(missing)} must be set")
    return {name: os.environ[name] for name in names}


def api_error_message(error: urllib.error.HTTPError) -> str:
    try:
        return str(json.loads(error.read())["message"])[:MAX_ERROR_MESSAGE_LENGTH]
    except (OSError, ValueError, KeyError, TypeError):
        return "no message"


def call(method: str, api_url: str, admin_token: str, path: str, payload: dict | None = None) -> dict | list:
    request = urllib.request.Request(
        f"{api_url}/{path}",
        data=json.dumps(payload).encode() if payload is not None else None,
        method=method,
        headers={"Authorization": f"Bearer {admin_token}", "Content-Type": "application/json"},
    )
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
                body = response.read()
            break
        except urllib.error.HTTPError as error:
            if method == "DELETE" and attempt > 1 and error.code == NOT_FOUND_STATUS:
                return {}
            failure = f"failed with HTTP {error.code}: {api_error_message(error)}"
            retryable = error.code >= FIRST_SERVER_ERROR_STATUS
        except OSError as error:
            failure = f"failed: {type(error).__name__}"
            retryable = True
        message = f"sonar-run-token: {method} {path.split('?')[0]} {failure}"
        if not retryable or attempt == MAX_ATTEMPTS:
            sys.exit(message)
        print(f"{message}, attempt {attempt} of {MAX_ATTEMPTS}, retrying", file=sys.stderr)
        time.sleep(FIRST_RETRY_PAUSE_SECONDS * 2 ** (attempt - 1))
    try:
        return json.loads(body) if body else {}
    except ValueError:
        sys.exit(f"sonar-run-token: {method} {path.split('?')[0]} returned a body that is not JSON")


def find_identifiers(api_url: str, admin_token: str, organization_key: str, project_keys: list[str]) -> tuple[str, list[str]]:
    organizations = call(
        "GET",
        api_url,
        admin_token,
        "organizations/organizations?"
        + urllib.parse.urlencode({"organizationKey": organization_key, "excludeEligibility": "true"}),
    )
    if not organizations:
        sys.exit(f"sonar-run-token: organization {organization_key} not found")
    organization_id = organizations[0]["uuidV4"]
    project_ids = []
    for project_key in project_keys:
        projects = call(
            "GET",
            api_url,
            admin_token,
            "projects/projects?" + urllib.parse.urlencode({"keys": project_key, "organizationIds": organization_id}),
        )["projects"]
        if not projects:
            sys.exit(f"sonar-run-token: project {project_key} not found")
        project_ids.append(projects[0]["id"])
    return organization_id, project_ids


def delete_token(api_url: str, admin_token: str, token_id: str) -> None:
    call("DELETE", api_url, admin_token, f"authentication/token-definitions/{urllib.parse.quote(token_id, safe='')}")


def create_token(name: str) -> dict[str, str]:
    environment = require_environment("HB_SONAR_API_URL", "HB_SONAR_ADMIN_TOKEN", "HB_SONAR_ORG", "HB_SONAR_PROJECT")
    api_url = environment["HB_SONAR_API_URL"]
    admin_token = environment["HB_SONAR_ADMIN_TOKEN"]
    project_keys = [key.strip() for key in environment["HB_SONAR_PROJECT"].split(",") if key.strip()]
    if not project_keys:
        sys.exit("sonar-run-token: HB_SONAR_PROJECT contains no project key")
    organization_id, project_ids = find_identifiers(api_url, admin_token, environment["HB_SONAR_ORG"], project_keys)
    created = call(
        "POST",
        api_url,
        admin_token,
        "authentication/token-definitions",
        {
            "name": name,
            "organizationId": organization_id,
            "expiresAt": (datetime.now(timezone.utc) + TOKEN_LIFETIME).strftime(EXPIRY_FORMAT),
            "roleAssignments": [{"resourceType": "project", "roles": [BROWSE_ROLE]}],
            "autoGrantProjectPermissions": False,
        },
    )
    try:
        for project_id in project_ids:
            call(
                "POST",
                api_url,
                admin_token,
                "authentication/token-resource-links",
                {"organizationTokenId": created["id"], "resourceType": "project", "resourceId": project_id},
            )
        return {"id": created["id"], "token": created["token"]}
    except (Exception, SystemExit) as error:
        try:
            delete_token(api_url, admin_token, created["id"])
        except SystemExit as cleanup_error:
            sys.exit(f"{error}; the token {created['id']} could not be deleted either: {cleanup_error}")
        raise


def parse_arguments(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("create").add_argument("--name", required=True)
    commands.add_parser("delete").add_argument("--id", required=True)
    return parser.parse_args(argv)


def main(argv: list[str]) -> None:
    arguments = parse_arguments(argv)
    if arguments.action == "create":
        print(json.dumps(create_token(arguments.name)))
    else:
        environment = require_environment("HB_SONAR_API_URL", "HB_SONAR_ADMIN_TOKEN")
        delete_token(environment["HB_SONAR_API_URL"], environment["HB_SONAR_ADMIN_TOKEN"], arguments.id)


if __name__ == "__main__":
    main(sys.argv[1:])
