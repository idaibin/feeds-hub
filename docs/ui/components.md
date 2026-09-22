# UI Components Architecture

This document defines the repository-owned generic UI component architecture for Feeds Hub.

## Authority and Boundaries

- **Component Root**: `src/components/ui/` is the sole repository directory for generic, project-owned UI components.
- **Single Source of Truth**: The TypeScript and Astro source code inside `src/components/ui/` is the authoritative source for full Props, slot semantics, and DOM structure.
- **Registry Role**: `docs/ui/components.registry.json` is a machine-readable governance registry used by automated validators (`scripts/validate-ui-components.mjs`). It records ownership, status, roles, token bindings, and escape hatches; it intentionally does not duplicate the complete TypeScript Props specification.
- **Dependency Boundary**: UI components are pure presentation/interaction primitives. They must NEVER import domain models, DTOs, database clients, API routes, or page components.
- **Consumer Rules**: Pages (`src/pages/**`) and feature components (`src/components/FeedList.astro`, etc.) must consume interactive and feedback primitives from `src/components/ui/`. They must not craft raw unmanaged `<button>` elements or override component-internal colors, focus rings, borders, or heights.

## Component Catalog

### 1. Button (`src/components/ui/Button.astro`)

- **Import**: `@/components/ui/Button.astro`
- **Category**: Action
- **Semantic Roles**: `action`, `trigger`, `button`
- **Intents**:
  - `primary`: Default blue action button with hover and active states.
  - `danger`: Error/retry action button with red emphasis.
  - `quiet`: Subtle borderless/transparent action button.
- **Sizes**: `sm` (32px compact control height), `md` (40px standard control height).
- **States**: `default`, `hover`, `focus-visible`, `disabled`, `loading` (`aria-busy="true"`).
- **Accessibility**: Rendered as native `<button>` element with standard HTML attribute pass-through, visible keyboard `:focus-visible` outline ring, and semantic `aria-busy` when loading.

### 2. FeedbackState (`src/components/ui/FeedbackState.astro`)

- **Import**: `@/components/ui/FeedbackState.astro`
- **Category**: Feedback
- **Semantic Roles**: `alert`, `status`, `empty`
- **Variants**:
  - `error`: Actionable error container with `role="alert"`, error text styling, and action slot for retry control.
  - `end`: Quiet end-of-list indicator text.
  - `empty`: Dashed or muted container for empty lists or zero search results.
- **Accessibility**: Configurable `role` (defaults to `role="alert"` for error variant, `role="status"` or text paragraph for end variant), with text content accessible to assistive technology.

## Controlled Third-Party Packages

Feeds Hub maintains zero runtime UI component library dependencies (such as AntD, Radix, MUI, Element Plus, TDesign). All components are native repository-owned Astro/HTML primitives. Direct imports of unauthorized UI component libraries are blocked by CI validation.
