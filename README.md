# Capybara

**The open-source enterprise AI agent platform your teams build together.** Employees create
agents with company models and tools, share what works as skills and templates, and use it in the
web app, Slack or Lark. Administrators decide what gets installed and who can act, with approvals
for sensitive actions and records for audit.

[Website](https://capybarahq.com) · [Quickstart](#quickstart) ·
[Deployment guide](docs/deploy/README.md) · [Plugins](https://github.com/capybara-hq/plugins)

## What it does

- **Build and reuse.** Create agents with their own instructions, models, tools and skills. Share
  agents and skills within the organization, or use templates to give another team a starting point.
- **Connect the systems you already use.** Bring your own models, connect internal APIs through
  MCP or OpenAPI, and use shared or per-person credentials. Run work on Docker or E2B sandboxes,
  or connect an employee's machine with `capybara-device`.
- **Govern and audit.** Review extension permissions, set tool approval policies and inspect audit
  records. Use conversation event logs to see what the model saw, then replay and evaluate runs.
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
} > .env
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
