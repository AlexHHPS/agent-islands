# Changelog

Changes are grouped by user-visible behavior. Versions before public distribution were local previews.

## 0.20.0 — Perplexity as a factory agent

- A factory job can name `perplexity` as its implementer and run on Perplexity Computer through its official CLI (`perplexity computer exec`). The agent works in the job's worktree on this Mac, later messages continue the same session, and `health` reports it as available or missing like the other agents.
- Each Perplexity account is a profile: `perplexity` for the one in your home folder, and `perplexity-personal` and `perplexity-work` when `~/.perplexity-personal` or `~/.perplexity-work` exist. A job under a profile runs with that folder as `PPLX_HOME`, so it spends that account's credits.
- A Perplexity turn reports the credits it used in its result, and a job that fails for lack of credits, a missing sign-in or a required update says which. The CLI has no credit limit for one run and takes no tool list: see [docs/PERPLEXITY.md](docs/PERPLEXITY.md) before allowing it in a project.
- The feedback window offers Perplexity among the agents that can make the changes, and `job_create` in the Hermes plugin accepts it.

## 0.19.1 — Choose who works on a feedback session

- Starting a feedback session now asks who makes the changes: the profiles the project allows on the agents that can run now, and the agents that have no profiles. The project's own comes chosen and the last choice is remembered for each project. The session shows it next to the project, and every round of the session runs on it.
- Whoever asks for a session can name the agent too: `POST /v1/feedback-sessions` takes `execution` (`implementer`, `profile`), checked against the project like a job's, and `feedback_start` in the Hermes plugin accepts `implementer` and `profile`. The owner sees it chosen in the window.

## 0.19.0 — Local factory driven by Hermes

