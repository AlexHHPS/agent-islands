# agent-islands-factory (Hermes plugin)

Lets Hermes create and follow Agent Islands factory jobs:

- **Tools for the model** (toolset `agent_islands_factory`): `project_list`, `job_create` (`project_id`,
  `title`, `prompt`, `implementer` = `claude-code` | `codex` | `pi` | `vibe` | `hermes`, default `claude-code`, optional
  `profile` = the Agent Islands profile (account) that runs the job, e.g. `claude-work`), `job_get`,
  `job_cancel`, `artifact_list`. `project_list` shows each project's default `profile` and the `profiles`
  Agent Islands reports for its harnesses. `job_list` shows the 20 most recent jobs, newest first, with their
  state, whether they changed anything and the owner's review. `job_report` returns a job with its `summary`
  (the agent's closing reply) and its `report` (`report/REPORT.md`), each up to 6000 characters and empty when
  the job left none. `capacity` says what can run now: available harnesses, usage left and active and queued
  jobs. `job_create` also takes `continues` = the id of an earlier job of the same project that is ready for
  review: the new job starts from that job's result. A job may only check, validate or answer a question; jobs
  take long, so the model is told to return the id and read the job later instead of waiting.
  `feedback_start` (`project_id`, `platform` = `web` | `ios` | `android`, `url` for web, optional `device`,
  `app`, `mode` = `rounds` | `live`, and `implementer` and `profile` for who makes the changes) asks Agent Islands to open a feedback session on the owner's Mac, where the owner marks pieces of the
  screen and writes what to change; it returns a session id at once. `feedback_status` says whether that
  session is still open, was closed, or was sent, and then names the job that acts on the notes.
- **Deterministic commands** (no model): `/jobs`, `/cancel <JOB>`, `/artifacts <JOB>` on every surface, and
  `/status <JOB>` on Telegram. Replies hold state, job id, harness and artifact counts only.
- **Notifications**: factory notifications are sent to the Telegram chat the job came from, or to the
  Telegram home channel, through the Telegram adapter's own `send`; each one is acked after it is sent and
  never sent twice.

It talks only to the local factory (`http://127.0.0.1:8787`, or `AI_FACTORY_URL` on a loopback host) with
the token read from `~/Library/Application Support/Agent Islands/factory/token` (or `AI_FACTORY_TOKEN_FILE`)
on every request. The token is sent as a header only and never appears in tool results, replies or logs.
The plugin uses the Python standard library only and runs no shell.

## Profiles

A job runs under one Agent Islands profile, so under that profile's account and configuration. The factory
sends `execution.profile` in the job body when the tool call names one; otherwise the project's default
applies, and with no default the harness runs as it does without profiles. In the factory's `projects.json`
a project may set `"implementer": "codex"` (the harness of a job that names none; Claude Code otherwise), `"profile": "claude-work"` (its default) and `"profiles": ["claude-work", "claude-personal"]`
(the only ones it accepts; without the list, any profile the app reports for the harness). The factory refuses
a job whose profile the project does not accept, or that Agent Islands does not report as enabled for the
job's harness. A project default that belongs to another harness does not apply: such a job runs under that
harness's entry in `"harnessProfiles": {"codex": "codex-personal"}` if the project has one, and otherwise
without a profile unless it names its own. `pi`, `vibe` and `hermes` have no profiles: naming one for them is refused.

## The `hermes` implementer

A job on `hermes` runs in the same Hermes that hosts this plugin, where a local session is the owner. Agent
Islands keeps such a job away from the factory in two ways, both checked by its tests:

- The session is started with `-t file` (plus `terminal` only when the project allows a bare `Bash`), and Hermes
  freezes those toolsets for the session's lifetime. The `agent_islands_factory` toolset, messaging, cron,
  delegation and MCP servers are never among them, and `tool_search` reaches only the session's own toolsets.
- Hermes runs a prompt that starts with `/` as a gateway command, without the model and whatever the
  toolsets, so `/cancel JOB-1` or `/accept R-1` sent as a job prompt would act for the owner. Agent Islands puts
  a fixed first line before every prompt it sends, so no job prompt is ever a command.

A project that allows a bare `Bash` gives the job a shell, as it does on every other harness; a shell can
run any program the owner can, `hermes` included. Keep `Bash` scoped (for example `Bash(node --test*)`, which
gives `hermes`, `vibe` and `pi` no shell at all) unless the project is trusted with one.

## Identity

The principal comes from the platform's sender id, never from message text:

- A tool call is `owner` only when its turn bound a local client session: the CLI (including
  `hermes chat -q`), the TUI or the Desktop.
- A messaging sender must be listed in its platform's `<PLATFORM>_ALLOWED_USERS` (a `*` wildcard does not
  count) **and** linked in the plugin settings as `<platform>:<sender id>: <principal>`. Tools for the model
  stay limited to Telegram, A2A and local sessions; the commands work on any linked platform.
