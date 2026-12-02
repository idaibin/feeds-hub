import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveTokens,
  generateCss,
  checkGeneratedDrift,
  checkTokenUsage,
} from './build-design-tokens.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');

const validPrimitive = {
  primitive: {
    color: {
      blue: { 500: '#0569ed' },
      slate: { 50: '#f8fafc', 900: '#0f172a' },
      transparent: 'transparent',
    },
    radius: { sm: '4px', md: '7px', card: '8px' },
    spacing: { 4: '4px', 8: '8px', 32: '32px' },
    typography: {
      sans: 'system-ui, sans-serif',
      mono: 'monospace',
    },
    shadow: { card: '0 4px 6px rgba(0,0,0,0.1)' },
  },
};

const validSemantic = {
  semantic: {
    color: {
      primary: '{primitive.color.blue.500}',
      bg: '{primitive.color.slate.50}',
      text: '{primitive.color.slate.900}',
      none: '{primitive.color.transparent}',
    },
    radius: { control: '{primitive.radius.md}', card: '{primitive.radius.card}' },
    spacing: { control_height_sm: '{primitive.spacing.32}' },
    typography: { 'font-sans': '{primitive.typography.sans}', 'font-mono': '{primitive.typography.mono}' },
    shadow: { card: '{primitive.shadow.card}' },
  },
};

const validComponent = {
  component: {
    button: {
      primary: {
        bg: '{semantic.color.bg}',
        text: '{semantic.color.primary}',
      },
      radius: '{semantic.radius.control}',
    },
    feedback: {
      error: {
        text: '{semantic.color.primary}',
      },
    },
  },
};

test('FH-UI-GOV-01: valid token graph resolves successfully', () => {
  const resolved = resolveTokens({
    primitiveRaw: validPrimitive,
    semanticRaw: validSemantic,
    componentRaw: validComponent,
  });

  assert.equal(resolved.semantic['color.primary'], '#0569ed');
  assert.equal(resolved.semantic['color.bg'], '#f8fafc');
  assert.equal(resolved.component['button.primary.bg'], '#f8fafc');
  assert.equal(resolved.component['button.primary.text'], '#0569ed');
});

test('FH-UI-GOV-01: rejects unknown token references', () => {
  const invalidSemantic = {
    semantic: {
      color: {
        primary: '{primitive.color.unknown.999}',
      },
    },
  };

  assert.throws(
    () => resolveTokens({
      primitiveRaw: validPrimitive,
      semanticRaw: invalidSemantic,
      componentRaw: validComponent,
    }),
    /Unknown primitive token reference "primitive\.color\.unknown\.999"/,
  );
});

test('FH-UI-GOV-01: rejects circular token references in semantic layer', () => {
  const circularSemantic = {
    semantic: {
      color: {
        a: '{semantic.color.b}',
        b: '{semantic.color.a}',
      },
    },
  };

  assert.throws(
    () => resolveTokens({
      primitiveRaw: validPrimitive,
      semanticRaw: circularSemantic,
      componentRaw: validComponent,
    }),
    /Circular token reference detected/,
  );
});

test('FH-UI-GOV-01: rejects raw color literals and raw keywords in semantic layer', () => {
  const literalSemantic = {
    semantic: {
      color: {
        primary: '#ff0000', // Illegal raw literal in semantic layer
      },
    },
  };

  assert.throws(
    () => resolveTokens({
      primitiveRaw: validPrimitive,
      semanticRaw: literalSemantic,
      componentRaw: validComponent,
    }),
    /Semantic token "color\.primary" must reference a primitive token, got literal "#ff0000"/,
  );

  const rawTransparentSemantic = {
    semantic: {
      color: {
        none: 'transparent', // Illegal! Must reference {primitive.color.transparent}
      },
    },
  };

  assert.throws(
    () => resolveTokens({
      primitiveRaw: validPrimitive,
      semanticRaw: rawTransparentSemantic,
      componentRaw: validComponent,
    }),
    /Semantic token "color\.none" must reference a primitive token, got literal "transparent"/,
  );
});

test('FH-UI-GOV-01: rejects Component -> Primitive level bypass', () => {
  const bypassComponent = {
    component: {
      button: {
        primary: {
          bg: '{primitive.color.blue.500}', // Illegal bypass! Must reference semantic.*
        },
      },
    },
  };

  assert.throws(
    () => resolveTokens({
      primitiveRaw: validPrimitive,
      semanticRaw: validSemantic,
      componentRaw: bypassComponent,
    }),
    /Component token "button\.primary\.bg" illegally bypasses Semantic layer to reference "primitive\.color\.blue\.500"/,
  );
});

test('FH-UI-GOV-01: generated CSS contains no self-referencing variable aliases', () => {
  const resolved = resolveTokens({
    primitiveRaw: validPrimitive,
    semanticRaw: validSemantic,
    componentRaw: validComponent,
  });

  const css = generateCss(resolved);
  assert.match(css, /--radius-card:\s*8px;/);
  assert.ok(!css.includes('--radius-card: var(--radius-card);'));
  assert.ok(!css.includes('--shadow-card: var(--shadow-card);'));
  assert.ok(!/^\s*(--[a-zA-Z0-9-_]+):\s*var\(\1\)\s*;/m.test(css));
});

