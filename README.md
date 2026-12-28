<img src="docs/assets/banner.svg" alt="Agent Islands — Your agents. One place." width="100%">

**See where work stands and which decisions need you.** Agent Islands brings Codex and Claude Code into one macOS workspace. Keep projects, conversations and release evidence together as work moves from request to verification.

[Español](README.es.md) · [Build on macOS](#get-started) · [Changelog](CHANGELOG.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workspace-dark.png">
  <img src="docs/assets/workspace-light.png" alt="Glass workspace with left-hand navigation, four agent terminals and one decision flagged in Pulse." width="100%">
</picture>

## Perplexity for Engineering

**Alex’s credits expire on 2027-01-02. After that date, DO NOT use Perplexity without new, explicit authorization from Alex.**

Use [the personal factory profile](docs/perplexity.md) only for trusted projects. Keep each task at `--effort low --timeout 30m` and set the account’s monthly spending limit on the Perplexity website.

## What you can do

- **Keep projects and their agents in view.** Group repositories into workspaces, keep priority terminals in named views, and resume saved conversations in their original directories. Separate profiles keep work and personal accounts organized.
- **Act on decisions as they come up.** Pulse surfaces blocked goals and pending questions or approvals. Review the right agent in one click, or continue an eligible session after its turn ends.
- **Pick up where you left off.** A dated checkpoint records product progress, what changed and the next step. Refresh it when new activity is recorded.

## Give feedback by looking at the product

Open **Feedback**, pick a project and try the product inside Agent Islands: a web page, an iOS simulator or an Android emulator. Mark a piece of the screen, write what you would change, and the local factory turns your notes into work you accept or dismiss in Results. [Feedback guide](docs/QA.md#give-product-feedback-in-a-session)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/feedback-live-dark.png">
  <img src="docs/assets/feedback-live-light.png" alt="Live feedback session on an iOS app: three notes beside the screen, the first one done with the agent's answer, the second being worked on and the third queued." width="100%">
</picture>

- **Use it and mark it in one gesture.** A click goes to the product. Hold **Control** and the pointer becomes a crosshair: drag to capture a piece of the screen, or click to capture all of it.
- **Web, iOS and Android.** Web pages and Android emulators are used from the window; iOS simulators too once [AXe](https://github.com/cameroncooke/AXe) is installed.
- **Choose how the factory works.** *Live* sends each note to the agent as you save it, and shows its state and answer on the note. *In rounds* lets you gather notes and send them when you like; each round starts from the result of the one before.
- **Choose who makes the changes.** The session starts on the project's own agent and profile; pick another one the project allows, and it is remembered for that project.
- **Ask for it from your assistant.** The factory's local API and its Hermes plugin can open a session on your Mac and follow it to its result.

<img src="docs/assets/feedback-modes.png" alt="Feedback session setup with project, Web, iOS or Android, and the choice between Live and In rounds." width="420">

## Point at it in the browser and keep the evidence

Working with one agent in its terminal? Open the product alongside it. Point to a component or record a flow, then attach it to your request. Run QA against a registered environment and keep screenshots and results with the revision when configured. [Browser and QA guide](docs/QA.md)

<img src="docs/assets/browser-reference.png" alt="Customer portal open beside the agent terminal and a draft requesting a change to the invitation flow." width="100%">

*Screens show demonstration data.*

## Make the workspace yours

Open Settings with **⌘,**. Choose a toolbar or side navigation, switch between Classic and Glass, and set the accent and alerts you want.

<img src="docs/assets/settings-general.png" alt="Native Settings window with appearance, accent colour, Glass style and left navigation selected." width="640">

## Get started

The developer preview builds on macOS 14+ with Xcode Command Line Tools and Node.js **24.22.2**. Install and authenticate Codex CLI, Claude Code or both separately.

```bash
git clone https://github.com/AlexHHPS/agent-islands.git
cd agent-islands
npm ci
npm run build
open "build/Agent Islands.app"
```

### Current limits and next work

The build uses a local ad hoc signature. Apple Silicon is validated. Intel hardware validation and a notarized public installer remain pending. Generated summaries use a local Ollama instance or a compatible server you configure. [Development](docs/DEVELOPMENT.md) · [Privacy](docs/PRIVACY.md) · [Architecture](docs/ARCHITECTURE.md)

## License and collaboration

Agent Islands is independent and available under [Apache 2.0](LICENSE), including commercial use. For integrations or commercial support, contact [@AlexHHPS on Discussions](https://github.com/AlexHHPS/agent-islands/discussions). [Contribute](CONTRIBUTING.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)