- Another agent that delegates to this one over the gateway's A2A platform is a principal under the same rule:
  the peer's name must be in `A2A_TRUSTED_PEERS` (a `*` wildcard does not count) **and** linked as
  `"a2a:<peer>": "<principal>"`, for example `"a2a:planner": owner`. The principal must be one the factory
  knows: `owner`, or a name listed under `principals` in its `projects.json`. A peer's job has the channel
  `a2a`; its notifications go to the Telegram home channel.
- Anyone else, other platforms, cron runs, delegated subagents and calls with no bound session are refused
  before any request reaches the factory.

The idempotency key of a job is `<channel>:<source_message_id>`: `telegram:<chat id>:<message id>` on Telegram
(message ids are unique per chat only) and `a2a:<context id>:<message id>` for an A2A peer; on the local CLI, which has no message id, `local:<session id>-<request digest>`.

## Why `/status` is Telegram-only

Hermes has a built-in `/status` and `ctx.register_command` rejects names that collide with built-ins
(`hermes_cli/plugins_context.py`, `register_command`). The plugin therefore answers `/status JOB-<n>` with a
scoped Telegram handler (`ctx.register_platform_handler("telegram", ...)`), which python-telegram-bot
dispatches before the core handlers. A bare `/status` still reaches Hermes. On the CLI use `job_get`
through the model or `/artifacts`.

## External entry (other assistants)

A cloud assistant never gets the factory token. It talks to a small listener the plugin opens on
`127.0.0.1:8788`, which is the only thing a tunnel should publish:

| Operation | Call |
|---|---|
| Create a request | `POST /v1/requests` with `request_id`, `project_id`, `instruction`, optional `acceptance` (list), `title`, `implementer`, `continues` |
| Its requests | `GET /v1/requests`: the newest 50, each with its state, job and result |
| Read it | `GET /v1/requests/<request_id>` |
| Wait for news | `GET /v1/requests/<request_id>?wait=50&status=<the status it knows>` or `GET /v1/requests?wait=50&etag=<the list's etag>` |
| Cancel it | `POST /v1/requests/<request_id>/cancel` |
| Its files | `GET /v1/requests/<request_id>/artifacts` and `?path=<path>` |
| What can run now | `GET /v1/capacity`: each implementer's `state`; whether it reports usage at all (`usage_reported`: Codex and Claude Code do, the others only say so when they hit a limit); the `left_percent` and `resets_at` of its tightest window, every window in `windows` (`5h`, `week`) and `as_of`, when that was read (Claude Code's figures are as old as its last job; null until one ran); and the factory's `jobs` (`active`, `queued`) |
| Projects it may use | `GET /v1/projects`: each with `harnesses` (registered) and `implementers` (those the app can run now) |

A request also says what became of its result: `changed` is false when the job only reported (a check, a question), and `review` is `accepted` or `dismissed` once the owner has decided, `null` until then. A decision changes the list's `etag`, so a waiting read returns.

