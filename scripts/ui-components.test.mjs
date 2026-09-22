import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractAstroScripts,
  parseImportsFromTs,
  isRestrictedImport,
  validateUiComponents,
} from './validate-ui-components.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');

const validRegistry = {
  contract_id: 'urn:feeds-hub:ui-component-registry:v1',
  version: 'ui-component-governance-v1',
  owner_root: 'src/components/ui',
  adapter_roots: ['src/components/ui'],
  restricted_third_party_package_patterns: [
    'antd',
    'antd/*',
    '@mui/*',
    '@radix-ui/*',
    '@headlessui/*',
    'element-plus',
    'element-plus/*',
    'tdesign',
    'tdesign/*',
    'tdesign-react',
    'tdesign-react/*',
    'tdesign-vue-next',
    '@tdesign/*',
  ],
  escape_hatches: [],
  components: [
    {
      id: 'button',
      source: 'src/components/ui/Button.astro',
      public_import: '@/components/ui/Button.astro',
      status: 'active',
      owner: 'src/components/ui',
      category: 'action',
      semantic_roles: ['action', 'trigger'],
      required_states: ['default', 'hover', 'focus-visible', 'disabled', 'loading'],
      token_groups: ['button', 'surface', 'border', 'focus'],
      underlying_packages: ['astro'],
      accessibility: 'Native button element',
      usage: 'Action buttons',
    },
    {
      id: 'feedback-state',
      source: 'src/components/ui/FeedbackState.astro',
      public_import: '@/components/ui/FeedbackState.astro',
      status: 'active',
      owner: 'src/components/ui',
      category: 'feedback',
      semantic_roles: ['alert', 'status', 'empty'],
      required_states: ['error', 'end', 'empty'],
      token_groups: ['feedback', 'text', 'border', 'surface'],
      underlying_packages: ['astro'],
      accessibility: 'WAI-ARIA role=alert',
      usage: 'Feedback messages',
    },
  ],
};

test('FH-UI-GOV-04: extractAstroScripts extracts frontmatter and scripts cleanly', () => {
  const astroCode = `---
import Button from '@/components/ui/Button.astro';
const title = "Hello";
---
<!-- HTML comment with import Fake from 'antd' -->
<div>{title}</div>
<script>
  import { something } from '@/lib/something';
  console.log(something);
</script>
`;

  const { scripts, template } = extractAstroScripts(astroCode);
  assert.equal(scripts.length, 2);
  assert.equal(scripts[0].type, 'frontmatter');
  assert.match(scripts[0].code, /import Button/);
  assert.equal(scripts[1].type, 'script');
  assert.match(scripts[1].code, /import \{ something \}/);
  assert.match(template, /HTML comment/);
});

test('FH-UI-GOV-04: TypeScript AST parser extracts static, dynamic, require and export-from imports', () => {
  const tsCode = `
    // import Commented from 'antd';
    /* import BlockComment from '@mui/material'; */
    import Button from './Button.astro';
    export { Modal } from './Modal';
    const dyn = import('dynamic-pkg');
    const req = require('required-pkg');
    import legacy = require('legacy-pkg');
  `;

  const imports = parseImportsFromTs(tsCode);
  assert.deepEqual(imports, [
    './Button.astro',
    './Modal',
    'dynamic-pkg',
    'required-pkg',
    'legacy-pkg',
  ]);
  // Verify comments were ignored by AST parser
  assert.ok(!imports.includes('antd'));
  assert.ok(!imports.includes('@mui/material'));
});

test('FH-UI-GOV-04: isRestrictedImport correctly matches wildcard and exact patterns', () => {
  const patterns = ['antd', 'antd/*', '@mui/*', 'tdesign*'];
  assert.equal(isRestrictedImport('antd', patterns), true);
  assert.equal(isRestrictedImport('antd/lib/button', patterns), true);
  assert.equal(isRestrictedImport('@mui/material', patterns), true);
  assert.equal(isRestrictedImport('tdesign-react', patterns), true);
  assert.equal(isRestrictedImport('react', patterns), false);
  assert.equal(isRestrictedImport('@playwright/test', patterns), false);
});

test('FH-UI-GOV-04: validator rejects unregistered UI component on disk', () => {
  const fakeRegistry = {
    ...validRegistry,
    components: [validRegistry.components[0]], // Omit FeedbackState
  };

  assert.throws(
    () => validateUiComponents(fakeRegistry),
    /Unregistered UI component found on disk: "src\/components\/ui\/FeedbackState\.astro"/,
  );
});

