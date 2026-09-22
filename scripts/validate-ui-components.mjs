#!/usr/bin/env node
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');

const REGISTRY_PATH = resolve(ROOT_DIR, 'docs/ui/components.registry.json');

const VALID_CATEGORIES = new Set(['action', 'feedback', 'navigation', 'layout', 'display']);
const VALID_STATUSES = new Set(['active', 'deprecated', 'experimental']);

/**
 * Extracts TypeScript blocks (frontmatter and <script> contents) from an .astro file.
 */
export function extractAstroScripts(astroContent) {
  const scripts = [];

  // Extract frontmatter (--- ... ---)
  const frontmatterMatch = astroContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (frontmatterMatch) {
    scripts.push({
      type: 'frontmatter',
      code: frontmatterMatch[1],
    });
  }

  // Extract <script> blocks
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(astroContent)) !== null) {
    scripts.push({
      type: 'script',
      code: match[1],
    });
  }

  // Extract template (content outside frontmatter, scripts, and styles)
  let template = astroContent.replace(/^---\r?\n[\s\S]*?\r?\n---/, '');
  template = template.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  template = template.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  return { scripts, template };
}

/**
 * Uses TypeScript AST to parse imports and exports from TypeScript source code.
 */
export function parseImportsFromTs(tsCode, fileName = 'file.ts') {
  const sourceFile = ts.createSourceFile(fileName, tsCode, ts.ScriptTarget.Latest, true);
  const imports = [];

  function visit(node) {
    // 1. Static import: import ... from 'specifier'
    if (ts.isImportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push(node.moduleSpecifier.text);
      }
    }
    // 2. Export from: export ... from 'specifier'
    else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push(node.moduleSpecifier.text);
      }
    }
    // 3. Dynamic import: import('specifier')
    else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isStringLiteral(firstArg)) {
          imports.push(firstArg.text);
        }
      }
    }
    // 4. Import equals: import x = require('specifier')
    else if (ts.isImportEqualsDeclaration(node)) {
      if (node.moduleReference && ts.isExternalModuleReference(node.moduleReference)) {
        if (node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
          imports.push(node.moduleReference.expression.text);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return imports;
}

/**
 * Parses all imports from an .astro, .ts, .tsx, or .js file.
 */
export function parseFileImports(filePath, fileContent) {
  if (filePath.endsWith('.astro')) {
    const { scripts } = extractAstroScripts(fileContent);
    const allImports = [];
    for (const s of scripts) {
      allImports.push(...parseImportsFromTs(s.code, filePath));
    }
    return allImports;
  }
  return parseImportsFromTs(fileContent, filePath);
}

/**
 * Checks if a specifier matches restricted package patterns.
 */
export function isRestrictedImport(specifier, patterns) {
  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const prefix = pattern.slice(0, -2);
      if (specifier === prefix || specifier.startsWith(`${prefix}/`)) return true;
    } else if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (specifier.startsWith(prefix)) return true;
    } else if (specifier === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Recursively collects files matching extensions.
 */
function collectFiles(dir, extensions, excludes = ['node_modules', '.git', '.astro', 'dist', '.codex']) {
  const results = [];
  if (!existsSync(dir)) return results;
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
 * Extracts bare npm package names from import specifiers.
 */
function extractBarePackageName(specifier) {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('@/')) {
    return null;
  }
  if (specifier.startsWith('node:')) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

/**
 * Validates whether a date string is a real, existing calendar date in YYYY-MM-DD format.
 */
function isValidIsoDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [year, month, day] = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Validates the components registry and repository UI boundary rules.
 */
export function validateUiComponents(registryData, options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const srcDir = options.srcDir || resolve(rootDir, 'src');
  const errors = [];

  if (!registryData || typeof registryData !== 'object') {
    throw new Error('Registry data must be an object');
  }

  // 1. Registry schema & identity
  if (registryData.contract_id !== 'urn:feeds-hub:ui-component-registry:v1') {
    errors.push(`Invalid or missing contract_id "${registryData.contract_id}". Expected "urn:feeds-hub:ui-component-registry:v1"`);
  }
  if (registryData.version !== 'ui-component-governance-v1') {
    errors.push(`Invalid or missing registry version "${registryData.version}". Expected "ui-component-governance-v1"`);
  }
  if (registryData.owner_root !== 'src/components/ui') {
    errors.push(`Invalid or missing owner_root "${registryData.owner_root}". Expected "src/components/ui"`);
  }
  if (!Array.isArray(registryData.adapter_roots) || registryData.adapter_roots.length === 0) {
    errors.push('Registry must declare non-empty "adapter_roots" array');
  }
  if (!Array.isArray(registryData.restricted_third_party_package_patterns) || registryData.restricted_third_party_package_patterns.length === 0) {
    errors.push('Registry must declare non-empty "restricted_third_party_package_patterns" array');
  }
  if (!Array.isArray(registryData.escape_hatches)) {
    errors.push('Registry must declare "escape_hatches" array');
  }
  if (!Array.isArray(registryData.components) || registryData.components.length === 0) {
    errors.push('Registry must declare non-empty "components" array');
  }

  // Escape hatches validation
  if (Array.isArray(registryData.escape_hatches)) {
    for (const hatch of registryData.escape_hatches) {
      if (!hatch.id || !hatch.owner || !hatch.consumer || !hatch.package || !hatch.reason || !hatch.review_by) {
        errors.push(`Escape hatch "${hatch.id || 'unnamed'}" missing required fields (id, owner, consumer, package, reason, review_by)`);
      }
      if (hatch.review_by && !isValidIsoDate(hatch.review_by)) {
        errors.push(`Escape hatch "${hatch.id}" has invalid calendar date for review_by: "${hatch.review_by}". Must be valid YYYY-MM-DD.`);
      }
    }
  }

  const registeredComponents = registryData.components || [];
  const registeredIds = new Set();
  const registeredSources = new Set();
  const registeredImports = new Set();

  for (const comp of registeredComponents) {
    if (!comp.id) {
      errors.push('Component is missing required "id" field');
      continue;
    }
    if (registeredIds.has(comp.id)) errors.push(`Duplicate component ID "${comp.id}" in registry`);
    registeredIds.add(comp.id);

    if (!comp.source) {
      errors.push(`Component "${comp.id}" is missing required "source" field`);
      continue;
    }
    if (registeredSources.has(comp.source)) errors.push(`Duplicate component source "${comp.source}" in registry`);
    registeredSources.add(comp.source);

    if (!comp.public_import) {
      errors.push(`Component "${comp.id}" is missing required "public_import" field`);
      continue;
    }
    if (registeredImports.has(comp.public_import)) errors.push(`Duplicate component public_import "${comp.public_import}" in registry`);
    registeredImports.add(comp.public_import);

    // Validate category
    if (!comp.category || !VALID_CATEGORIES.has(comp.category)) {
      errors.push(`Component "${comp.id}" has invalid or missing category "${comp.category}". Expected one of: ${[...VALID_CATEGORIES].join(', ')}`);
    }

    // Validate status
    if (!comp.status || !VALID_STATUSES.has(comp.status)) {
      errors.push(`Component "${comp.id}" has invalid or missing status "${comp.status}". Expected one of: ${[...VALID_STATUSES].join(', ')}`);
    }

    // Validate owner field
    if (!comp.owner || comp.owner !== registryData.owner_root) {
      errors.push(`Component "${comp.id}" invalid owner "${comp.owner}". Expected "${registryData.owner_root}"`);
    }

    // Validate required_states
    if (!Array.isArray(comp.required_states) || comp.required_states.length === 0) {
      errors.push(`Component "${comp.id}" must specify non-empty "required_states" array`);
    }

    // Validate semantic_roles
    if (!Array.isArray(comp.semantic_roles) || comp.semantic_roles.length === 0) {
      errors.push(`Component "${comp.id}" must specify non-empty "semantic_roles" array`);
    }

    // Validate public_import mapping
    const expectedPublicImport = `@/${comp.source.replace(/^src\//, '')}`;
    if (comp.public_import !== expectedPublicImport) {
      errors.push(`Component "${comp.id}" public_import "${comp.public_import}" does not match source mapping "${expectedPublicImport}"`);
    }

    if (registryData.owner_root && !comp.source.startsWith(`${registryData.owner_root}/`)) {
      errors.push(`Component "${comp.id}" source "${comp.source}" violates owner_root containment "${registryData.owner_root}"`);
    }

    const absSource = resolve(rootDir, comp.source);
    if (!existsSync(absSource)) {
      errors.push(`Component "${comp.id}" declared source "${comp.source}" does not exist on disk`);
    } else {
      // Validate underlying_packages vs actual source code imports
      const content = readFileSync(absSource, 'utf-8');
      const actualImports = parseFileImports(absSource, content);
      const actualPackages = new Set();
      for (const imp of actualImports) {
        const pkg = extractBarePackageName(imp);
        if (pkg) actualPackages.add(pkg);
      }

      const declaredPackages = new Set(comp.underlying_packages || []);
      for (const pkg of declaredPackages) {
        if (!actualPackages.has(pkg) && pkg !== 'astro') {
          errors.push(`Component "${comp.id}" declares unused underlying_package "${pkg}" in registry`);
        }
      }
      for (const pkg of actualPackages) {
        if (!declaredPackages.has(pkg)) {
          errors.push(`Component "${comp.id}" imports undeclared underlying_package "${pkg}"`);
        }
      }
    }

    if (comp.status === 'deprecated') {
      if (!comp.replacement || !comp.migration) {
        errors.push(`Deprecated component "${comp.id}" must specify "replacement" and "migration"`);
      }
    }
  }

  // 2. 1-to-1 parity between registry and src/components/ui/*.astro
  if (registryData.owner_root) {
    const uiFiles = collectFiles(resolve(rootDir, registryData.owner_root), ['.astro']);
    const actualSources = new Set(uiFiles.map((f) => relative(rootDir, f)));

    for (const actual of actualSources) {
      if (!registeredSources.has(actual)) {
        errors.push(`Unregistered UI component found on disk: "${actual}". Must be declared in registry.`);
      }
    }

    for (const regSource of registeredSources) {
      if (!actualSources.has(regSource)) {
        errors.push(`Registry component "${regSource}" missing corresponding file on disk.`);
      }
    }
  }

  // 3. UI Component Reverse Dependencies
  for (const comp of registeredComponents) {
    if (!comp.source) continue;
    const absSource = resolve(rootDir, comp.source);
    if (!existsSync(absSource)) continue;
    const content = readFileSync(absSource, 'utf-8');
    const imports = parseFileImports(absSource, content);

    for (const imp of imports) {
      if (
        imp.startsWith('@/domain') ||
        imp.startsWith('@/db') ||
        imp.startsWith('@/pages') ||
        imp.startsWith('@/lib') ||
        imp.includes('FeedList.astro') ||
        imp.includes('FeedCard.astro')
      ) {
        errors.push(`UI Component "${comp.id}" has illegal reverse dependency import: "${imp}"`);
      }
    }
  }

  // 4. Restricted third-party imports scan in all src/ files
  const restrictedPatterns = registryData.restricted_third_party_package_patterns || [];
  const srcFiles = collectFiles(srcDir, ['.astro', '.ts', '.tsx', '.js']);

  for (const file of srcFiles) {
    const relPath = relative(rootDir, file);
    const content = readFileSync(file, 'utf-8');
    const imports = parseFileImports(file, content);

    for (const imp of imports) {
      if (isRestrictedImport(imp, restrictedPatterns)) {
        errors.push(`${relPath} imports restricted third-party UI package: "${imp}"`);
      }
    }
  }

  // 5. Direct unmanaged <button> detection in business code (no unmanaged exceptions)
  for (const file of srcFiles) {
    const relPath = relative(rootDir, file);
    if (relPath.startsWith('src/components/ui/')) continue;

    const content = readFileSync(file, 'utf-8');
    if (file.endsWith('.astro')) {
      const { template } = extractAstroScripts(content);
      // Remove HTML comments
      const cleanTemplate = template.replace(/<!--[\s\S]*?-->/g, '');
      if (/<button\b/.test(cleanTemplate)) {
        errors.push(`${relPath} contains unmanaged direct <button> element. Must use repository-owned UI Button.`);
      }
    }
  }

  if (errors.length > 0) {
    const err = new Error(`UI Components validation failed with ${errors.length} error(s):\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    err.errors = errors;
    throw err;
  }

  return true;
}

// CLI entry point
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const registryRaw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8'));
    validateUiComponents(registryRaw);
    console.log('✓ UI Components registry and architecture boundaries verified (0 errors).');
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
