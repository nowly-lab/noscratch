# Browser package development

Read ../../AGENTS.md. This directory holds build/test configuration for the retained OpenTabs-derived reusable packages (`packages/browser-shared`, `packages/plugin-sdk`, `tooling/plugin-tools`). It is not authorization to operate a user's live OpenTabs installation or upstream npm packages. Preserve the SDK, runtime browser-tools catalog and their tests.

Use workspace dependencies only. Do not run shared-home extension installers, publishing machinery, upstream setup or lifecycle scripts as a routine check. Checks: `pnpm --filter @dwarf/browser-build type-check` and `pnpm test:browser-packages`.
