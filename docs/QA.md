# Browser and QA guide

## Register an environment

Under **QA y perfiles → Entornos**, choose a project, name and origin. Add a health/sign-in path and a selector that proves access, such as `[data-testid=account-menu]`. Optionally configure a revision endpoint and expected deployment revision. Without revision evidence, the result must remain explicitly unverified.

Prepare Chromium from **Salud → Preparar QA**. The UI renderer remains WKWebView; this Chromium instance exists for controlled browsing and tests.

## Authenticate the correct account

Choose the harness profile, environment and test account under **Pruebas**. Open access, complete sign-in in the browser, then save it. Authentication is scoped to that combination; a personal profile does not inherit a work profile's saved browser state. Check access before a run. SSO/MFA can require human interaction.

## Capture a requested change

Open the controlled browser for the selected agent. Use component selection for element context plus a crop, region capture for a visual area, or recording for a flow. Add a concrete instruction in the draft and send it explicitly. References carry their owner and cannot be used by an unrelated agent.

Recordings are bounded; they are not an indefinite screen recorder. They capture the controlled browser, not your entire desktop. Video, sampled frames and step context help the harness inspect the flow; video understanding depends on the model and tools available to it.

## Open a local frontend

Start with a public or local HTTP(S) address in **Web address / Dirección web**. Its path, query and fragment are used for the initial navigation; only the origin and path are saved as environment metadata. **Open to sign in / Abrir para iniciar sesión** opens a real Chromium window for SSO/MFA. Finish signing in, refresh the tab list and choose the exact tab to bring into the visual browser.

**Bring an open tab / Traer una pestaña abierta** also lists locally controllable Chromium browsers, including browsers opened by development and deployed-environment workflows. Discovery checks browser-owned listening ports, including dynamic ports. If a compatible browser is not detected, expand **Browser not listed?** and enter its local HTTP or WebSocket control endpoint. The product URL can be any internet HTTP(S) address; the control endpoint must be local.

Selecting a tab attaches the original live page and its existing authentication context, including session storage. It does not copy cookies into another profile. Captures, annotations and recordings work on that page; closing the controlled view disconnects it and leaves the external tab and browser open. Only the selected tab and its popups are controlled. Tab capabilities are short lived and bound to the selected conversation, harness profile and workspace. Picker URLs omit query and fragment values.

A browser without a Chromium control endpoint cannot be imported directly. Open the product address and sign in in the app-managed window instead; this creates a separate browser session. Do not expect an ordinary pasted URL to carry an existing browser's SSO session. The external connection uses [Playwright's Chromium CDP connection](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp).

Local server discovery remains under **Local servers / Servidores locales**. It offers loopback dev servers as a secondary shortcut; a running localhost frontend is not required.

The page streams live while you browse. Selection tools pause the live view on a stable frame, so a pin or crop always matches what you saw. **Escritorio / Portátil / Tableta / Móvil** change the viewport; **Pausar animaciones** freezes CSS, Web Animations and media.

## Annotate the page

Press `A` and click an element (Shift + click adds several), `T` to drag over text, or `S` to mark an area. Each note gets a number, an intent (fix, change, question, approve) and a priority. Islands records the element's name, selector, classes, text, computed styles, accessibility, recent console or network errors and, when the dev server exposes it, the component chain and the source `file:line`:

| Stack | What Islands reads |
|---|---|
| React 18 | `_debugSource` |
| React 19 | the element's creation stack, mapped through the dev server's source maps |
| Svelte 5 | `__svelte_meta` |
| Vue 3 | the component's file |
| Angular | component names |

Positions from unmapped servers are marked approximate. Draft notes can **Ajustar estilo en vivo**: colour, background, size, padding and radius apply to the page immediately and travel to the agent as changes to persist in code.

**Añadir al mensaje** turns the drafts into one reference in the composer, ordered by priority, at the chosen detail level (compact, standard or complete). Nothing reaches the agent until you press Enviar.

Agents with QA enabled get annotation tools:

| Tool | What it does |
|---|---|
| `islands_annotation_list` | Lists annotations |
| `islands_annotation_watch` | Waits up to 100 s for new annotations or replies |
| `islands_annotation_ack` | Marks an annotation as seen |
| `islands_annotation_resolve` | Marks it done, re-captures the element when the page still shows that route, and records the files changed in git since sending |
| `islands_annotation_dismiss` | Declines with a reason |
| `islands_annotation_reply` | Answers in the annotation's thread |
| `islands_annotation_suggest` | Proposes an annotation (critique mode) that you accept or discard |

Each pin's colour and label show its state, and resolved notes offer a before/after comparison.

During a recording, **Añadir nota** stores a timestamped note with its frame.

