# AGENTS.md

High-level engineering principles for AI agents working in this repository. For project setup and recorded design contracts, refer to [CONTRIBUTING.md](CONTRIBUTING.md), [docs/architecture.md](docs/architecture.md), and [docs/phase-0-decisions.md](docs/phase-0-decisions.md).

## Rule Writing Style

- **Positive, objective-focused rules:** Express every rule as a clear positive objective so agents understand the desired outcome.
- **Minimal, high-level rules:** Keep rules concise and implementation-agnostic, leaving maximum autonomy for agents to choose the best approach.

## Engineering Principles

- **Distinguishing public-API tests:** For each changed public contract, define at least one input where two plausible implementations produce different observable results, state the expected outcome upfront, and verify it through the public API.
- **Explicit `undefined` defaulting:** Apply default values solely when an option is `undefined` or omitted, and validate every other runtime value including `null`.
- **Single source for shared limits:** Define each shared limit or constant once at its authoritative owner and import it everywhere else.
- **Explicit limit units and overflow contracts:** Name each limit's unit and scope, verify round trips under matching budgets, and document each entry point's overflow behavior.
- **Transport fidelity and normalization:** Preserve detail order and opaque bytes across supported transports, and document plus test any identifier normalization a transport requires.
- **Faithful state preservation:** Preserve absent fields faithfully and keep derived metadata strictly opt-in or faithful to the input across all class hierarchies.
- **Single-copy dependency packaging:** Declare shared runtime-branded or registry packages as peer dependencies and verify single-copy installation via packed-package tests.
- **Branch-accurate documentation:** Keep documentation aligned strictly with the behavior implemented on the current branch.
