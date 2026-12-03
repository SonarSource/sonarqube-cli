FROM ubuntu:26.04

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
    && apt-get install -y curl ca-certificates jq git \
    && rm -rf /var/lib/apt/lists/*

RUN version=$(curl -fsSL https://binaries.sonarsource.com/Distribution/sonarqube-cli/stable.version) \
    && case "$(uname -m)" in aarch64|arm64) platform=linux-arm64 ;; *) platform=linux-x86-64 ;; esac \
    && mkdir -p /root/.local/share/sonarqube-cli/bin \
    && curl -fsSL -o /root/.local/share/sonarqube-cli/bin/sonar \
       "https://binaries.sonarsource.com/Distribution/sonarqube-cli/${version}/linux/sonarqube-cli-${version}-${platform}.bin" \
    && chmod +x /root/.local/share/sonarqube-cli/bin/sonar \
    && echo "${version}" > /etc/sonar-cli-version

COPY sonar-wrapper.sh /usr/local/bin/sonar
RUN chmod +x /usr/local/bin/sonar && mkdir -p /logs

ARG CLAUDE_CODE_VERSION=2.1.311
RUN curl -fsSL https://downloads.claude.ai/claude-code-releases/bootstrap.sh | bash -s -- "${CLAUDE_CODE_VERSION}"

ENV PATH="/usr/local/bin:/root/.local/bin:/root/.local/share/sonarqube-cli/bin:${PATH}"

WORKDIR /app
RUN git init -q -b main \
    && git remote add origin https://github.com/SonarQubeIDE-IT-Tests/harbor-existing-project.git \
    && printf '# harbor-existing-project\n\nBilling helpers.\n' > README.md \
    && printf '[project]\nname = "harbor-existing-project"\nversion = "0.1.0"\n' > pyproject.toml \
    && printf 'def add(a, b):\n    return a + b\n' > main.py \
    && git add -A \
    && git -c user.name=Harbor -c user.email=harbor@localhost commit -q -m "Initial commit"