test('FH-UI-GOV-01: detects generated CSS/TS drift when file is modified', () => {
  const cssPath = resolve(ROOT_DIR, 'src/styles/generated/tokens.css');
  const originalCss = readFileSync(cssPath, 'utf-8');

  try {
    writeFileSync(cssPath, originalCss + '\n/* DRIFT COMMENT */', 'utf-8');
    assert.throws(() => checkGeneratedDrift(), /Token drift check failed/);
  } finally {
    writeFileSync(cssPath, originalCss, 'utf-8');
  }
});

test('FH-UI-GOV-02: token usage scanner rejects hardcoded color literals (hex, rgb, rgba, hsl)', () => {
  const tmpDir = resolve(ROOT_DIR, 'src/__tmp_negative_fixture__');
  mkdirSync(tmpDir, { recursive: true });

  try {
    // 1. Hex
    writeFileSync(resolve(tmpDir, 'Hex.astro'), `<style>.c { color: #123456; }</style>`, 'utf-8');
    assert.throws(() => checkTokenUsage(tmpDir), /Hardcoded color literal found: "#123456"/);

    // 2. Rgba
    writeFileSync(resolve(tmpDir, 'Hex.astro'), `<style>.c { color: rgba(15, 23, 42, 0.5); }</style>`, 'utf-8');
    assert.throws(() => checkTokenUsage(tmpDir), /Hardcoded color literal found: "rgba\(15, 23, 42, 0\.5\)"/);

    // 3. Hsl
    writeFileSync(resolve(tmpDir, 'Hex.astro'), `<style>.c { color: hsl(210, 100%, 50%); }</style>`, 'utf-8');
    assert.throws(() => checkTokenUsage(tmpDir), /Hardcoded color literal found: "hsl\(210, 100%, 50%\)"/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-02: token usage scanner rejects direct primitive consumption', () => {
  const tmpDir = resolve(ROOT_DIR, 'src/__tmp_negative_fixture__');
  mkdirSync(tmpDir, { recursive: true });
  const fixturePath = resolve(tmpDir, 'PrimitiveUsage.astro');

  try {
    writeFileSync(
      fixturePath,
      `<div style="color: var(--primitive-color-blue-500)">Test</div>`,
      'utf-8',
    );
    assert.throws(() => checkTokenUsage(tmpDir), /Direct primitive token usage prohibited/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-02: token usage scanner rejects undeclared CSS variable', () => {
  const tmpDir = resolve(ROOT_DIR, 'src/__tmp_negative_fixture__');
  mkdirSync(tmpDir, { recursive: true });
  const fixturePath = resolve(tmpDir, 'UndeclaredVar.astro');

  try {
    writeFileSync(
      fixturePath,
      `<div style="color: var(--some-random-unknown-var)">Test</div>`,
      'utf-8',
    );
    assert.throws(() => checkTokenUsage(tmpDir), /Undeclared CSS custom property: "--some-random-unknown-var"/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-01: token usage scanner rejects authored CSS self-references', () => {
  const tmpDir = resolve(ROOT_DIR, 'src/__tmp_negative_fixture__');
  mkdirSync(tmpDir, { recursive: true });
  const fixturePath = resolve(tmpDir, 'SelfReference.astro');

  try {
    writeFileSync(
      fixturePath,
      `<style>:root { --shadow-card: var(--shadow-card); }</style>`,
      'utf-8',
    );
    assert.throws(
      () => checkTokenUsage(tmpDir),
      /Self-referencing CSS custom property prohibited: "--shadow-card"/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-02: token usage scanner rejects component token consumption outside owner component', () => {
  const tmpDir = resolve(ROOT_DIR, 'src/__tmp_negative_fixture__');
  mkdirSync(tmpDir, { recursive: true });
  const fixturePath = resolve(tmpDir, 'InvalidComponentTokenUsage.astro');

  try {
    writeFileSync(
      fixturePath,
      `<div style="color: var(--cmp-button-primary-bg)">Misused</div>`,
      'utf-8',
    );
    assert.throws(() => checkTokenUsage(tmpDir), /Component token "--cmp-button-primary-bg" used outside Button\.astro/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-01: component aliases must resolve through the Semantic layer', () => {
  for (const bg of ['{missing.color.primary}', '{semantic.color.missing}', '{semantic.color.bg', '{semantic.color.bg} {semantic.color.primary}']) {
    assert.throws(() => resolveTokens({
      primitiveRaw: validPrimitive,
      semanticRaw: validSemantic,
      componentRaw: { component: { button: { primary: { bg } } } },
    }), /semantic token reference/i, bg);
  }
});

test('FH-UI-GOV-01: rejects duplicate CSS names before generation', () => {
  const cases = [
    {
      semanticRaw: { semantic: { color: {
        'demo-marker': '{primitive.color.slate.50}',
        demo: { marker: '{primitive.color.slate.900}' },
      } } },
      componentRaw: { component: {} },
      error: /--color-demo-marker.*semantic\.color\.demo-marker.*semantic\.color\.demo\.marker/,
    },
    {
      semanticRaw: validSemantic,
      componentRaw: { component: {
        'x-y': '{semantic.color.bg}', x: { y: '{semantic.color.text}' },
      } },
      error: /--cmp-x-y.*component\.x-y.*component\.x\.y/,
    },
    {
      semanticRaw: { semantic: { 'cmp-x': '{primitive.color.slate.50}' } },
      componentRaw: { component: { x: '{semantic.cmp-x}' } },
      error: /--cmp-x.*semantic\.cmp-x.*component\.x/,
    },
  ];
  for (const { semanticRaw, componentRaw, error } of cases) {
    assert.throws(() => resolveTokens({ primitiveRaw: validPrimitive, semanticRaw, componentRaw }), error);
  }
});
