# Capybara

**An open-source, self-hosted AI agent platform for teams.** Run agents on your infrastructure
and talk to Claude Code or Codex on your computer from the same workspace. Connect internal
tools, share skills and decide which actions need approval.

[Quickstart](#quickstart) · [Deployment guide](docs/deploy/README.md) ·
[Official plugins](https://github.com/capybara-hq/plugins) ·
[Desktop and mobile](https://github.com/capybara-hq/clients) · [Website](https://www.capybarahq.com/)

![Capybara workspace showing Grant reviewing hotel claims and highlighting two exceptions](docs/images/workspace.png)

Two sub-agents check hotel rates and receipts. [View the agent map](docs/images/agent-map.png).

*Captured in the Capybara web app with sample claims and scripted model responses.*

## What you can do

- **Use local coding agents from your phone.** With the
  [local agents plugin](https://github.com/capybara-hq/plugins/tree/main/plugins/local-agents),
  start a Claude Code or Codex session from the web or mobile app. The CLI runs on your
  connected computer and sends permission requests back to you.
- **Give agents the tools your team uses.** Bring your own models and connect internal APIs via
  [MCP or OpenAPI](docs/guide/tools-and-connectors.md). Run tasks in Docker or E2B sandboxes,
  or connect a personal device with [`capybara-device`](docs/guide/sandbox.md).
- **Turn a workflow into a shared skill.** Ask an agent to check travel expenses against your
  policy. Once the process works, submit the [skill](docs/guide/skills.md) for review so
  teammates can use it with their own agents.
- **Coordinate and review work.** Delegate parts of a task to sub-agents. Set approval policies,
  inspect audit records and [replay runs](docs/guide/evals.md) to compare model behavior.
- **Run it on your infrastructure.** Self-host for one company or operate a deployment serving
  multiple organizations. The API, worker and gateway roles can scale independently across
  replicas. Use local models and dependencies for an offline deployment.

Forward-deployed engineering (FDE) teams can connect a customer's systems, pilot a real workflow
with the people who own it, then package reusable connectors, skills and agent templates for the
next rollout. Models, chat channels, connectors, execution environments and storage are supplied
through plugins.

## Quickstart

Run a complete deployment on one machine with Docker Compose: PostgreSQL, Valkey, S3 storage, the
kernel, the web app and conversation sandbox support. You need Docker with Compose v2.23 or
newer, git and openssl. The sandbox proxy uses the host Docker socket. The first sandbox use pulls
`ghcr.io/capybara-hq/capybara-sandbox`. See [Conversation sandboxes](docs/deploy/README.md#conversation-sandboxes)
for the configuration and how to turn it off.

```bash
git clone https://github.com/capybara-hq/core.git
cd core
```

Choose a published tag from [Releases](https://github.com/capybara-hq/core/releases). Release
candidates are available for evaluation. Replace `<release-tag>` with the tag you chose.

```bash
git checkout '<release-tag>'
cd docker
{
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_DB_OWNER_PASSWORD=$(openssl rand -hex 24)"         # the database logins
  echo "CAPYBARA_DB_RUNTIME_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_DB_PROVISIONER_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_MASTER_KEY=$(openssl rand -base64 32)"   # encrypts stored secrets: back it up
  echo "CAPYBARA_S3_ACCESS_KEY=$(openssl rand -hex 24)"
  echo "CAPYBARA_S3_SECRET_KEY=$(openssl rand -hex 24)"
  echo "CAPYBARA_SETUP_TOKEN=$(openssl rand -hex 16)"     # the setup page asks for it
  echo "CAPYBARA_DEPLOYMENT_ID=$(openssl rand -hex 16 | sed -E 's/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/\1-\2-4\3-a\4-\5/')"   # a UUID
  echo "CAPYBARA_DEVICE_ENGINE_CALLER_SECRET=$(openssl rand -base64 32)"   # kernel to device-engine-guard
  echo "CAPYBARA_DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || stat -L -f %g /var/run/docker.sock)"
} > .env
mkdir -p secrets   # the guard's copy of the caller secret: a file only uid 10003 reads
grep '^CAPYBARA_DEVICE_ENGINE_CALLER_SECRET=' .env | cut -d= -f2- | tr -d '\n' \
  > secrets/device_engine_caller_secret
sudo chown 10003:10003 secrets/device_engine_caller_secret
sudo chmod 0400 secrets/device_engine_caller_secret
docker compose up -d
docker compose ps -a     # db-roles, createbuckets and init exit 0; the other services stay running
```

1. Open <http://localhost:3000> (use `localhost`: over plain http on another host name, browsers
   drop the session cookie). The setup page creates the super admin and the first organization;
   enter the setup token from `.env` (`grep CAPYBARA_SETUP_TOKEN .env`).
2. Install `model-fake`, a scripted model that needs no API key: Admin → Extensions → Install
   extension, enter `@capybara-hq/plugin-model-fake`, review the permissions, approve and enable. Or
   from the shell:

   ```bash
   docker compose exec api node /app/bin/capybara.mjs extensions install npm:@capybara-hq/plugin-model-fake --yes
   docker compose exec api node /app/bin/capybara.mjs extensions approve model-fake --yes
   docker compose exec api node /app/bin/capybara.mjs extensions enable model-fake
   ```

3. As an organization admin, open **Plugins** and switch on **device-docker**. The plugin is
   preinstalled and configured for the deployment, and starts off in every organization.
4. Create an agent with the model `model-fake/fake-1` and send `echo:hello`.

For a real model, configure `openai-compatible`, `anthropic` / `openai` / `deepseek` / `bailian`
(Alibaba Cloud Model Studio) or `ark` (Volcengine Ark) under Admin → Extensions (all preinstalled,
off in each organization until an org admin switches them on in Plugins; an organization follows the
platform's config and may save its own copy of the fields the plugin lets it override); see
[Models](docs/guide/models.md). The official plugins live in
[capybara-hq/plugins](https://github.com/capybara-hq/plugins). `.env.example` lists the optional
settings (image version, port, public URL).

## Documentation

| Guide | What it covers |
|---|---|
| [User guide](docs/guide/README.md) | Agents, models, connectors, Slack and Lark, sandboxes, skills and evals |
| [Deployment](docs/deploy/README.md) | HTTPS and the public URL, roles and scaling, IM webhooks, Kubernetes; [upgrades](docs/deploy/upgrade.md) |
| [Configuration](docs/config.md) | Every config key and its environment variable |
| [Development](docs/development.md) | Running from source, the dev kernel and web app, checks |
| [Writing plugins](https://github.com/capybara-hq/plugins) | The plugin SDK, author guides and reference plugins |
| [Contributing](CONTRIBUTING.md) | Issues, pull requests and review; [AGENTS.md](AGENTS.md) is the guide for coding agents |

Capybara is on 0.x: the plugin SDK and the HTTP API may change between minor versions, and the
release notes describe each breaking change.

## License

[Apache-2.0](LICENSE)