test('FH-UI-GOV-04: validator rejects missing component category or invalid category enum', () => {
  const missingCategoryRegistry = {
    ...validRegistry,
    components: [
      {
        ...validRegistry.components[0],
        category: undefined,
      },
      validRegistry.components[1],
    ],
  };

  assert.throws(
    () => validateUiComponents(missingCategoryRegistry),
    /has invalid or missing category/,
  );

  const invalidCategoryRegistry = {
    ...validRegistry,
    components: [
      {
        ...validRegistry.components[0],
        category: 'unsupported-cat',
      },
      validRegistry.components[1],
    ],
  };

  assert.throws(
    () => validateUiComponents(invalidCategoryRegistry),
    /has invalid or missing category "unsupported-cat"/,
  );
});

test('FH-UI-GOV-04: validator rejects invalid status enum', () => {
  const invalidStatusRegistry = {
    ...validRegistry,
    components: [
      {
        ...validRegistry.components[0],
        status: 'unknown-status',
      },
      validRegistry.components[1],
    ],
  };

  assert.throws(
    () => validateUiComponents(invalidStatusRegistry),
    /has invalid or missing status "unknown-status"/,
  );
});

test('FH-UI-GOV-04: validator rejects missing top-level escape_hatches, adapter_roots, or restricted patterns', () => {
  const missingHatchesRegistry = {
    ...validRegistry,
    escape_hatches: undefined,
  };

  assert.throws(
    () => validateUiComponents(missingHatchesRegistry),
    /Registry must declare "escape_hatches" array/,
  );

  const missingRootsRegistry = {
    ...validRegistry,
    adapter_roots: [],
  };

  assert.throws(
    () => validateUiComponents(missingRootsRegistry),
    /Registry must declare non-empty "adapter_roots" array/,
  );

  const emptyPatternsRegistry = {
    ...validRegistry,
    restricted_third_party_package_patterns: [],
  };

  assert.throws(
    () => validateUiComponents(emptyPatternsRegistry),
    /Registry must declare non-empty "restricted_third_party_package_patterns" array/,
  );
});

test('FH-UI-GOV-04: validator rejects non-existent calendar date in review_by (e.g. 2026-99-99)', () => {
  const nonExistentDateRegistry = {
    ...validRegistry,
    escape_hatches: [
      {
        id: 'hatch-invalid-calendar-date',
        owner: 'src/components/ui',
        consumer: 'src/pages',
        package: 'test-pkg',
        reason: 'Temporary exception',
        review_by: '2026-99-99',
      },
    ],
  };

  assert.throws(
    () => validateUiComponents(nonExistentDateRegistry),
    /has invalid calendar date for review_by: "2026-99-99"/,
  );

  const invalidFebDateRegistry = {
    ...validRegistry,
    escape_hatches: [
      {
        id: 'hatch-invalid-feb-date',
        owner: 'src/components/ui',
        consumer: 'src/pages',
        package: 'test-pkg',
        reason: 'Temporary exception',
        review_by: '2026-02-30',
      },
    ],
  };

  assert.throws(
    () => validateUiComponents(invalidFebDateRegistry),
    /has invalid calendar date for review_by: "2026-02-30"/,
  );
});

test('FH-UI-GOV-04: validator rejects invalid public_import mapping in registry', () => {
  const fakeRegistry = {
    ...validRegistry,
    components: [
      {
        ...validRegistry.components[0],
        public_import: '@/components/ui/WrongButton.astro', // Mismatch with source Button.astro
      },
      validRegistry.components[1],
    ],
  };

  assert.throws(
    () => validateUiComponents(fakeRegistry),
    /public_import "@\/components\/ui\/WrongButton\.astro" does not match source mapping/,
  );
});

test('FH-UI-GOV-04: validator rejects fake or unstated underlying_packages in registry', () => {
  const fakeRegistry = {
    ...validRegistry,
    components: [
      {
        ...validRegistry.components[0],
        underlying_packages: ['fake-unrelated-package'],
      },
      validRegistry.components[1],
    ],
  };

  assert.throws(
    () => validateUiComponents(fakeRegistry),
    /declares unused underlying_package "fake-unrelated-package"/,
  );
});

test('FH-UI-GOV-04: validator rejects missing owner and required_states in component registry', () => {
  const missingFieldsRegistry = {
    ...validRegistry,
    components: [
      {
        ...validRegistry.components[0],
        owner: '',
        required_states: [],
      },
      validRegistry.components[1],
    ],
  };

  assert.throws(
    () => validateUiComponents(missingFieldsRegistry),
    /must specify non-empty "required_states" array/,
  );
});

