# AGENTS.md

Engineering principles for AI agents working in this repository.

## Rule Writing Style

- **Positive, objective-focused rules:** Express every rule as a clear positive objective so agents understand the desired outcome and choose the best implementation approach.

## Engineering & Review Principles

- **Invocation-scoped error identity:** Ensure each operation identifies its own internal control-flow errors strictly per invocation so caller-supplied or re-thrown exceptions from earlier or nested calls always propagate.
- **Strict runtime option defaulting:** Apply default values solely when an option is omitted or unset, routing all other runtime values through strict type and domain validation.
- **Adversarial boundary testing:** Include tests for null or malformed runtime inputs and for callbacks or property getters that throw exceptions captured from earlier or nested calls.
- **Upfront boundary contracts:** Define exact runtime behavior for omitted inputs, null values, and re-entrant callback exceptions in every design specification prior to implementation.
- **Symmetric entry-point enforcement:** Enforce consistent validation, resource limits, and dynamic error reporting across every sibling entry point, adapter, and encode/decode pair.
- **Faithful state preservation:** Preserve absent fields faithfully and keep derived metadata strictly opt-in or faithful to the input, including across subclasses and inheritance hierarchies.
- **Protocol-agnostic adapters:** Support arbitrary identifiers, partial registries, and mixed item orderings while preserving caller data order and structure.
- **Single-copy dependency packaging:** Declare shared runtime-branded or registry packages as peer dependencies and verify single-copy installation through packed-package tests.
- **Branch-accurate documentation:** Keep documentation aligned strictly with the behavior implemented on the current branch.
