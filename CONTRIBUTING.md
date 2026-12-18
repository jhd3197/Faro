# Contributing to Faro

Thanks for helping make Faro better. Bug reports, fixes, translations and new backends are all welcome.

Before you start, please read the [code of conduct](CODE_OF_CONDUCT.md). To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Ways to help

- **Report a bug.** Open an [issue](https://github.com/jhd3197/Faro/issues/new/choose) with your Faro version, OS, backend, and steps to reproduce.
- **Suggest a feature.** Open a feature request and describe the problem you want solved, not only the solution.
- **Ask a question.** Join the [Discord](https://discord.gg/ZKk6tkCQfG).
- **Translate.** The README has Spanish, Portuguese and Chinese versions in [`docs/`](docs/); fixes and new languages are welcome.
- **Write code.** Issues labeled [`good first issue`](https://github.com/jhd3197/Faro/labels/good%20first%20issue) or [`help wanted`](https://github.com/jhd3197/Faro/labels/help%20wanted) are a good place to start. For anything large, open an issue first so we can agree on the approach.

## Set up a development build

Install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS, then from the repository root:

```bash
npm install
npm run tauri dev
```

[`docs/development.md`](docs/development.md) covers the architecture, the CLI, the agent, and the mock UI harness (`npm run dev:mock`) that runs the frontend without Rust or a server.

The code is organized as:

- **`src-tauri/src/`** — the Rust backend. Every backend implements the `RemoteFs` trait in `src-tauri/src/remotefs/`; byte transfer lives in `transfer.rs`.
- **`src/`** — the React + TypeScript frontend. Components call the backend through the typed wrappers in `src/lib/ipc.ts`, and state lives in Zustand stores in `src/stores/`.
- **`packages/`** — shared crates such as the agent protocol.

## Before you open a pull request

Run the checks that CI runs:

```bash
npx tsc --noEmit            # frontend types
npm test                    # unit + UI tests
cd src-tauri && cargo check -p faro && cargo test -p faro
```

`bash scripts/ci-local.sh` runs the whole CI pipeline (including clippy and Linux-only checks) in Docker, if you have it.

"It compiles" is not enough: run the app and try the flow your change touches. A screenshot or short clip in the PR helps a lot for UI changes.

## Pull requests

- **Branch from `dev` and open your PR into `dev`.** `main` is the release branch: every merge into it publishes a release, so only maintainers merge `dev` into `main`.
- Name the branch for the work: `feat/…`, `fix/…`, `docs/…`, `chore/…`.
- Keep PRs focused. One fix or feature per PR is much easier to review.
- **PR titles are plain English**, without conventional-commit prefixes: `Folder sync: exclude patterns`, not `feat(sync): add exclude patterns`.
- Commit subjects are short (about 50 characters), in the imperative mood ("Add X", not "Added X"). Use the body to explain why.
- Link the issue the PR fixes (`Fixes #123`).

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