test('FH-UI-GOV-04: validator rejects malformed escape_hatches', () => {
  const malformedHatchRegistry = {
    ...validRegistry,
    escape_hatches: [
      {
        id: 'hatch-1',
        owner: 'src/components/ui',
      },
    ],
  };

  assert.throws(
    () => validateUiComponents(malformedHatchRegistry),
    /Escape hatch "hatch-1" missing required fields/,
  );
});

test('FH-UI-GOV-04: validator rejects UI component reverse dependency', () => {
  const tmpRoot = resolve(ROOT_DIR, 'src/__tmp_reverse_test__');
  const tmpUiDir = resolve(tmpRoot, 'src/components/ui');
  mkdirSync(tmpUiDir, { recursive: true });

  const invalidUiComp = resolve(tmpUiDir, 'Button.astro');
  writeFileSync(
    invalidUiComp,
    `---\nimport { getFeedById } from '@/domain/feed';\n---\n<button><slot /></button>`,
    'utf-8',
  );

  const customRegistry = {
    ...validRegistry,
    components: [{
      id: 'button',
      source: 'src/components/ui/Button.astro',
      public_import: '@/components/ui/Button.astro',
      status: 'active',
      owner: 'src/components/ui',
      category: 'action',
      semantic_roles: ['action'],
      required_states: ['default'],
      underlying_packages: ['astro'],
    }],
  };

  try {
    assert.throws(
      () => validateUiComponents(customRegistry, { rootDir: tmpRoot, srcDir: resolve(tmpRoot, 'src') }),
      /UI Component "button" has illegal reverse dependency import: "@\/domain\/feed"/,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-04: validator rejects restricted third-party package import in business code', () => {
  const tmpRoot = resolve(ROOT_DIR, 'src/__tmp_restricted_test__');
  const tmpUiDir = resolve(tmpRoot, 'src/components/ui');
  const tmpPageDir = resolve(tmpRoot, 'src/pages');
  mkdirSync(tmpUiDir, { recursive: true });
  mkdirSync(tmpPageDir, { recursive: true });

  writeFileSync(resolve(tmpUiDir, 'Button.astro'), `---\n---\n<button><slot /></button>`, 'utf-8');
  writeFileSync(
    resolve(tmpPageDir, 'index.astro'),
    `---\nimport { Button as AntdButton } from 'antd';\n---\n<div>test</div>`,
    'utf-8',
  );

  const customRegistry = {
    ...validRegistry,
    components: [{
      id: 'button',
      source: 'src/components/ui/Button.astro',
      public_import: '@/components/ui/Button.astro',
      status: 'active',
      owner: 'src/components/ui',
      category: 'action',
      semantic_roles: ['action'],
      required_states: ['default'],
      underlying_packages: ['astro'],
    }],
  };

  try {
    assert.throws(
      () => validateUiComponents(customRegistry, { rootDir: tmpRoot, srcDir: resolve(tmpRoot, 'src') }),
      /imports restricted third-party UI package: "antd"/,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('FH-UI-GOV-04: validator rejects unmanaged direct <button> in business code', () => {
  const tmpRoot = resolve(ROOT_DIR, 'src/__tmp_button_test__');
  const tmpUiDir = resolve(tmpRoot, 'src/components/ui');
  const tmpCompDir = resolve(tmpRoot, 'src/components');
  mkdirSync(tmpUiDir, { recursive: true });

  writeFileSync(resolve(tmpUiDir, 'Button.astro'), `---\n---\n<button><slot /></button>`, 'utf-8');
  writeFileSync(
    resolve(tmpCompDir, 'CustomFeature.astro'),
    `---\n---\n<div><button class="my-btn">Click</button></div>`,
    'utf-8',
  );

  const customRegistry = {
    ...validRegistry,
    components: [{
      id: 'button',
      source: 'src/components/ui/Button.astro',
      public_import: '@/components/ui/Button.astro',
      status: 'active',
      owner: 'src/components/ui',
      category: 'action',
      semantic_roles: ['action'],
      required_states: ['default'],
      underlying_packages: ['astro'],
    }],
  };

  try {
    assert.throws(
      () => validateUiComponents(customRegistry, { rootDir: tmpRoot, srcDir: resolve(tmpRoot, 'src') }),
      /contains unmanaged direct <button> element\. Must use repository-owned UI Button\./,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
