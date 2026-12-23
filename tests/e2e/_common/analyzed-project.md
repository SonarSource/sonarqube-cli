# EU staging fixture

Keep [the analyzed project](https://sc-staging.io/dashboard?id=techsq-cli-e2e-tests_analyzed)
in place for issue listing and quality gate checks. Never pass its key to
`deleteProject`. Run these steps only to restore the baseline.

1. In EU staging, create a private manual project in `techsq-cli-e2e-tests`
   with key `techsq-cli-e2e-tests_analyzed` if missing. Keep the default branch.
2. In an empty directory, save the following as `src/sample.py` with the blank
   lines shown. The tests check locations.

```python
def calculate_total(price):
    unused_discount = 10
    return price + 5
    print("unreachable")


def compare_values(left, right):
    if left == right:
        return left
    else:
        return left
```

3. With SonarScanner CLI installed and `SONARQUBE_CLI_E2E_TOKEN` set (see
   tests/AGENTS.md), run this command from the directory containing src.
   Wait for processing to finish on the dashboard, then repeat the command.
   The first scan establishes the baseline and can leave the gate uncomputed.

```sh
SONAR_TOKEN="${SONARQUBE_CLI_E2E_TOKEN:?}" sonar-scanner \
  -Dsonar.host.url=https://sc-staging.io \
  -Dsonar.organization=techsq-cli-e2e-tests \
  -Dsonar.projectKey=techsq-cli-e2e-tests_analyzed \
  -Dsonar.sources=src -Dsonar.python.version=3.11 \
  -Dsonar.scm.disabled=true -Dsonar.branch.autoconfig.disabled=true
```

4. Verify the gate is OK and the three open Python issues are S1763 on line 4,
   S3516 on line 7 (the only BLOCKER), and S3923 on line 8. Check for quality
   profile or gate changes if the results differ.

5. In the project's Issues view, accept **python:S3923** on line 8. Leave
   S1763 and S3516 open. The default CLI listing should show those two issues,
   while `--statuses ACCEPTED` should return only S3923.
