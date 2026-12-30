# Contributing to Cordis

This document defines the requirements that a contribution to this repository must meet. It covers the scope and prior agreement of a contribution, the development setup and checks, implementation and test expectations, source documentation and writing conventions, and the form of commits and pull requests.

## Scope of a Contribution

A contribution addresses one problem that the project has accepted or that is evidently a defect. The rules below determine whether a change is ready to be implemented and what a pull request may contain.

### Existing Work

- Before starting, search open issues and pull requests for the same problem.
- When an open pull request already addresses the same problem, comment on or review it instead of opening a duplicate pull request.
- When revising an open pull request, push commits to its branch instead of closing it and opening a new one.
- Only open a pull request to replace another open pull request when explicitly superseding it, and state `Supersedes #<number>` in its description together with the specific deficiency of the existing pull request that the replacement resolves.

### Prior Agreement

A change falls into one of two classes:

- **Accepted without prior discussion:**
  - the fix of a defect that the pull request demonstrates with a failing test;
  - a correction of documentation that contradicts the implementation;
  - tests for contracted behavior that no existing test covers.
- **Requires agreement in an issue before implementation:**
  - additions or changes to public APIs, including exported declarations, configuration options and events;
  - behavior changes that are not defect fixes;
  - new dependencies and new packages;
  - refactoring across packages;
  - changes to the build, test and release infrastructure.

Agreement is a statement by a maintainer in the issue that accepts the proposed change. Without that agreement, do not open a pull request for a change in the second class.

### Focus

A pull request contains only the changes that its problem requires. Do not include unrelated refactoring, renaming, reformatting or dependency upgrades, and do not alter public APIs or behavior contracts incidentally in a defect fix. Changes to `yarn.lock` are committed together with the manifest changes that cause them.

## Development