## Give product feedback in a session

Open **Feedback** in the sidebar, choose the factory project and the surface: a web address, an iOS simulator or an Android emulator (optionally with the installed app to open). The product is shown live.

- **Use** sends clicks, scrolling and typing to a web page, an Android emulator or an iOS simulator. Touching an iOS simulator needs [AXe](https://github.com/cameroncooke/AXe) (`brew install cameroncooke/axe/axe`, or its release unpacked in `~/Library/Application Support/Agent Islands/tools/axe/`); without it the simulator is used in its own window and the Feedback window follows it.
- Holding **Control** (or ⌥) turns the pointer into a crosshair: a drag marks a piece of the screen and a click takes the whole screen, and neither reaches the product. **Capture** does the same without holding a key. Write the note and press Enter; Esc discards it. *Note the whole screen* comments on everything visible.
- Notes can be edited or removed in the list on the right, and a general comment can be added before sending.
- A session is a piece of work in the factory, and you choose how it works when you start it:
  - **In rounds**: gather notes and press **Send to the factory**. The session stays open, and every later send is a new job that starts from the result of the one before, so the rounds build on each other.
  - **Live**: every note goes to the agent as soon as you save it. It is one job for the whole session: the agent works while you keep looking, each note shows whether it is queued, being worked on or done, with the agent's answer, and **End session** asks for the closing report. A live session left alone for 30 minutes (`FACTORY_LIVE_IDLE_MS`) closes by itself.
- **Who makes the changes** starts on the project's own agent and profile. You can pick another profile the project allows, or an agent without profiles; the choice is remembered for the project and holds for the whole session.
- The agent finds every note, its crop and the whole screen in `.factory-input/` in its workspace; they are never committed. A note that was sent can no longer be edited. The result waits in Results.

The app must already be installed on the simulator or emulator, and a web address must already answer; a session does not build or start the product. A session that is closed without sending stays as a draft and can be resumed. Sessions live in `~/Library/Application Support/Agent Islands/qa/feedback/`; the sign-in state of a web session is kept per project and site.

Local automation can ask the app to open a session with `POST /v1/feedback-sessions` on the factory (`project_id`, `platform` of `web`, `ios` or `android`, and `url` or `device` and `app`, optionally `mode` of `rounds` or `live`), then read `GET /v1/feedback-sessions/<id>` until it names the job. `GET /v1/feedback/<id>` lists the rounds of a session with their state, and `POST /v1/feedback/<id>/finish` ends a live one.

## Recipes

Register a small journey using explicit selectors. A minimal example:

```json
[
  {"action": "navigate", "path": "/"},
  {"action": "expectVisible", "selector": "main"},
  {"action": "expectText", "selector": "h1", "value": "Dashboard"}
]
```

Read-mode recipes block mutating HTTP methods as a best-effort guard. Applications can mutate state through GET, WebSockets or other behavior; this is not a proof of immutability. Use isolated test accounts and safe environments. Write-mode flows require the appropriate test data and authorization.

## Existing Playwright suites

Register the project directory and point QA at its Playwright configuration. The configuration, global setup and hooks execute unchanged. Project suites are executable code and must be trusted.

The child receives these explicit integration variables:

| Variable | Meaning |
| --- | --- |
| `BASE_URL` | Registered environment origin |
| `AGENT_ISLANDS_QA_STORAGE_STATE` | Saved auth-state path, or empty if unavailable |
| `AGENT_ISLANDS_QA_PROFILE_DIR` | Scoped browser profile directory |
| `AGENT_ISLANDS_QA_EVIDENCE_DIR` | Evidence directory for this run |
| `AGENT_ISLANDS_QA_RUN` | Run identifier |

Opt into saved auth in your own configuration if appropriate:

```js
import { defineConfig } from '@playwright/test';

export default defineConfig({
  use: {
    baseURL: process.env.BASE_URL,
    storageState: process.env.AGENT_ISLANDS_QA_STORAGE_STATE || undefined,
  },
});
```

This does not replace your project's setup or account-selection rules. A suite in which every case is skipped produces a skipped result, not a pass. Failed setup, absent access or changed revision must remain visible.

## Results and coordination

Inspect the run's checks, revision status and evidence. Failed means a check ran and failed; blocked means execution could not proceed; stale means the deployment changed relative to the recorded expectation. Cancellation and interruption are separate outcomes. Reserve shared environments before concurrent work; release only leases you own.

## MCP

The app supplies a profile- and workspace-scoped MCP connection to launched harnesses where supported. The service and app use the same records. The bundled [QA skill](../skills/islands-qa/SKILL.md) describes agent-side operation. Do not expose the local service on a public interface or copy another profile's auth directory.