- The version jumps to 0.19.0 to sit above both the 0.17.1 on `main` and the 0.18.0 preview that was installed locally.
- The app bundle records the commit it was built from (`AIBuildRevision` in Info.plist).
- Local automation can start, follow, interrupt and resume managed Claude Code, Codex and Pi sessions through a control socket that only the same user can reach (`~/Library/Application Support/Agent Islands/control/control.sock`). Managed sessions survive quitting the app and appear in Islas labelled with their job.
- `factory-control`, a small daemon bundled with the app and run by launchd on `127.0.0.1:8787`, keeps coding jobs in SQLite: each job gets its own git worktree, runs in a managed session, is checked with the project's test recipe and ends as ready for review with a manifest of hashed artifacts. It never pushes. Install it with `factory/launchd/install.sh install`.
- A factory job can run under a chosen Agent Islands profile (`execution.profile`, or the project's default in `projects.json`), so its harness uses that profile's account; `session.start` on the control socket accepts `profile` and `health` lists the enabled ones.
- A project in `projects.json` can name its own `implementer`; a job that names none runs on it instead of Claude Code.
- A project can give a harness its own default profile (`"harnessProfiles": {"codex": "codex-personal"}`), used when a job runs on that harness and names none.
- A Codex job in a project that allows a bare `Bash` runs without Codex's sandbox, so it can reach simulators, emulators and adb like the other harnesses; every other project keeps the workspace-write sandbox.
- A factory job can also name `vibe` (Mistral Vibe) or `hermes` (Hermes Agent) as its implementer; `health` reports both as available or missing like the other harnesses. Each gets only the whole tools the project allows (a bare `Read`, `Edit`, `Write` or `Bash`), and neither has profiles. A `hermes` job runs with the file toolset (and the terminal one for a bare `Bash`) only, so it cannot reach the factory's own tools or send messages, and its prompt is never run as a Hermes command; it reports its final reply but no tool events, because only Hermes' plain client stops a turn when interrupted.
- A night shift (`factory/night`) spends leftover subscription usage on queued work: `night pin <project> <task>` queues a task, and `night run --until 07:30` (or `night schedule 23:30`) gives each task to an agent through the factory, moves it to the next agent when one reports its limit, keeps a reserve on Codex accounts and writes a morning report. Every result is a job that waits for review; nothing is pushed.
- Every job asks its agent for a report for the product owner: `report/REPORT.md` and screenshots left in `.factory-report/` join the job's artifacts and are never committed, and the agent's closing reply is kept as `summary.md`.
- An external client can build on its earlier work (`continues` in a request starts the job from that request's result), list its requests (`GET /v1/requests`) and read what can run now (`GET /v1/capacity`: implementers, usage left and how busy the factory is; the factory exposes the same on its own `GET /v1/capacity`).
- `GET /v1/capacity` also reports Claude Code's usage, taken from the windows it reports during each job, and lists every window (5 hours, week) with the time of the reading for both Claude Code and Codex.
- An external client can wait for news instead of asking repeatedly: `GET /v1/requests/<id>?wait=50&status=<known>` and `GET /v1/requests?wait=50&etag=<known>` answer as soon as the request or the list changes.
- A job that changes nothing is no longer a failure when the agent reports what it found (a check, a diagnosis): it ends ready for review on the commit it started from, with its summary, report and test log, and says "No changes". A job with no change and no report still fails.
- A Hermes plugin (`factory/hermes-plugin`) lets the owner create, follow and cancel jobs from the Hermes chat or Telegram, and sends a short notification when a job changes state.
- The owner can let one external client choose the profile of its jobs (`ingress_admin.py profiles <client>`, off by default). The client's project list then shows the profiles each project allows, and every client sees which implementers can run now; `GET /v1/projects` on the factory reports each project's `allowed_profiles`.
- Results inbox. The sidebar has a Results window that shows the factory's jobs: those that wait for your decision (with a count on the button), those in progress and the recent ones, each with its summary. Accept merges a job's commits into the project's branch on this Mac (`POST /v1/jobs/<id>/accept`); it never pushes, refuses when the project has uncommitted changes or the result no longer merges cleanly, and a job that changed nothing is simply marked accepted. Dismiss (`POST /v1/jobs/<id>/dismiss`) records the decision and leaves the job branch in place. Jobs report `changed` and `review`, and so do external requests, so a client learns the owner's decision.
- The results inbox shows the evidence a job left: its written report and up to six screenshots, which enlarge in place. Every job is asked to run what a person can see and leave screenshots of it working, or to say that it could not.
- Projects from the app. The Results window lists the factory's projects and adds one without editing files: choose the repository folder, name its test command and it is ready for jobs. Removing a project only forgets it; its folder, branches and past jobs stay. `POST /v1/projects` and `DELETE /v1/projects/<id>` do the same for local automation, and a project with unfinished jobs is not removed.
- The Results window is organised in tabs (to decide, in progress, history, projects) with one card per job, so finished and dismissed jobs no longer crowd what waits for a decision.
- A job in the Results window shows one text, the report its agent wrote or else its closing summary, with headings, lists and code shown as such.
- Feedback sessions. The sidebar has a Feedback window: choose a factory project and where to look at it (a web address, an iOS simulator or an Android emulator, with an installed app to open), and the product appears live in the window. Drag over a piece of the screen (hold ⌥, or switch to Capture), write what should change and press Enter; repeat as often as needed. Each note keeps the piece you marked and the whole screen it came from. Send to the factory turns the session into one job whose agent receives every note with its images (in `.factory-input/`, never committed) and makes the changes; the result waits in Results like any other job. Web pages and Android emulators can be used from the window; an iOS simulator is used in its own Simulator window and shown and captured here. Unsent sessions stay as drafts.
- In a feedback session a plain click always goes to the product; holding Control (or ⌥) turns the pointer into a crosshair to mark a piece of the screen, or the whole screen with a click. With AXe installed an iOS simulator is used from the window like a web page or an Android emulator: taps, swipes, typing and the back gesture.
- `POST /v1/feedback` creates the job from a finished session folder, and `POST /v1/feedback-sessions` asks the app to open a session for the owner (`GET /v1/feedback-sessions/<id>` follows it to its job). The Hermes plugin exposes them as `feedback_start` and `feedback_status`, so an assistant can open the session and report when the changes are ready.
- A feedback session is now a work session in the factory, in one of two ways chosen when it starts. **In rounds**: the session stays open after sending, and each send is a job that starts from the result of the previous one. **Live**: each note reaches the agent as soon as it is saved, as one more turn of a single job; the note shows its state and the agent's answer, and ending the session asks for the closing report. `POST /v1/feedback` takes `mode`, `GET /v1/feedback/<id>` lists the rounds and `POST /v1/feedback/<id>/finish` ends a live session; `feedback_start` accepts `mode`.
- Pulse no longer counts sessions that only left a record on disk and have not moved for half a day, and each row can be removed from it until that session moves again.
- In the launch dialog the folder field shows the folder of the saved conversation you choose, the choice to skip confirmations is a labelled checkbox, and the fields are plain. Buttons at the top of a dialog answer clicks again: the window's drag strip no longer takes them.
- The "QA and profiles" window and its entry in the sidebar are gone. Settings keeps General, Alerts, Agents (only the ones installed) and About. Profiles, environments and the summaries' AI server keep working as configured; they are no longer edited from the app.
- Another agent that delegates to Hermes over A2A can use the factory through the Hermes plugin once the owner trusts it: its name must be in `A2A_TRUSTED_PEERS` and linked to a principal as `"a2a:<peer>"` in `identity_links`. The plugin's tools also list recent jobs (`job_list`), read what a job produced (`job_report`: its summary and written report), say what can run now (`capacity`), and `job_create` accepts `continues` to start a job from the result of an earlier one. A peer never sees which accounts (profiles) the factory runs on.
- Development dependencies are up to date: Playwright 1.66.1, acorn 8.19.2 and lucide-static 1.96.0. The README shows feedback sessions in both languages.

## 0.17.1 — Native macOS shell and terminal shutdown

- Close the PTY master before reaping the child and limit the wait after SIGKILL. This lets the helper exit even if macOS leaves its child stuck while exiting.

- Settings opens in its own window (General, Avisos, Integraciones, Inteligencia, Ayuda, Acerca de) with search-free sections, segmented controls and keyboard navigation. ⌘, focuses it if it is already open.
- Navigation can sit above the content as a toolbar (default) or as vertical tabs on the left or right. Islands in the vertical tabs show the marks of the agents working there and a dot for their most urgent state.
- Interface style: Clásico or Cristal. Cristal blurs the window and draws the content and inspector as separate glass panes; the pane in use stays clear.
- Accent colour: Sistema plus eight colours. Dark mode uses the bright tone with dark text; light mode uses a darker shade of the same hue that keeps white text at 4.5:1.
- Alerts per state (Te necesita, Error, Turno terminado) and channel (notification, Dock badge, sound). Unfocused terminal cards dim, and each card shows the reason it needs you.
- Icons come from Lucide only. Vendor marks are the owners' own isotypes in one colour, tinted from `ui/tokens.css`; the Codex symbol stays a LobeHub redrawing until OpenAI publishes one. See `assets/brands/NOTICE.md`.
- Window behaviour follows AppKit: the toolbar and sidebar head move the window, every edge and corner resizes it, the traffic lights sit centred in the 52px toolbar, interface text does not select, and WebKit's own right-click menu is gone outside fields.
- Menus behave like NSMenu: a press outside closes them, one is open at a time, choosing an item closes it, arrows move between items and they close when the window loses focus. The workspace picker is a pop-up button with checkable items.
- Fix Settings sections that could not scroll, inspector rows whose state label was pushed out of the panel, and dialogs that closed after a text selection was dragged out of a field.

### Terminal-first workspace

- Open directly in Terminales. Mundo pairs compact island cards with a wider team sidebar and consistent status labels.
- Pulso shows actionable local signals. Review opens the specific agent, and Continue sends one turn to an eligible terminal.
- Agent detail keeps the checkpoint beside the terminal and offers a refresh when newer activity or QA evidence is available.
- Agent launch and summary AI use visual selectors. Navigation, terminal filters, and checkpoint actions use identifiable icons with accessible labels. Secondary tools share compact menus.

## 0.17.0 — Unreleased

- Fix the interface becoming very slow while agents work. Page states that were written as `:has()` selectors (open dialogs, expanded pulse, checked choices) are now plain classes. WebKit re-checked those selectors against the whole page for every inserted element; with working agents each island frame inserted about 800 elements and took about 730 ms. The same frame now takes about 6 ms.
- Reorder island elements in place. A walking robot used to re-insert the whole scene on every frame (about 800 elements); now only the groups that changed place move (about 20). This is a local change to the vendored Diorama kernel; rendering is pixel-identical.
- Pace the island loop with a timer instead of a display-rate callback that skipped most frames.
- Make the GPU terminal renderer an opt-in trial (`localStorage.setItem('islands.gpuTerminals','1')`). Inside the native window it slowed page snapshots several times over and is not yet verified on real sessions, so terminals use the default renderer. When enabled, it is taken back after the display sleeps and the GPU context is lost.

## 0.16.0 — Unreleased

- Keep the interface light during long sessions. Islands animate at 24 frames a second from one shared loop and only while someone is using the window. After 20 seconds without pointer activity, or when the window cannot be seen, they hold their last frame and use no CPU; moving the pointer or an agent change wakes them. Measured in WebKit at full screen with six sessions, the world view goes from about 175% CPU at rest to 0%.
- Draw the island's shadow on the page as a static gradient. The previous blurred SVG filter was recalculated on every animated frame and took about 100 ms per frame.
- Vendor the xterm WebGL renderer 0.19.0 (pinned). Never installed as the default; see 0.17.0.
- Skip rewriting the team list, attention list, counts and island chips when a snapshot does not change them.
- Tell the interface when the native window becomes hidden or visible, so animation stops with the window.

## 0.15.0 — Unreleased

- Keep the interface responsive while agents produce heavy terminal output. Output reaches the interface as one update per session about 30 times a second instead of one message per read.
- Stop sending terminal output while the window cannot be seen (display asleep, minimised or covered). On return, each session that produced output is redrawn once from its saved history instead of replaying a backlog. Agents keep running throughout.
- Reload the interface automatically if its process ends, and redraw every terminal from history. Agent sessions are not interrupted.

## 0.14.0 — Unreleased

- Close a session from its inspector or terminal card, retire the terminal after confirmed termination, and return to the terminal mosaic. Cancellation preserves the session and current view.
- Count attention only for blocked/limited goals or confirmed pending questions/approvals. Ignore generic waiting/idle notifications, ordinary shell prompts and completed turns. Track current terminal screens without submitting provider input.
- Animate terminal status icons only during activity and respect reduced motion and document visibility.
- Increase general terminal-card height and add persistent named terminal views. One terminal fills the available workspace; two sit side by side; larger selections use a grid. Views preserve conversation identity and workspace boundaries.

## 0.13.0 — Work panels and browser reuse

- Give work panels the full canvas when a conversation is open or an expanded pulse has information. Remove the decorative island from that view and let panel content scroll without the old height cap.
- Open public web addresses with their full path, query and fragment; keep local frontend discovery as a secondary option.
- Bring a selected tab from an SSO window or a locally connected Chromium into the visual browser. Retain its live session, support captures and recordings, and detach without closing the original tab.
- Add persistent terminal pins to the mosaic, ordered before other terminals and isolated by conversation/profile/project identity.
- Update the private QA protocol to version 6 for tab discovery and attachment.

## 0.12.0 — Initial multilingual version

- Add Spanish and English across the UI, native menus/dialogues, permission descriptions, browser/QA messages and generated agent guidance.
- Add a persistent language selector under Help/settings that updates the UI without restarting agent sessions or discarding drafts and forms.
- Share catalogues between JavaScript, Swift and Node, validate keys and interpolation placeholders, and generate the offline UI bundle.
- Follow the selected language for dates, numbers, dictation, speech and optional summaries. Preserve user content, provider output and recorded evidence.
- Isolate QA request locales across concurrent operations and update the private service protocol to version 4.
- Keep accented and other multibyte text intact in QA requests, responses and suite reports.
- Keep the QA connection alive when too many requests are pending, release browser and login windows that crash or are closed by hand, and stop the QA service cleanly when asked twice.
- Stop a workspace-scoped agent from replacing a journey that belongs to another workspace.
- Keep the agent state when a harness reports a very long final message, and clear leftover hook events at launch.
- Keep the 100 most recent closed sessions in the app registry; older conversations remain available from the provider history.
- Write session records only when they change, preserve file permissions when saving from the editor, and keep workspaces consistent after removing a project.
- Disallow inline scripts in the bundled interface.
- Open a local frontend in one click: loopback dev servers and the project's dev-script port are detected, or paste an address.
- Stream the controlled browser live; switch between desktop, laptop, tablet and mobile widths and pause animations.
- Annotate elements, several elements, text or areas with numbered pins, intent and priority.
- Annotations carry component chains and source `file:line` for React 18/19, Svelte, Vue and Angular, plus computed styles, accessibility and recent page errors.
- Try colour, size and spacing changes live on the page and send them for the agent to persist.
- Agents can list, watch, acknowledge, resolve, dismiss, reply to and propose annotations through MCP. Resolving re-captures the element for a before/after comparison and records the files changed in git.
- Add timestamped notes during recordings.
- Resize the terminal beside the browser. The browser steps aside for the terminal deck or the expanded terminal.
- Keep text drafts across restarts, and keep text typed while a prompt was being rejected.
- Delete visual evidence and annotations after 30 days; `AGENT_ISLANDS_RETENTION_DAYS` changes the window. The private QA protocol is now version 5.

## 0.11.0 — Initial public source

- Adopt Apache-2.0 for the current revision, retain third-party notices and acknowledge permissions granted on earlier MIT revisions. Commercial contact is an optional invitation, not a license restriction.

- Prepare the source tree for sharing under Apache-2.0, with contribution, security, privacy, architecture and release documentation.
- Establish contribution/review conventions, code ownership, community support and governance, issue/PR templates and categorized release notes.
- Add an original project identity and a visual README with sanitized app fixtures.
- Replace machine-specific summary configuration with optional endpoint/model settings and endpoint-scoped macOS Keychain credentials. Automatic summaries start off.
- Remove private project adapters, instruction-mutating scripts and local research output from the shared source.
- Preserve project Playwright configuration and expose explicit QA environment variables for integration.
- Canonicalize bundled UI paths for launches through macOS temporary-directory aliases.
- Pin the bundled Node runtime and checksums, build for the host Mac architecture, and add source and CI checks.

## 0.10.0 — Local preview

- Unify evidence-driven goal states across native and UI layers, including stalled, in-progress and achieved aliases.
- Retain a persistent native QA broker with correlated requests and bounded idle lifetime.
- Add local browser engine evaluation scripts using synthetic fixtures.

## 0.9.0 — Local preview

- Add component and region captures and browser flow recordings as reviewable chat references.
- Deliver visual reference manifests and assets to the selected CLI harness.

## 0.8.0 — Local preview

- Add named workspaces with several projects, a primary root and context scoped to the active workspace.

## Earlier local previews

- Establish the native app, real agent terminals, conversation recovery, profiles, checkpoints and deployed-environment QA.