The repository is a Yarn workspace monorepo built with [yakumo](https://github.com/cordiverse/yakumo). The following files are authoritative for the development environment and CI checks:

- `package.json` pins the Yarn release in `packageManager`, lists the workspaces and defines the scripts;
- `yakumo.yml` defines package aliases (such as `core`, `fs`, `server-*`) for running build and test commands on a subset of packages;
- `.github/workflows/build.yml` defines the lint, build, typecheck and test jobs and the Node.js versions they run on;
- `.github/workflows/api-catalog.yml` runs [`api-catalog`](https://github.com/cordiverse/api-catalog) API checks on pull requests;
- `.github/workflows/docs.yml` runs documentation and Twoslash checks on `docs/`.

Yarn is provided by Corepack. After cloning, run `corepack enable` and `yarn` in the repository root. Each package resides in a workspace under `packages/`, with its source in `src/` and its tests in `tests/`.

A pull request must pass the checks that CI runs:

- `yarn lint`;
- `yarn build core`, followed by `yarn build` and `yarn typecheck`;
- `yarn test`;
- `yarn api-catalog check`.

During iteration, `yarn build <target>` and `yarn test <target>` accept package names or aliases from `yakumo.yml` (such as `yarn test core`).

## Implementation

Changes must follow the contract of the affected API rather than working around symptoms or silencing checks.

- Identify the contract before changing code. A reproduction establishes what happens; the contract determines whether the implementation must handle the case or the caller must avoid it. Do not add defensive fallbacks or compatibility handling for callers that violate a documented precondition.
- When a defect or an edge case reported in review stems from a design assumption, revise the design instead of adding case-specific conditions. A sequence of fixes in which each fix introduces the next edge case indicates a design cause.
- Do not suppress lint, TypeScript or `api-catalog` diagnostics (such as `oxlint-disable`, `@ts-ignore`, `@ts-expect-error`, or `// api-catalog: allow(...)`) solely to make checks pass. When a suppression is genuinely required, state the reason in an inline comment or in the pull request description.

## Tests

A test asserts contracted behavior. Its assertion states that a violation is an error, so a test that pins an incidental detail misleads the next author about what must be preserved.

- Assert the contracted behavior, not merely what the current code does. Do not pin implementation details or design consequences that are not part of the contract.
- When several outcomes are acceptable, do not assert which one occurs. A test with nothing left to assert is removed.
- Do not add a test that duplicates another one at a slower or less direct level, such as an end-to-end test of a behavior already covered through a programmatic API.
- A defect fix includes a regression test that fails without the fix.
- When a change breaks an existing test, determine whether the failing assertion reflects the contract before adapting the implementation to it. When the test pins an uncontracted detail or a behavior that the change supersedes, update or remove the test and state the reason in the pull request description.

Runtime tests are `*.spec.ts` files and type tests are `*.types.ts` files (checked by `yarn typecheck`) in the `tests/` directory of the package they cover.

## Source Documentation

Public APIs carry JSDoc annotations checked by [`api-catalog`](https://github.com/cordiverse/api-catalog). Required and exempt declarations, stability and deprecation tags (`@experimental`, `@deprecated`, `@internal`), tag syntax, `@dispatch`, and export and signature rules are defined in the [`api-catalog` rules](https://github.com/cordiverse/api-catalog#api-check-rules). The rules below cover Cordis-specific authoring conventions that static checks do not enforce.

- Write JSDoc in English, following [Writing](#writing) and Cordis terminology: `realm` for isolation realms, `instantiate` and `instantiation` for component fibers, `lifecycle state` and `settled` for fiber states, `revert` for undoing effects, and `service` for runtime `Service` APIs.
- State the responsibility of the declaration together with its caller-visible contracts (usage constraints, preconditions, side effects and error behavior), omitting contracts already expressed by the TypeScript signature. Document a shared precondition once, on the primitive that owns it, instead of repeating it on every higher-level API built on that primitive. Keep implementation details and internal rationale in `//` comments inside the function body.
- Do not reference `internal/*` events from the JSDoc of other APIs, except `internal/update`. Document internal events on their own `Events` declarations.
- Include `@param` and `@returns` only when a parameter or return value carries non-obvious semantics, defaults, constraints or distinct return cases, formatted as `@param name - description`. For overloaded signatures with distinct semantics or calling forms, write a self-contained JSDoc on each public overload rather than referring to another overload.
- For mixed-in service members, inherit JSDoc through `Pick` where possible. When a member is redeclared on `Context` with a more specific signature, place the authoritative JSDoc on `Context` and link to it from the service class with `@see Context.<member>`, adding notes only for parameters or behaviors specific to the service method.
- Make a non-public member of a public class `private` when it serves only its own class (even if another class of the same package reads it through bracket notation), and `@internal` when it exists for other classes or modules of the same package. Because TypeScript builds with `stripInternal: true`, declarations consumed by other packages in the monorepo must remain public.

## Writing

These rules apply to documentation under `docs/`, Markdown files, JSDoc, source comments and pull request descriptions.

- Write in an objective, concise academic style. Avoid colloquial expressions and rhetorical metaphors; use a metaphor only when the word already has an established conventional meaning.
- Define objects, conditions and behaviors with precise affirmative statements, and ensure that every pronoun has a single unambiguous antecedent (repeat the noun when ambiguous).
- Order content from general to specific at every level: a page's opening paragraph summarizes its `h2` sections, each `h2` opening paragraph summarizes its subsections or paragraphs, and each heading covers all and only the content beneath it.
- When contrasting multiple cases, open with the shared dimension before presenting each case. Present distinct cases, values, conditions or outcomes as a structured list or a compact inline enumeration rather than long prose.
- Keep documentation self-contained in reading order so a passage does not depend on later sections or pages. Prefer standard terms over project jargon when standard terms suffice, and omit boilerplate wrappers from focused code examples.
- Write for a reader who has not seen the discussion that produced the text: describe the result rather than the course of the work, and omit defensive statements about alternatives or limitations that the text has not otherwise introduced.

## Commits and Pull Requests

Pull requests are merged by squashing, so the title of a pull request becomes the message of its commit.

### Title

The title has the form `scope: description`. It names the affected area and the change, without a type prefix (such as `feat` or `fix`) or compatibility marker (such as `!`).

- `scope` identifies a single affected area:
  - the name of the affected package without the `@cordisjs/` prefix, such as `http` or `server-proxy` (the packages `cordis` and `create-cordis` use `core` and `create`);
  - `docs` for changes to documentation under `docs/` or repository Markdown files such as `README.md` and `CONTRIBUTING.md` (source comments and JSDoc use the scope of their package);
  - `infra` for changes to CI, build and test scripts, workspace configuration, and package publishing settings.
- A change that spans multiple areas, such as a change across packages, omits the prefix and the colon.
- `description` starts with a lowercase verb in the imperative mood.
- On merge, ` (#<number>)` is appended to the title. The title, including this suffix, does not exceed 72 characters.

```text
core: separate fiber liveness from disposal
server-proxy: preserve order of proxied WebSocket messages
docs: document fiber lifecycle states
infra: run api-catalog check on pull requests
deprecate event methods on `Context`
```

### Description

- Open with what the pull request changes, not with the problem that started the work.
- Reference the issues it fixes and the pull requests it supersedes, such as `Fixes #123` and `Supersedes #456`.
- Show a changed API or behavior through a concise example. For API or behavior changes that affect existing callers, state what changed and how callers adapt.
- Omit information already visible from the diff or reported by CI, such as file-by-file change summaries, test case listings or verification checklists.
- State only facts that have been directly verified on the final commit of the pull request.

## License

Contributions are licensed under the [MIT License](LICENSE) of this repository.
