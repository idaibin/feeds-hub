#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');

const TOKEN_PATHS = {
  primitive: resolve(ROOT_DIR, 'design-system/tokens/primitive.tokens.json'),
  semantic: resolve(ROOT_DIR, 'design-system/tokens/semantic.tokens.json'),
  component: resolve(ROOT_DIR, 'design-system/tokens/component.tokens.json'),
};

const OUTPUT_PATHS = {
  css: resolve(ROOT_DIR, 'src/styles/generated/tokens.css'),
  ts: resolve(ROOT_DIR, 'src/styles/generated/tokens.ts'),
};

/**
 * Flattens a nested object into dot-notated key-value pairs.
 */
export function flattenTokens(obj, prefix = '') {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith('$')) continue;
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenTokens(value, nextKey));
    } else {
      result[nextKey] = String(value);
    }
  }
  return result;
}

function tokenCssName(layer, key) {
  return `--${layer === 'component' ? 'cmp-' : ''}${key.replace(/\./g, '-')}`;
}

function assertUniqueTokenCssNames({ semantic, component }) {
  const owners = new Map();
  for (const [layer, tokens] of Object.entries({ semantic, component })) {
    for (const key of Object.keys(tokens)) {
      const name = tokenCssName(layer, key);
      const owner = `${layer}.${key}`;
      if (owners.has(name)) throw new Error(`Duplicate generated CSS token "${name}" from "${owners.get(name)}" and "${owner}"`);
      owners.set(name, owner);
    }
  }
}

/**
 * Parses and resolves token dependency graph.
 * Enforces:
 * - Primitive contains only raw literals.
 * - Semantic references only Primitive or other Semantic tokens (no cycles, no literals).
 * - Component references only Semantic tokens (no direct Primitive bypass).
 */
