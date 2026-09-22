# UI Governance Adoption and Verification Contract

This document records the acceptance criteria, migration roadmap, boundary exceptions, and verification status for the Feeds Hub UI Components and Design Tokens Governance initiative.

## Acceptance Criteria

| acceptance_id | Scope & Authority | Criteria & Invariants | Verification Method |
| --- | --- | --- | --- |
| `FH-UI-GOV-01` | Authority & Token Unidirectional Flow | `DESIGN.md` is the shared visual authority. Tokens flow strictly: Component → Semantic → Primitive. Semantic tokens contain no raw literals. Component tokens only reference Semantic tokens. Circular references, unknown references, bypass dependencies, and generated CSS/TS drift cause non-zero validation failure. | `node scripts/build-design-tokens.mjs --check-generated` and unit tests in `scripts/design-tokens.test.mjs`. |
| `FH-UI-GOV-02` | Semantic-Only Business Consumption | Authored source (`src/**/*.{astro,css,ts,tsx,js}`) consumes only declared Semantic tokens. Raw hex/rgb/hsl color literals and direct Primitive token consumption in business templates are rejected by automated static scanning. Topic mappings (`--topic-*`) map cleanly to semantic color roles. | `node scripts/build-design-tokens.mjs --check-usage` and negative test suite in `scripts/design-tokens.test.mjs`. |
| `FH-UI-GOV-03` | Repository-Owned Component Adoption | Generic UI controls (`Button.astro`, `FeedbackState.astro`) reside in `src/components/ui/`. `FeedList.astro` consumes these components for loading, failure, retry, and end states. UI components contain zero Feed DTO, database, pagination API, or business routing logic. | Unit tests, component registry validation, and visual regression tests. |
| `FH-UI-GOV-04` | Astro Component Registry & Boundary Gates | `docs/ui/components.registry.json` maintains 1-to-1 parity with `src/components/ui/*.astro`. Astro files are parsed by AST (frontmatter and template scripts), immune to comment false-positives. Restricted third-party imports, UI reverse dependencies, and unmanaged business `<button>` usage are rejected. | `node scripts/validate-ui-components.mjs` and negative test fixtures in `scripts/ui-components.test.mjs`. |
| `FH-UI-GOV-05` | Runtime Visual & Interaction Equivalence | Desktop (1440×900) and Mobile (390×844) pass all states: default list, manual load button, pagination failure, retry failure, and retry success. The immutable baseline manifest records the selected HEAD revision, deterministic source-tree fingerprint, and screenshot hashes; candidate runs verify those hashes before comparison. Viewport screenshots preserve fixed-header rendering; because list pages intentionally hide the footer, each default-state run follows the first real card link and captures the reachable detail-page footer as an independent element screenshot and computed contract, avoiding full-page stitching artifacts. Card count/order and critical computed styles are preserved, critical element bounds match the baseline within 1px, and the load-more control remains centered within 1px. Error and end states are strictly mutually exclusive. Error container uses `role="alert"`. Mobile has zero horizontal scroll or layout overlap. Controls are reachable via real Tab and triggerable with Enter/Space, displaying visible non-zero `:focus-visible` rings. Whole-image RMSE is diagnostic only and cannot independently pass or fail acceptance. | Playwright evidence collection under the versioned evidence root (`baseline`, `pass-1`, `pass-2`), immutable `baseline-manifest.json`, and per-run `metrics.json`. |
| `FH-UI-GOV-06` | Zero Product & Protocol Drift | Feed domain models, pagination JSON endpoints (`/feed-pages/*/*.json`), routes, database queries, authentication guards, and build outputs remain byte/schema identical. All existing 74 unit tests, e2e tests, and Astro check commands pass without regressions. | `npm test`, `npm run check`, `npm run test:e2e`, and `npm run build`. |

## Exceptions and Escapes

| Exception ID | Target Path | Rationale | Guard & Validation |
| --- | --- | --- | --- |
| `EXC-THEME-COLOR` | `src/components/BaseLayout.astro` (`<meta name="theme-color">`) | HTML `<meta>` tag cannot consume CSS variables directly. | Evaluated dynamically from the generated typed tokens asset (`src/styles/generated/tokens.ts`). |
| `EXC-TOPIC-MAPPING` | `src/components/BaseLayout.astro` (`.category-*`) | Category accent palette mapping for topic indicators. | Topic variables must strictly reference generated Semantic Token variables (e.g., `var(--color-primary)`), verified by token usage scanner. |
| `EXC-HEADER-SWITCHER` | `src/components/BaseLayout.astro` (`.topic-switcher`) | Site shell topic dropdown navigation implemented using standard HTML `<details>` and `<summary>`. | Scoped strictly to site header layout; does not duplicate generic action button roles. |

## Third-Party Package Restrictions

All runtime UI component libraries (including `antd`, `@mui/*`, `@radix-ui/*`, `@headlessui/*`, `element-plus`, `tdesign*`) are strictly prohibited from being imported in application source code.
