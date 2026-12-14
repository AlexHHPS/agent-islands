# Night shift

Subscriptions reset whether their usage was spent or not. The night shift spends what is left on work you queued: it gives each
pinned task to an agent through `factory-control`, so every result is a job that ends as ready for review on its own branch.
Nothing is pushed, published or merged, and each job runs with the tools its project allows.

```sh
NIGHT="/Applications/Agent Islands.app/Contents/Resources/qa/runtime/bin/node /Applications/Agent\ Islands.app/Contents/Resources/factory/night/cli.mjs"
night pin trihouse "Add an empty state to the bookings list"   # queue a task; --agent codex names the agent
night status                                                   # agents, the usage each has left, and the queue
night run --until 07:30                                        # or --for 6h; --dry-run shows the plan and starts nothing
night report                                                   # the latest morning report
night schedule 23:30 --until 07:30                             # start every night; an empty queue does nothing
```

## How a night goes

- Tasks run one at a time, in the order they were pinned, because the factory runs one job at a time.
- A task goes to the agent it names, or else to the project's implementer and then to the agents in `order`.
- Codex keeps its usage windows in its session files, so an account with `reserve_percent` or less left is not used until its
  window resets. The other agents store no usage: they run until their own reply says a limit was reached.
- When an agent reports its limit, it rests until the time its message names (or `retry_minutes`), and the task starts again on
  the next agent. The work of the stopped run is not carried over.
- A run longer than `run_minutes` is cancelled. A blocked job is cancelled too, so it does not hold the factory.
- A task no agent finished stays queued for the next night, and is given up after `max_failures` failed runs.
- The night ends at the wake time, when the queue is empty or after `max_tasks` finished tasks. The Mac is kept awake meanwhile.

Each night leaves `REPORT.md` and `events.jsonl` in `factory/night/<date>/` under the factory state folder. The queue is
`night-queue.json` there, and optional settings go in `night.json`:

```json
{"wake":"07:30","reserve_percent":20,"retry_minutes":45,"run_minutes":90,"max_tasks":6,"max_failures":4,"order":["claude-code","codex","vibe","hermes"]}
```
