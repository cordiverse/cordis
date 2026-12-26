# Contributing to Cordis

Thanks for your interest in contributing! This guide covers getting the repository running locally, the commands used by CI, and the conventions PRs are expected to follow.

## Prerequisites

- **Node.js** — CI runs on Node 26 (`.github/workflows/build.yml`). Other recent versions may work, but Node 26 is what contributions are verified against.
- **Yarn 4** via [Corepack](https://nodejs.org/api/corepack.html) (the version is pinned by the `packageManager` field in `package.json`):

  ```sh
  corepack enable
  ```

## Getting started

```sh
git clone https://github.com/cordiverse/cordis.git
cd cordis
yarn
```

`yarn` installs all workspace packages and runs the `yakumo postinstall` hook. Workspaces under `packages/` (plus `packages/fs/`, `packages/server/`, and `external/`) are linked together locally, so changes in one package are immediately visible to the packages that depend on it.

## Commands

| Command | What it does |
| --- | --- |
| `yarn build` | Builds every package (`yakumo esbuild` followed by `yakumo tsc`). |
| `yarn build core` | Builds a single package (same form CI uses). |
| `yarn test` | Runs the full [Vitest](https://vitest.dev/) suite across all packages. |
| `yarn vitest run packages/core/tests/fiber.spec.ts` | Runs the tests in a single file. |
| `yarn typecheck` | Type-checks every package's tests (`tsc -b` over `packages/**/tests/tsconfig.json`). |
| `yarn lint` | Lints the repository with oxlint. |

Tests live in each package's `tests/` directory as `*.spec.ts` files and run in Vitest's `forks` pool with `tsx` (see `vitest.config.ts`), so they execute directly from TypeScript sources without a prior build.

## Repository layout

- `packages/core` — the `cordis` package itself (fiber, context, services).
- `packages/fs`, `packages/server` — filesystem and server groupings, each containing several packages.
- `external/` — packages not published as part of the core workspaces.
- `docs/` — documentation sources (`guide/` for prose docs). Changes under `docs/` trigger the docs workflow.

## Pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit and PR titles, scoped to the affected package where applicable — e.g. `feat(core): add fiber.settled`, `fix(server-proxy): preserve order of proxied WebSocket messages`, `docs: add essentials effects docs`.
- Keep each PR focused on a single change, and reference the issue it addresses (e.g. `Fixes #123`) when one exists.
- Make sure `yarn lint`, `yarn typecheck`, and the tests for the packages you touched pass before opening the PR; CI (`.github/workflows/build.yml`) runs all three.

## Reporting bugs

Open an issue with a minimal reproduction where possible. Note that some open issues are design questions rather than decided bugs — check the discussion before starting work on large behavioral changes.
