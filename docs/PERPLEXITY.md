# Perplexity as a factory agent

A factory job can run on [Perplexity Computer](https://github.com/perplexityai/perplexity) through its official CLI. The agent runs in Perplexity's cloud; its shell and file tools run on this Mac, in the job's worktree.

## Set it up

1. Install the CLI: `curl -fsSL https://releases.perplexity.ai/install.sh | sh`. It lands in `~/.local/bin/perplexity`.
2. Sign in. Each account lives under its own `PPLX_HOME`, and Agent Islands turns each one into a profile:

   | Profile | Folder | Sign in with |
   |---|---|---|
   | `perplexity` | your home folder (`~/.perplexity`) | `perplexity login` |
   | `perplexity-personal` | `~/.perplexity-personal` | `PPLX_HOME="$HOME/.perplexity-personal" perplexity login` |
   | `perplexity-work` | `~/.perplexity-work` | `PPLX_HOME="$HOME/.perplexity-work" perplexity login` |

   Create the folder first (`mkdir -p ~/.perplexity-personal`). Check an account with `perplexity login --status` and its credits with `perplexity computer usage`, each with the same `PPLX_HOME`.
3. Connect this Mac to the account and leave it running: `PPLX_HOME="$HOME/.perplexity-personal" perplexity connect`. A job's tools run on this Mac through that connection; without it the job fails at once with "This device has no running connection for this account". The connection's sign-in lasts 30 days.
4. Relaunch Agent Islands. `GET /v1/health` on the factory then reports `perplexity` as available and lists the profiles.
5. Allow it in the project, in `factory/projects.json`: add `"perplexity"` to `harnesses`, the profile to `profiles` when the project restricts them, and optionally `"harnessProfiles": {"perplexity": "perplexity-personal"}` to make it the default for that agent.

A job then names it: `{"execution": {"implementer": "perplexity", "profile": "perplexity-personal"}}`. The night shift uses it only for a task that names it, or in a project whose own implementer it is.

## What it costs

A job spends Computer credits of the signed-in account. The CLI has no credit limit for one run, so Agent Islands cannot cap a job's spend:

- Every turn stops after one hour. Set `AI_PERPLEXITY_TIMEOUT` (such as `30m`) in the app's environment to change it.
- Model and effort are the profile's own defaults: `PPLX_HOME=… perplexity computer config set defaults.model high` and `… defaults.effort low`, and `perplexity computer models --efforts` lists the choices.
- A turn's result carries `usage`: `turn_credits` estimates the turn and `credits` is the session's total. `stable: false` means the total may still grow, and a missing value is not zero.
- A spending limit for the account is set on the Perplexity website.

When the credits run out or a limit is reached, the job fails and says so.

## What to know before you allow it

- **No tool list.** The CLI cannot be restricted to the project's `allowedTools`, and the job's folder is where it starts, not a boundary: it can reach whatever your user can. Allow it only in projects you trust.
- **No approvals.** A job has nobody to ask, so a request for approval or for a connector sign-in is declined and the turn goes on. A question the agent cannot go on without fails the job.
- **Follow-ups keep their context.** Later messages of a job continue the same Perplexity session.
- **Stopping.** Interrupting a job asks Perplexity to stop the turn. After a timeout, check the session on the web before you run the task again; the prompt may already have run.
