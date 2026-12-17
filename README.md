# claude-manager

[![CI](https://github.com/HadrienSmet/claude-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/HadrienSmet/claude-manager/actions/workflows/ci.yml)

A desktop app that runs an AI coding agent on a local Git repository, on an isolated branch, and commits nothing until a human has reviewed the diff and approved it.

![Agent task awaiting approval: prompt, summary, files written, proposed commands and diff, with Commit and Reject buttons](docs/images/agent-task-review.jpg)

## Why

Coding agents are useful, but letting one write straight into a working copy makes changes hard to review and hard to undo. claude-manager puts a human approval step in the middle: each task gets its own branch, the agent's output is shown as a diff, and the commit only happens when you approve it. Git provides the isolation and the history, and a small set of guarded packages limit what the agent can touch.

## How it works

1. **Register a repository**: give the local path of a Git repo. The API checks that it is a valid repository before saving it.
2. **Write a prompt**: the API creates a task and checks out a dedicated branch named `agent/task-<first 8 chars of the task id>/<slug from the prompt>`.
3. **Run the agent**: the configured provider (Anthropic or a fake provider) must answer with a JSON object (`summary`, `files` with their full content, `commandsToRun`). The answer is parsed and validated, then the files are written inside the repo through the path-guarded file-system package.
4. **Review**: the task moves to `waiting_approval`, and the desktop app shows a per-file diff summary and the raw diff.
5. **Approve or reject**: approving runs `git add` + `git commit` on the task branch (message `feat(task): <summary>` plus a `Task-ID:` trailer). Rejecting marks the task `rejected` and runs no destructive Git command.

```mermaid
sequenceDiagram
    actor User
    participant UI as Desktop (Tauri + React)
    participant API as API (Fastify, 127.0.0.1:3001)
    participant Git as git-layer (simple-git)
    participant Agent as agent-runtime
    participant FS as file-system

    User->>UI: Register repo path
    UI->>API: POST /repos
    API->>Git: status(path)
    User->>UI: Write prompt
    UI->>API: POST /tasks
    API->>Git: create + checkout agent/task-<id>/<slug>
    UI->>API: POST /tasks/:id/run
    API->>Git: checkout task branch
    API->>Agent: runAgent(prompt, provider)
    Agent->>Agent: provider.run() -> JSON, parse + validate
    Agent->>FS: writeFile() for each file (path-guarded)
    API->>Git: diff + raw diff
    API-->>UI: task (waiting_approval, diff)
    User->>UI: Review diff
    alt Approve
        UI->>API: POST /tasks/:id/commit
        API->>Git: add all + commit
    else Reject
        UI->>API: POST /tasks/:id/reject
        Note over API: Status set to rejected, no git reset
    end
```

Task statuses are defined in [packages/core/src/types/agent-task.ts](packages/core/src/types/agent-task.ts): `pending`, `running`, `waiting_approval`, `completed`, `rejected`.

## Architecture

```mermaid
graph TD
    desktop["apps/desktop<br/>Tauri 2 + React 19"] -- "HTTP (fetch)" --> api["apps/api<br/>Fastify 5"]
    desktop --> core
    desktop --> shared
    api --> core
    api --> agent["agent-runtime"]
    api --> git["git-layer"]
    api --> fs["file-system"]
    agent --> core
    agent --> shared
    agent --> cmd["command-runner"]
    agent --> fs
    agent --> git
    core --> shared
    git --> shared
    cmd --> shared
    fs --> shared
```

The arrows follow the `workspace:*` dependencies declared in each `package.json`.

| Package | Responsibility |
|---|---|
| [apps/desktop](apps/desktop) | Tauri 2 + React 19 + Tailwind UI: repositories, task creation, diff review, settings, theme, i18n (en/fr) |
| [apps/api](apps/api) | Fastify 5 HTTP API: repos, tasks, public settings, integrations. Data is stored in JSON files |
| [packages/agent-runtime](packages/agent-runtime) | Builds the system prompt, calls an `AgentProvider` (Anthropic or fake), parses the response, writes the files |
| [packages/git-layer](packages/git-layer) | `simple-git` wrapper (status, branch, checkout, diff, add, commit) that returns `Result` values and typed `GitLayerError`s |
| [packages/file-system](packages/file-system) | Repo-scoped file access with a path-traversal guard and a size limit, plus JSON helpers |
| [packages/command-runner](packages/command-runner) | `spawn` wrapper (`shell: false`, timeout) with an allow/block command policy |
| [packages/core](packages/core) | Domain types and constants (tasks, repos, git, commands, agents) |
| [packages/shared](packages/shared) | `Result<T, E>` type with `ok` / `err` helpers, and shared base types |

## Design decisions and safety

- **Human in the loop.** Nothing is committed when the agent runs. `POST /tasks/:id/commit` returns `409` unless the task is in `waiting_approval`. Rejecting never resets or deletes anything ([apps/api/src/tasks/routes.ts](apps/api/src/tasks/routes.ts)).
- **One branch per task.** Every task works on its own `agent/task-<id>/<slug>` branch, so changes stay isolated and traceable.
- **Errors as values.** Packages return `Result<T, E>` ([packages/shared/src/index.ts](packages/shared/src/index.ts)) with typed error classes and codes (`GitLayerError`, `FileSystemError`, `CommandRunnerError`, `AgentRuntimeError`), and the API turns them into HTTP status codes (404 / 409 / 422).
- **Input validation.** `POST` and `PUT` bodies are validated with Fastify JSON schemas (for example `repoId` and `prompt` are required, non-empty strings).
- **Path-traversal guard.** [packages/file-system/src/repo-fs.ts](packages/file-system/src/repo-fs.ts) rejects absolute paths and any path that resolves outside the repository root. Reads are limited to 1 MB. Every file the agent writes goes through this guard.
- **Strict agent output contract.** [packages/agent-runtime/src/response-parser.ts](packages/agent-runtime/src/response-parser.ts) checks the shape of the provider's JSON before anything is written to disk.
- **No shell for commands.** [packages/command-runner/src/index.ts](packages/command-runner/src/index.ts) uses `spawn` with `shell: false` and an optional timeout. On Windows, `npm` / `pnpm` / `npx` / `yarn` are mapped to `cmd.exe /c` with an argument array ([resolve-executable.ts](packages/command-runner/src/resolve-executable.ts)).
- **Command policy.** [packages/command-runner/src/policy.ts](packages/command-runner/src/policy.ts) blocks patterns such as `sudo`, `rm -rf`, `git push --force`, `ssh`, `curl` and `wget`. Only an explicit allow-list (`git status`, `git diff`, `pnpm test`, `npm run build`, and so on) can run, and everything else is rejected.
- **Local-only API.** The server listens on `127.0.0.1:3001` by default ([apps/api/src/index.ts](apps/api/src/index.ts)).
- **Secrets stay server-side.** `GET /integrations` returns only whether a credential is configured and where it comes from (`store` or `env`), never its value.
- **Testable by design.** `buildServer()` accepts a provider, settings, a credentials file and a `fetch` stub. Tests use `FakeAgentProvider` ([packages/agent-runtime/src/fake-provider.ts](packages/agent-runtime/src/fake-provider.ts)) and temporary Git repositories, so they need no network access and no API key.

## Known limitations / roadmap

- **No authentication, permissive CORS.** The API registers `@fastify/cors` with `origin: true` ([apps/api/src/server.ts](apps/api/src/server.ts)), which accepts any origin, and no route requires authentication. The loopback binding is the only protection. Any local process, or a web page open in a browser, can call it.
- **Credentials in plain text.** Secrets saved through `PUT /integrations/:provider` are written as plain JSON to `~/.claude-manager/credentials.json` ([apps/api/src/integrations/store.ts](apps/api/src/integrations/store.ts)). Moving them to the OS keychain is a roadmap item.
- **Stored credentials are not used for runs yet.** The agent provider reads `ANTHROPIC_API_KEY` from the environment only ([packages/agent-runtime/src/anthropic-provider.ts](packages/agent-runtime/src/anthropic-provider.ts)). The credentials store is currently only used by the "test connection" endpoint, and the desktop app has no screen for it yet.
- **Unpinned SDK.** `@anthropic-ai/sdk` is declared as `"latest"` in [packages/agent-runtime/package.json](packages/agent-runtime/package.json) instead of a fixed version range.
- **Works on the real working copy.** Tasks check out branches in the registered repository itself (no `git worktree`), so the working tree needs to be clean and only one task should run per repo at a time.
- **Rejected changes stay on disk.** Rejecting does not revert the files the agent wrote, so you have to clean them up manually.
- **New files are missing from the diff.** The review diff comes from `git diff`, so files the agent creates (untracked) are listed under "Files written" but their content is not shown.
- **Agent has no repo context yet.** `runAgent` supports `contextFiles`, but the tasks route does not pass any, so the model only sees the prompt. `commandsToRun` is recorded and displayed, but never executed: the command runner is not wired into the task flow yet.
- **Symlinks.** The path guard compares resolved paths and does not follow symlinks (`realpath`).
- **Single-user local storage.** Repositories and tasks are JSON files in `data/` under the API's working directory. There is no database or concurrency control.
- **API not bundled with the app.** Tauri does not start the API, so you run it as a separate process. The window has `csp: null`.

## Getting started

### Prerequisites

- Node.js >= 20 and pnpm >= 9
- Git
- Rust toolchain (for Tauri): https://rustup.rs, plus the [Tauri 2 system prerequisites](https://tauri.app/start/prerequisites/)

### Install and run

```bash
pnpm install
pnpm -r build         # builds every package in dependency order (apps import the packages' dist/)

pnpm dev:api          # API on http://127.0.0.1:3001
pnpm --filter @claude-manager/desktop tauri:dev   # desktop window (starts Vite on :1420)

# or, without the native shell: API + Vite dev server in the browser
pnpm dev
```

> **Windows:** the root `build` and `dev` scripts pass `--filter './packages/*'` / `'./apps/*'` with single quotes, which `cmd.exe` does not strip, so they match no project and silently do nothing. Use `pnpm -r build`, and run `pnpm dev:api` and `pnpm dev:desktop` in two terminals instead of `pnpm dev`.

The desktop client calls `http://127.0.0.1:3001` ([apps/desktop/src/api/client.ts](apps/desktop/src/api/client.ts)).

### Configuring the agent provider

The provider is chosen when the API starts, using environment variables ([apps/api/src/tasks/provider.ts](apps/api/src/tasks/provider.ts), [apps/api/src/settings/config.ts](apps/api/src/settings/config.ts)):

| Variable | Default | Effect |
|---|---|---|
| `AGENT_PROVIDER` | `fake` | `anthropic` uses the Anthropic API. Any other value uses `FakeAgentProvider` |
| `ANTHROPIC_API_KEY` | none | Required when `AGENT_PROVIDER=anthropic`. If it is missing, the API fails at startup |
| `ANTHROPIC_MODEL` | `claude-opus-4-7` | Model passed to the Messages API |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | API bind address (the desktop client expects `127.0.0.1:3001`) |

```bash
# bash
AGENT_PROVIDER=anthropic ANTHROPIC_API_KEY=<your-key> pnpm dev:api
```

```powershell
# PowerShell
$env:AGENT_PROVIDER = "anthropic"; $env:ANTHROPIC_API_KEY = "<your-key>"; pnpm dev:api
```

The Settings screen shows the active provider and model (`GET /settings/public`) and never shows the key. The `/integrations` endpoints (`anthropic`, `openai`, `github`) can store a secret and test it against the provider's API. If no secret is stored, they fall back to `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GITHUB_TOKEN`.

## Testing

Tests use [Vitest](https://vitest.dev). The repository contains **about 130 test cases** (131 `it(...)` blocks across 10 test files), covering the API routes (with Fastify `inject`, temporary Git repos and the fake provider), the provider tester, the Anthropic provider, agent runtime, command runner, file system and git layer.

There is no root `test` script. Build the packages first (tests import workspace packages from their `dist/`), then run:

```bash
pnpm -r build
pnpm -r test                                        # every package that defines "test"
pnpm --filter @claude-manager/api test              # a single package
```

Packages with a `test` script: `api`, `agent-runtime`, `command-runner`, `file-system`, `git-layer`. `core`, `shared` and `desktop` have no tests.

## Project structure

```
apps/
  api/                 # Fastify server: repos, tasks, settings, integrations routes
  desktop/             # Tauri 2 shell (src-tauri/) + React UI (src/)
packages/
  agent-runtime/       # Provider interface, Anthropic + fake providers, runAgent
  command-runner/      # spawn wrapper + command policy
  core/                # Domain types and constants
  file-system/         # Repo-scoped, path-guarded fs + JSON helpers
  git-layer/           # simple-git wrapper returning Result
  shared/              # Result type and shared types
docs/                  # Architecture, agent protocol, Git workflow, coding standards
.claude/commands/      # Claude Code slash commands (plan, implement, review, merge-prep)
```

## Scripts

| Script | Description |
|---|---|
| `pnpm dev` | Start API and Vite dev server in parallel |
| `pnpm dev:api` / `pnpm dev:desktop` | Start one app (`tsx watch` / Vite) |
| `pnpm build` | Build packages, then apps |
| `pnpm build:api` / `pnpm build:desktop` | Build one app |
| `pnpm typecheck` | Type-check every package |
| `pnpm lint` | Run ESLint |
| `pnpm format` / `pnpm format:check` | Format / check formatting with Prettier |

## Development process

The repository is also used to try out a structured workflow for AI coding agents: [CLAUDE.md](CLAUDE.md) and [docs/](docs) define agent roles (planner, builder, reviewer, merger), the `agent/<agent-id>/<task>` branch convention, commit format and a PR review checklist, and [.claude/commands](.claude/commands) contains the matching Claude Code slash commands.

## Stack

TypeScript everywhere, pnpm workspaces, Tauri 2, React 19, Tailwind CSS 3, Vite 6, i18next, Fastify 5, simple-git, Anthropic TypeScript SDK, Vitest, ESLint, Prettier.

## License

MIT — see [LICENSE](LICENSE).