- Each client has its own credential (`Authorization: Bearer …`), stored as a SHA-256 in
  `~/Library/Application Support/Agent Islands/factory/ingress.json` (owner-only; a looser mode is refused).
  The file is read on every request, so removing a client revokes it at once. The client, its projects and
  its return address come from that file, never from the request.
- With risk assessment on (`ingress_admin.py risk`), Jev (TypeSafe's decision model) classifies each request
  as low, medium, major or critical. Low and medium start at once and the owner is not messaged; major starts
  and the owner is told; critical waits for the owner. Without a confident answer (Jev off, unreachable, an
  invalid reply or one below the confidence floor) the request waits too. The request's title and prompt are
  sent to TypeSafe for this. Jev reads text an outside assistant wrote, so its level is advice that can be
  fooled; nothing a job produces is pushed or published either way.
- A waiting request is shown in the Telegram home chat and decided with `/accept R-<n>` or `/decline R-<n>`
  (`/requests` lists them; Hermes keeps `/approve` for itself) from any channel where the owner is known: a
  local Hermes session (CLI, TUI, Desktop) or a messaging platform whose sender is in that platform's
  `<PLATFORM>_ALLOWED_USERS` and linked as `<platform>:<id>: owner`. A client cannot decide its own request.
- A job names the client as its principal and `ingress` as its channel. A client sees only its own requests.
- Work takes as long as it takes: a request is answered at once with its id, and the client follows it without
  holding a connection for the whole job. A read with `wait` (at most 50 seconds) is held until the request leaves
  the `status` the client named, or its list stops matching the `etag` it named, and then answers as usual; when
  nothing changed it answers the same as before and the client asks again. At most 16 reads wait at once; one
  more is answered immediately.
- `continues` names an earlier request of the same client in the same project: the new job starts from the commit
  that one ended on, so feedback ("keep going", "change this") builds on the work instead of starting again. The
  earlier request must have a result (409 `not_ready` otherwise); the owner's message names what it continues.
- Every job's files include `summary.md` (the agent's closing reply) and, when the agent wrote them, `report/REPORT.md`
  and screenshots under `report/`. Agents are asked for that report in every job; the factory moves it out of the
  workspace, so it is never committed.
- `GET /v1/capacity` merges accounts per implementer, so a client never learns which profiles exist.
- A client cannot choose a profile: a request with a `profile` field is refused (400), and its job runs under
  the project's default. The owner can lift this for one client with `ingress_admin.py profiles <client>`
  (`--off` takes it back; `add --choose-profile` sets it from the start). The setting lives in `ingress.json`,
  which no request can write. For such a client `GET /v1/projects` also lists each project's default
  `profile` and the `profiles` it may name (enabled in the app, for one of the project's harnesses and inside
  the project's allow-list), and a `profile` in the request is passed to the factory, which checks it exactly
  like one the owner chose; a profile the project does not allow or that belongs to another implementer is
  refused with 400. The owner's message names the chosen profile. Other clients never see profile names.
- When that job is ready for review, failed or blocked, or the request is declined, the client gets a mail
  built from a template: state, test counts, changed file names, image artifacts and a `status.json`. No code,
  no logs, no model call. A failed send is retried; mail grants nothing.

Set it up with `ingress_admin.py` (in the installed plugin directory):

```sh
python3 ingress_admin.py add instinct --email <the client's inbox> --project factory-demo   # prints the credential once
python3 ingress_admin.py smtp --host <smtp host> --port 587 --user <account> --from <address>  # asks for the password
python3 ingress_admin.py profiles instinct          # instinct may choose its jobs' profile; "profiles instinct --off" undoes it
python3 ingress_admin.py risk     # asks for the TypeSafe key; "risk --off" makes every request wait again
python3 ingress_admin.py list
python3 ingress_admin.py remove instinct
```

The listener starts within 30 seconds of the first `add`. To publish it: `cloudflared tunnel --url http://127.0.0.1:8788`
for a throwaway address, or a named tunnel whose only ingress rule points at that port. Never publish port 8787.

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
             # "a2a:planner": owner   # optional: a trusted A2A peer, also listed in A2A_TRUSTED_PEERS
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
