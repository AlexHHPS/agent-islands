# agent-islands-factory (Hermes plugin)

Lets Hermes create and follow Agent Islands factory jobs:

- **Tools for the model** (toolset `agent_islands_factory`): `project_list`, `job_create` (`project_id`,
  `title`, `prompt`, `implementer` = `claude-code` | `codex` | `pi`, default `claude-code`), `job_get`,
  `job_cancel`, `artifact_list`.
- **Deterministic commands** (no model): `/jobs`, `/cancel <JOB>`, `/artifacts <JOB>` on every surface, and
  `/status <JOB>` on Telegram. Replies hold state, job id, harness and artifact counts only.
- **Notifications**: factory notifications are sent to the Telegram chat the job came from, or to the
  Telegram home channel, through the Telegram adapter's own `send`; each one is acked after it is sent and
  never sent twice.

It talks only to the local factory (`http://127.0.0.1:8787`, or `AI_FACTORY_URL` on a loopback host) with
the token read from `~/Library/Application Support/Agent Islands/factory/token` (or `AI_FACTORY_TOKEN_FILE`)
on every request. The token is sent as a header only and never appears in tool results, replies or logs.
The plugin uses the Python standard library only and runs no shell.

## Identity

The principal comes from the platform's sender id, never from message text:

- A tool call is `owner` only when its turn bound a local client session: the CLI (including
  `hermes chat -q`), the TUI or the Desktop.
- A Telegram sender must be listed in `TELEGRAM_ALLOWED_USERS` (a `*` wildcard does not count) **and**
  linked in the plugin settings as `telegram:<numeric user id>: <principal>`.
- Anyone else, other platforms, cron runs, delegated subagents and calls with no bound session are refused
  before any request reaches the factory.

The idempotency key of a job is `<channel>:<source_message_id>`: `telegram:<chat id>:<message id>` on Telegram
(message ids are unique per chat only); on the local CLI, which has no message id, `local:<session id>-<request digest>`.

## Why `/status` is Telegram-only

Hermes has a built-in `/status` and `ctx.register_command` rejects names that collide with built-ins
(`hermes_cli/plugins_context.py`, `register_command`). The plugin therefore answers `/status JOB-<n>` with a
scoped Telegram handler (`ctx.register_platform_handler("telegram", ...)`), which python-telegram-bot
dispatches before the core handlers. A bare `/status` still reaches Hermes. On the CLI use `job_get`
through the model or `/artifacts`.

## Install (lead)

Requirements: Hermes 1.0 or later (verified on 1.0.3) with `plugins.isolation` left at its default
`in_process`: the Telegram handler needs the live adapter, which `host` isolation does not hand out.

1. Back up the config:

   ```sh
   cp ~/.hermes/config.yaml ~/Brein/projects/gotchi/docs/goals/artifacts/feature-add-hermes-factory/backup/config.yaml
   ```

2. Copy the plugin without its tests:

   ```sh
   mkdir -p ~/.hermes/plugins/agent-islands-factory
   rsync -a --delete --exclude tests --exclude pytest.ini --exclude __pycache__ \
     factory/hermes-plugin/ ~/.hermes/plugins/agent-islands-factory/
   ```

3. Add only the plugin's entry to `~/.hermes/config.yaml`: append `agent-islands-factory` to the existing
   `plugins.enabled` list and add its settings under `plugins.entries` (replace the id with the owner's
   numeric Telegram user id, which must also be in `TELEGRAM_ALLOWED_USERS`):

   ```yaml
   plugins:
     enabled:
       - agent-islands-factory   # next to the plugins already listed
     entries:
       agent-islands-factory:
         settings:
           identity_links:
             "telegram:<OWNER_TELEGRAM_ID>": owner
   ```

   Notifications for jobs created outside Telegram go to the Telegram home channel
   (`TELEGRAM_HOME_CHANNEL` or `/sethome`), so it must be set.

4. Restart the gateway so it loads the plugin and re-wires the Telegram adapter:

   ```sh
   launchctl kickstart -k gui/$(id -u)/ai.hermes.gateway
   ```

5. Verify:
   - `hermes plugins list` shows `agent-islands-factory` enabled with no error, and
     `hermes plugins validate ~/.hermes/plugins/agent-islands-factory` ends with `Validation passed.`
   - The gateway log has `Wired native handlers from plugin 'agent-islands-factory'` for Telegram.
   - `/jobs` in Telegram answers from the factory; `hermes chat -q "list the factory projects"` calls
     `project_list`.

Rollback: restore the backed-up `config.yaml`, remove `~/.hermes/plugins/agent-islands-factory` and restart
the gateway.

## Tests

```sh
cd factory/hermes-plugin
python3 -m pytest --basetemp=/tmp/p3-bt -o tmp_path_retention_policy=failed
```

With system Python the suite uses fakes of the Hermes session readers, the plugin context and
python-telegram-bot, plus a fake factory HTTP server. `tests/test_hermes_discovery.py` additionally loads the
plugin through Hermes' real discovery in a temporary `HERMES_HOME`; it needs Hermes importable, e.g.
`PYTHONPATH=~/.hermes/hermes-agent ~/.hermes/hermes-agent/venv/bin/python -m pytest ...`, and is skipped
otherwise.