export function resolveTokens({ primitiveRaw, semanticRaw, componentRaw }) {
  const primitiveMap = flattenTokens(primitiveRaw.primitive || primitiveRaw);
  const semanticMap = flattenTokens(semanticRaw.semantic || semanticRaw);
  const componentMap = flattenTokens(componentRaw.component || componentRaw);

  const errors = [];

  // 1. Validate primitive map has no token references
  for (const [key, val] of Object.entries(primitiveMap)) {
    if (val.includes('{') || val.includes('}')) {
      errors.push(`Primitive token "${key}" must contain only raw literals, got reference "${val}"`);
    }
  }

  // Helper to resolve reference
  const resolveRef = (tokenPath, contextKey, visited = new Set()) => {
    if (visited.has(tokenPath)) {
      throw new Error(`Circular token reference detected: ${[...visited, tokenPath].join(' -> ')}`);
    }
    visited.add(tokenPath);

    let rawVal;
    if (tokenPath.startsWith('primitive.')) {
      const subKey = tokenPath.slice('primitive.'.length);
      if (!(subKey in primitiveMap)) {
        throw new Error(`Unknown primitive token reference "${tokenPath}" in "${contextKey}"`);
      }
      return primitiveMap[subKey];
    } else if (tokenPath.startsWith('semantic.')) {
      const subKey = tokenPath.slice('semantic.'.length);
      if (!(subKey in semanticMap)) {
        throw new Error(`Unknown semantic token reference "${tokenPath}" in "${contextKey}"`);
      }
      rawVal = semanticMap[subKey];
    } else {
      throw new Error(`Invalid token reference prefix "${tokenPath}" in "${contextKey}"`);
    }

    const refRegex = /\{([^}]+)\}/g;
    let match;
    let resolved = rawVal;

    while ((match = refRegex.exec(rawVal)) !== null) {
      const targetRef = match[1];
      const targetVal = resolveRef(targetRef, contextKey, new Set(visited));
      resolved = resolved.replace(match[0], targetVal);
    }

    return resolved;
  };

  // 2. Validate and resolve semantic tokens (no raw literals allowed)
  const resolvedSemantic = {};
  for (const [key, val] of Object.entries(semanticMap)) {
    try {
      if (!val.includes('{')) {
        errors.push(`Semantic token "${key}" must reference a primitive token, got literal "${val}"`);
      }
      resolvedSemantic[key] = resolveRef(`semantic.${key}`, `semantic.${key}`, new Set());
    } catch (err) {
      errors.push(err.message);
    }
  }

  // 3. Validate and resolve component tokens
  const resolvedComponent = {};
  for (const [key, val] of Object.entries(componentMap)) {
    try {
      const targetRef = /^\{([^{}]+)\}$/u.exec(val.trim())?.[1].trim();
      if (targetRef?.startsWith('primitive.')) {
        throw new Error(`Component token "${key}" illegally bypasses Semantic layer to reference "${targetRef}"`);
      }
      if (!targetRef?.startsWith('semantic.')) {
        throw new Error(`Component token "${key}" must use a single semantic token reference, got "${val}"`);
      }
      resolvedComponent[key] = resolveRef(targetRef, `component.${key}`, new Set());
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (errors.length > 0) {
    const err = new Error(`Token validation failed with ${errors.length} error(s):\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    err.errors = errors;
    throw err;
  }

  assertUniqueTokenCssNames({ semantic: resolvedSemantic, component: resolvedComponent });

  return {
    primitive: primitiveMap,
    semantic: resolvedSemantic,
    component: resolvedComponent,
  };
}

/**
 * Formats token maps into standard CSS variables.
 * Enforces NO self-referencing variable declarations (e.g. --var: var(--var)).
 */
export function generateCss({ semantic, component }) {
  assertUniqueTokenCssNames({ semantic, component });
  const lines = [
    '/* Auto-generated by scripts/build-design-tokens.mjs. Do not edit manually. */',
    ':root {',
  ];

  // Semantic tokens
  const generatedVarNames = new Set();
  for (const [key, val] of Object.entries(semantic).sort(([a], [b]) => a.localeCompare(b))) {
    const varName = tokenCssName('semantic', key);
    lines.push(`  ${varName}: ${val};`);
    generatedVarNames.add(varName);
  }

  // Component tokens
  lines.push('');
  lines.push('  /* Component Tokens */');
  for (const [key, val] of Object.entries(component).sort(([a], [b]) => a.localeCompare(b))) {
    const varName = tokenCssName('component', key);
    lines.push(`  ${varName}: ${val};`);
    generatedVarNames.add(varName);
  }

  // Aliases for Feeds Hub site compatibility (ONLY distinct names, NO self-references)
  lines.push('');
  lines.push('  /* Compatibility Aliases (Map legacy short names to primary semantic tokens) */');
  const rawAliases = [
    ['--bg', 'var(--color-bg)'],
    ['--panel', 'var(--color-panel)'],
    ['--surface', 'var(--color-surface)'],
    ['--surface-2', 'var(--color-surface-muted)'],
    ['--surface-3', 'var(--color-surface-subtle)'],
    ['--text', 'var(--color-text)'],
    ['--muted', 'var(--color-text-muted)'],
    ['--muted-strong', 'var(--color-text-strong)'],
    ['--border', 'var(--color-border)'],
    ['--border-subtle', 'var(--color-border-subtle)'],
    ['--border-strong', 'var(--color-border-strong)'],
    ['--border-primary', 'var(--color-border-primary)'],
    ['--border-primary-hover', 'var(--color-border-primary-hover)'],
    ['--border-error', 'var(--color-border-error)'],
    ['--border-error-hover', 'var(--color-border-error-hover)'],
    ['--focus-ring', 'var(--color-focus-ring)'],
    ['--focus-ring-alpha', 'var(--color-focus-ring-alpha)'],
    ['--primary', 'var(--color-primary)'],
    ['--primary-hover', 'var(--color-primary-hover)'],
    ['--primary-strong', 'var(--color-primary-strong)'],
    ['--signal', 'var(--color-signal)'],
    ['--signal-soft', 'var(--color-signal-soft)'],
    ['--error', 'var(--color-error)'],
    ['--error-strong', 'var(--color-error-strong)'],
    ['--amber', 'var(--color-amber)'],
    ['--feed-card-min-width', '480px'],
    ['--feed-card-gap', 'var(--spacing-desktop-card-gap)'],
    ['--feed-card-row-gap', 'var(--spacing-desktop-card-gap)'],
    ['--content-max-width', '960px'],
    ['--header-height', 'var(--spacing-header-height-desktop)'],
    ['--mono', 'var(--typography-font-mono)'],
    ['font-family', 'var(--typography-font-sans)'],
  ];

  for (const [aliasName, aliasVal] of rawAliases) {
    if (aliasVal === `var(${aliasName})`) {
      throw new Error(`Self-referencing CSS alias detected: "${aliasName}: ${aliasVal}"`);
    }
    // Only output if the alias name itself was not already directly declared as a primary token
    if (!generatedVarNames.has(aliasName)) {
      lines.push(`  ${aliasName}: ${aliasVal};`);
    }
  }

  lines.push('}');
  lines.push('');

  const output = lines.join('\n');

  // Strict self-reference check across whole generated css
  const selfRefRegex = /^\s*(--[a-zA-Z0-9-_]+):\s*var\(\1\)\s*;/m;
  if (selfRefRegex.test(output)) {
    throw new Error(`Generated CSS contains self-referencing variable!`);
  }

  return output;
}

/**
 * Generates TypeScript token constants.
 */
export function generateTs({ semantic, component }) {
  return [
    '/* Auto-generated by scripts/build-design-tokens.mjs. Do not edit manually. */',
    'export const THEME_COLOR = ' + JSON.stringify(semantic['color.primary'] || '#0569ed') + ';',
    '',
    'export const SEMANTIC_TOKENS = ' + JSON.stringify(semantic, null, 2) + ' as const;',
    '',
    'export const COMPONENT_TOKENS = ' + JSON.stringify(component, null, 2) + ' as const;',
    '',
  ].join('\n');
}

/**
 * Checks for drift between token sources and generated assets.
 */
export function checkGeneratedDrift() {
  const primitiveRaw = JSON.parse(readFileSync(TOKEN_PATHS.primitive, 'utf-8'));
  const semanticRaw = JSON.parse(readFileSync(TOKEN_PATHS.semantic, 'utf-8'));
  const componentRaw = JSON.parse(readFileSync(TOKEN_PATHS.component, 'utf-8'));

  const resolved = resolveTokens({ primitiveRaw, semanticRaw, componentRaw });
  const expectedCss = generateCss(resolved);
  const expectedTs = generateTs(resolved);

  const existingCss = existsSync(OUTPUT_PATHS.css) ? readFileSync(OUTPUT_PATHS.css, 'utf-8') : '';
  const existingTs = existsSync(OUTPUT_PATHS.ts) ? readFileSync(OUTPUT_PATHS.ts, 'utf-8') : '';

  const mismatches = [];
  if (existingCss !== expectedCss) {
    mismatches.push(`Generated CSS file "${OUTPUT_PATHS.css}" is drifted or outdated.`);
  }
  if (existingTs !== expectedTs) {
    mismatches.push(`Generated TS file "${OUTPUT_PATHS.ts}" is drifted or outdated.`);
  }

  if (mismatches.length > 0) {
    throw new Error(`Token drift check failed:\n${mismatches.map((m) => `  - ${m}`).join('\n')}\nRun "node scripts/build-design-tokens.mjs" to regenerate.`);
  }

  return true;
}

/**
 * Recursively scans files in directory matching extensions.
 */
function collectFiles(dir, extensions, excludes = ['node_modules', '.git', '.astro', 'dist', 'generated', '.codex']) {
  const results = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludes.includes(entry.name)) continue;
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, extensions, excludes));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Scans authored files in src/ for token governance rules:
 * 1. Rejects undeclared CSS variables (must be declared in generated tokens or allowed system vars).
 * 2. Rejects direct Primitive token consumption in business code.
 * 3. Rejects component tokens consumed outside their owner component.
 * 4. Rejects hardcoded colors (#..., rgb..., rgba..., hsl..., hsla...) in business templates, unless registered exceptions.
 * 5. Rejects authored CSS custom properties that reference themselves.
 */
export function checkTokenUsage(srcDir = resolve(ROOT_DIR, 'src')) {
  const primitiveRaw = JSON.parse(readFileSync(TOKEN_PATHS.primitive, 'utf-8'));
  const semanticRaw = JSON.parse(readFileSync(TOKEN_PATHS.semantic, 'utf-8'));
  const componentRaw = JSON.parse(readFileSync(TOKEN_PATHS.component, 'utf-8'));
  const resolved = resolveTokens({ primitiveRaw, semanticRaw, componentRaw });

  const declaredVars = new Set();
  for (const key of Object.keys(resolved.semantic)) {
    declaredVars.add(tokenCssName('semantic', key));
  }
  for (const key of Object.keys(resolved.component)) {
    declaredVars.add(tokenCssName('component', key));
  }

  // Add allowed compatibility & layout variables
  const ALLOWED_VARS = new Set([
    ...declaredVars,
    '--bg', '--panel', '--surface', '--surface-2', '--surface-3', '--text', '--muted', '--muted-strong',
    '--border', '--border-subtle', '--border-strong', '--border-primary', '--border-primary-hover',
    '--border-error', '--border-error-hover', '--focus-ring', '--focus-ring-alpha',
    '--primary', '--primary-hover', '--primary-strong',
    '--signal', '--signal-soft', '--error', '--error-strong', '--amber',
    '--feed-card-min-width', '--feed-card-gap', '--feed-card-row-gap', '--content-max-width',
    '--header-height', '--mono',
    '--topic-accent', '--topic-bg', '--topic-border', '--accent',
    '--font-sans', '--font-mono',
    '--color-feed-bg', '--color-feed-text', '--color-feed-muted', '--color-feed-primary',
    '--color-feed-primary-strong', '--color-feed-signal', '--color-feed-error', '--color-feed-error-strong',
  ]);

  const files = collectFiles(srcDir, ['.astro', '.css', '.ts', '.tsx', '.js']);
  const violations = [];

  // Comprehensive color literal regex: hex, rgb, rgba, hsl, hsla, hwb
  const COLOR_LITERAL_REGEX = /(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)|hwb\([^)]+\))/g;

  for (const file of files) {
    const relPath = relative(ROOT_DIR, file);
    if (relPath.includes('src/styles/generated/')) continue;
    const content = readFileSync(file, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNum = i + 1;

      // Skip lines in script / frontmatter that are import statements or pure comments
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
        continue;
      }

      const customPropertyMatch = line.match(/(--[a-zA-Z0-9-_]+)\s*:\s*var\(\s*(--[a-zA-Z0-9-_]+)/);
      if (customPropertyMatch && customPropertyMatch[1] === customPropertyMatch[2]) {
        violations.push(`${relPath}:${lineNum} Self-referencing CSS custom property prohibited: "${customPropertyMatch[1]}"`);
      }

      // Check for raw color literals
      const colorMatches = line.match(COLOR_LITERAL_REGEX);
      if (colorMatches) {
        // Exclude allowed registered exceptions
        const isException = line.includes('THEME_COLOR')
          || line.includes('theme-color')
          || line.includes('token-exception');
        if (!isException) {
          violations.push(`${relPath}:${lineNum} Hardcoded color literal found: "${colorMatches.join(', ')}"`);
        }
      }

      // Check for undeclared CSS variables or primitive direct consumption
      const varMatches = line.matchAll(/var\((--[a-zA-Z0-9-_]+)/g);
      for (const m of varMatches) {
        const varName = m[1];
        if (varName.startsWith('--primitive-')) {
          violations.push(`${relPath}:${lineNum} Direct primitive token usage prohibited: "${varName}"`);
        } else if (varName.startsWith('--cmp-button-') && !relPath.includes('Button.astro')) {
          violations.push(`${relPath}:${lineNum} Component token "${varName}" used outside Button.astro`);
        } else if (varName.startsWith('--cmp-feedback-') && !relPath.includes('FeedbackState.astro')) {
          violations.push(`${relPath}:${lineNum} Component token "${varName}" used outside FeedbackState.astro`);
        } else if (!ALLOWED_VARS.has(varName)) {
          violations.push(`${relPath}:${lineNum} Undeclared CSS custom property: "${varName}"`);
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`Token usage check failed with ${violations.length} violation(s):\n${violations.map((v) => `  - ${v}`).join('\n')}`);
  }

  return true;
}

// CLI execution
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--validate')) {
      const primitiveRaw = JSON.parse(readFileSync(TOKEN_PATHS.primitive, 'utf-8'));
      const semanticRaw = JSON.parse(readFileSync(TOKEN_PATHS.semantic, 'utf-8'));
      const componentRaw = JSON.parse(readFileSync(TOKEN_PATHS.component, 'utf-8'));
      resolveTokens({ primitiveRaw, semanticRaw, componentRaw });
      console.log('✓ Token validation successful (0 errors).');
    } else if (args.includes('--check-generated')) {
      checkGeneratedDrift();
      console.log('✓ Generated token assets are up to date with token sources.');
    } else if (args.includes('--check-usage')) {
      checkTokenUsage();
      console.log('✓ Authored sources comply with Token usage rules.');
    } else {
      // Build mode
      const primitiveRaw = JSON.parse(readFileSync(TOKEN_PATHS.primitive, 'utf-8'));
      const semanticRaw = JSON.parse(readFileSync(TOKEN_PATHS.semantic, 'utf-8'));
      const componentRaw = JSON.parse(readFileSync(TOKEN_PATHS.component, 'utf-8'));
      const resolved = resolveTokens({ primitiveRaw, semanticRaw, componentRaw });

      const css = generateCss(resolved);
      const ts = generateTs(resolved);

      mkdirSync(dirname(OUTPUT_PATHS.css), { recursive: true });
      writeFileSync(OUTPUT_PATHS.css, css, 'utf-8');
      writeFileSync(OUTPUT_PATHS.ts, ts, 'utf-8');
      console.log(`✓ Built tokens:\n  - ${OUTPUT_PATHS.css}\n  - ${OUTPUT_PATHS.ts}`);
    }
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
