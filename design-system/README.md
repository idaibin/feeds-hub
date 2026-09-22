# Feeds Hub Design Tokens

This directory contains the machine-readable design token sources for Feeds Hub.

## Authority and Pipeline

- **Visual Authority**: [`DESIGN.md`](../../DESIGN.md) at the repository root owns all shared visual semantics.
- **Token Sources**:
  - `tokens/primitive.tokens.json`: Raw physical values (hex colors, rgba values, sizes, radius, typography, shadows).
  - `tokens/semantic.tokens.json`: Semantic role bindings referencing primitive tokens.
  - `tokens/component.tokens.json`: Component-scoped bindings (Button, FeedbackState) referencing semantic tokens.
- **Generated Outputs**:
  - `src/styles/generated/tokens.css`: Deterministically generated CSS custom properties (`:root`). **Do not edit manually.**
  - `src/styles/generated/tokens.ts`: Deterministically generated typed token constants for runtime/meta access. **Do not edit manually.**
- **Generator & Verification Scripts**:
  - `scripts/build-design-tokens.mjs`: Resolves the token dependency graph (rejects unknown references, circular dependencies, level bypasses) and builds `tokens.css` / `tokens.ts`.
  - `scripts/design-tokens.test.mjs`: Unit test suite verifying resolution, error guards, drift detection, and negative fixtures.
  - `scripts/build-design-tokens.mjs --check-generated`: CI drift gate verifying generated outputs match token sources byte-for-byte.
  - `scripts/build-design-tokens.mjs --check-usage`: Scans authored sources (`src/**/*.{astro,css,ts,tsx,js}`) to reject undeclared variables, direct primitive usage, component token misuse, and hardcoded colors.

## Commands

```bash
# Validate token sources without writing to disk
node scripts/build-design-tokens.mjs --validate

# Build generated tokens.css and tokens.ts
node scripts/build-design-tokens.mjs

# Check for drift between token sources and generated assets (CI gate)
node scripts/build-design-tokens.mjs --check-generated

# Check token-layer usage in authored code (CI gate)
node scripts/build-design-tokens.mjs --check-usage

# Run token pipeline tests
npx tsx scripts/design-tokens.test.mjs
```
