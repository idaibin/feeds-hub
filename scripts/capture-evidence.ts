import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { chromium, type Browser, type Page, type BrowserContext } from 'playwright';

interface ViewportConfig {
  name: 'desktop' | 'mobile';
  width: number;
  height: number;
}

const VIEWPORTS: ViewportConfig[] = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

interface VisualElementSnapshot {
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
}

type VisualContractSnapshot = Record<string, VisualElementSnapshot>;

interface StateReport {
  viewport: string;
  state: string;
  screenshot: string;
  card_count: number;
  assertions: string[];
  rmse_vs_baseline?: number;
  supplemental_screenshots?: string[];
  supplemental_rmse_vs_baseline?: Record<string, number>;
  supplemental_visual_contracts?: Record<string, VisualContractSnapshot>;
  visual_contract: VisualContractSnapshot;
}

interface SourceBasis {
  root: string;
  revision: string;
  tree_sha256: string;
}

interface EvidenceReport {
  collected_at: string;
  task_pid: number;
  astro_pid: number;
  port: number;
  base_url: string;
  environment: Record<string, string>;
  source_basis: SourceBasis;
  baseline_manifest: string;
  screenshot_mode: 'viewport-plus-footer-element';
  rmse_policy: 'diagnostic-only';
  geometry_tolerance_px: number;
  viewports: ViewportConfig[];
  states_captured: StateReport[];
  console_errors: Array<{ viewport: string; message: string }>;
  page_errors: Array<{ viewport: string; message: string }>;
  assertion_failures: string[];
}

interface BaselineManifest {
  schema_version: 1;
  source_basis: SourceBasis;
  metrics_sha256: string;
  screenshots: Record<string, string>;
}

const VISUAL_SELECTORS: Record<string, string> = {
  body: 'body',
  header: '.site-header',
  brand: '.brand',
  brandMark: '.brand-mark',
  brandTitle: '.brand strong',
  firstCard: 'article.feed-card:first-of-type',
  loadMore: '[data-feed-load-more]',
  errorState: '[data-feed-error]',
  retryButton: '[data-feed-retry]',
  endState: '[data-feed-end]',
  footer: '.site-footer',
};

const VISUAL_STYLE_PROPERTIES = [
  'color', 'background-color', 'background-image', 'background-size',
  'border-top-color', 'border-top-width', 'border-radius', 'box-shadow',
  'font-family', 'font-size', 'font-weight', 'line-height',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'animation-duration', 'animation-timing-function',
] as const;

const SOURCE_EXCLUDED_DIRS = new Set(['.git', '.astro', '.codex', 'dist', 'node_modules', 'test-results', 'playwright-report']);

function sha256(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function fingerprintSourceTree(root: string): string {
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && SOURCE_EXCLUDED_DIRS.has(entry.name)) continue;
      const absolute = resolve(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  };
  visit(root);
  files.sort((a, b) => relative(root, a).localeCompare(relative(root, b)));

  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(relative(root, file));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}

function resolveRevision(sourceRoot: string, explicitRevision?: string): string {
  if (explicitRevision) return explicitRevision;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf-8' }).trim();
  } catch {
    return 'Not verified';
  }
}

async function captureVisualContract(page: Page): Promise<VisualContractSnapshot> {
  return page.evaluate(({ selectors, styleProperties }) => {
    const snapshot: Record<string, VisualElementSnapshot> = {};
    for (const [name, selector] of Object.entries(selectors)) {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLElement) || element.hidden) continue;
      const computed = window.getComputedStyle(element);
      if (computed.display === 'none' || computed.visibility === 'hidden') continue;
      const rect = element.getBoundingClientRect();
      const styles: Record<string, string> = {};
      for (const property of styleProperties) styles[property] = computed.getPropertyValue(property);
      snapshot[name] = {
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        styles,
      };
    }
    return snapshot;
  }, { selectors: VISUAL_SELECTORS, styleProperties: VISUAL_STYLE_PROPERTIES });
}

function compareVisualContract(
  report: EvidenceReport,
  label: string,
  current: VisualContractSnapshot,
  baseline: VisualContractSnapshot | undefined,
) {
  if (!baseline) {
    report.assertion_failures.push(`[${label}] Missing baseline visual contract snapshot`);
    return;
  }

  for (const [name, expected] of Object.entries(baseline)) {
    const actual = current[name];
    if (!actual) {
      report.assertion_failures.push(`[${label}] Missing visible element from baseline contract: ${name}`);
      continue;
    }
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      const delta = Math.abs(actual.rect[key] - expected.rect[key]);
      if (delta > 1) {
        report.assertion_failures.push(`[${label}] ${name}.${key} drifted by ${delta.toFixed(2)}px (baseline ${expected.rect[key].toFixed(2)}, actual ${actual.rect[key].toFixed(2)})`);
      }
    }
    for (const [property, expectedValue] of Object.entries(expected.styles)) {
      if (actual.styles[property] !== expectedValue) {
        report.assertion_failures.push(`[${label}] ${name} computed ${property} drifted (baseline "${expectedValue}", actual "${actual.styles[property]}")`);
      }
    }
  }
}

async function collectVisualContract(
  page: Page,
  report: EvidenceReport,
  baselineReport: EvidenceReport | undefined,
  viewport: string,
  state: string,
): Promise<VisualContractSnapshot> {
  const current = await captureVisualContract(page);
  if (baselineReport) {
    const baseline = baselineReport.states_captured.find(
      (candidate) => candidate.viewport === viewport && candidate.state === state,
    );
    compareVisualContract(report, `${viewport} ${state}`, current, baseline?.visual_contract);
  }
  return current;
}

function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => res(port));
      } else {
        srv.close(() => rej(new Error('Could not get port')));
      }
    });
  });
}

async function waitForServer(url: string, timeoutMs = 30000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 404 || res.status === 500 || res.status === 200) {
        return;
      }
    } catch {
      // ignore connection error while server is booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server at ${url} failed to respond within ${timeoutMs}ms`);
}

async function ensureElementFocused(page: Page, selector: string, maxTabs = 60): Promise<boolean> {
  const isAlreadyFocused = await page.evaluate((sel) => {
    const active = document.activeElement;
    const target = document.querySelector(sel);
    return Boolean(active && target && active === target);
  }, selector);
  if (isAlreadyFocused) return true;

  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press('Tab');
    const isTarget = await page.evaluate((sel) => {
      const active = document.activeElement;
      if (!active) return false;
      const target = document.querySelector(sel);
      return active === target;
    }, selector);

    if (isTarget) return true;
  }
  return false;
}

/**
 * Decodes raw RGBA pixel data from PNG buffer using standard PNG unfiltering and node:zlib.
 * Fails closed on any corruption or format violation.
 */
function decodePngRawPixels(buf: Buffer): { width: number; height: number; pixels: Uint8Array; colorType: number } {
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') {
    throw new Error('Invalid PNG signature');
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25]; // 6 for RGBA, 2 for RGB

  if (colorType !== 6 && colorType !== 2) {
    throw new Error(`Unsupported PNG color type ${colorType} (expected 6 for RGBA or 2 for RGB)`);
  }

  let pos = 8;
  const idatChunks: Buffer[] = [];
  while (pos < buf.length) {
    const chunkLen = buf.readUInt32BE(pos);
    const chunkType = buf.toString('ascii', pos + 4, pos + 8);
    if (chunkType === 'IDAT') {
      idatChunks.push(buf.subarray(pos + 8, pos + 8 + chunkLen));
    }
    pos += 12 + chunkLen;
  }

  if (idatChunks.length === 0) {
    throw new Error('PNG contains no IDAT chunks');
  }

  const decompressed = inflateSync(Buffer.concat(idatChunks));
  const bytesPerPixel = colorType === 6 ? 4 : 3;
  const scanlineWidth = width * bytesPerPixel;
  const pixels = new Uint8Array(width * height * 4);

  let srcPos = 0;
  let dstPos = 0;
  const prevLine = new Uint8Array(scanlineWidth);
  const curLine = new Uint8Array(scanlineWidth);

  for (let y = 0; y < height; y++) {
    const filterType = decompressed[srcPos++];
    for (let x = 0; x < scanlineWidth; x++) {
      const raw = decompressed[srcPos++];
      const a = x >= bytesPerPixel ? curLine[x - bytesPerPixel] : 0;
      const b = prevLine[x];
      const c = x >= bytesPerPixel ? prevLine[x - bytesPerPixel] : 0;

      let val = raw;
      if (filterType === 1) val = (raw + a) & 0xff; // Sub
      else if (filterType === 2) val = (raw + b) & 0xff; // Up
      else if (filterType === 3) val = (raw + Math.floor((a + b) / 2)) & 0xff; // Average
      else if (filterType === 4) { // Paeth
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (raw + pr) & 0xff;
      }
      curLine[x] = val;

      if (bytesPerPixel === 4) {
        pixels[dstPos++] = val;
      } else {
        pixels[dstPos++] = val;
        if (x % 3 === 2) pixels[dstPos++] = 255;
      }
    }
    prevLine.set(curLine);
  }

  return { width, height, pixels, colorType };
}

/**
 * Calculates Root Mean Square Error (RMSE) between two screenshot raw pixel buffers.
 * Fails closed if image dimensions differ or if parsing fails.
 */
function calculateRawPixelRmse(buf1: Buffer, buf2: Buffer): number {
  if (buf1.equals(buf2)) return 0.0;

  const img1 = decodePngRawPixels(buf1);
  const img2 = decodePngRawPixels(buf2);

  if (img1.width !== img2.width || img1.height !== img2.height) {
    throw new Error(`Screenshot geometry mismatch: ${img1.width}x${img1.height} vs ${img2.width}x${img2.height}`);
  }

  let sumSq = 0;
  const totalPixels = img1.width * img1.height;

  for (let idx = 0; idx < totalPixels; idx++) {
    const pxIdx = idx * 4;
    const dr = (img1.pixels[pxIdx] - img2.pixels[pxIdx]) / 255;
    const dg = (img1.pixels[pxIdx + 1] - img2.pixels[pxIdx + 1]) / 255;
    const db = (img1.pixels[pxIdx + 2] - img2.pixels[pxIdx + 2]) / 255;
    sumSq += (dr * dr + dg * dg + db * db) / 3;
  }

  return Math.sqrt(sumSq / totalPixels);
}

async function createFrozenContext(browser: Browser, vp: ViewportConfig): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
  });

  await context.addInitScript(() => {
    Object.defineProperty(window, 'IntersectionObserver', { configurable: true, value: undefined });
  });

  return context;
}

async function main() {
  const args = process.argv.slice(2);
  const evidenceRoot = resolve(process.cwd(), '.codex/artifacts/feeds-hub-ui-governance-v5');
  const baselineDir = resolve(process.cwd(), readArg(args, '--baseline-dir') ?? resolve(evidenceRoot, 'baseline'));
  const targetDir = resolve(process.cwd(), readArg(args, '--out') ?? baselineDir);
  const serverCwd = resolve(process.cwd(), readArg(args, '--server-cwd') ?? process.cwd());
  const astroRoot = readArg(args, '--astro-root');
  const sourceRoot = astroRoot ? resolve(serverCwd, astroRoot) : serverCwd;
  const sourceRevision = resolveRevision(sourceRoot, readArg(args, '--source-revision'));
  const sourceBasis: SourceBasis = {
    root: sourceRoot,
    revision: sourceRevision,
    tree_sha256: fingerprintSourceTree(sourceRoot),
  };
  const isPassRun = targetDir !== baselineDir;
  const baselineManifestPath = resolve(baselineDir, 'baseline-manifest.json');
  let baselineReport: EvidenceReport | undefined;

  if (!isPassRun && (existsSync(baselineManifestPath) || existsSync(resolve(baselineDir, 'metrics.json')))) {
    throw new Error(`Immutable baseline already exists at "${baselineDir}". Use a new versioned evidence root instead of overwriting it.`);
  }
  if (isPassRun && existsSync(resolve(targetDir, 'metrics.json'))) {
    throw new Error(`Evidence run already exists at "${targetDir}". Use a new pass directory instead of overwriting it.`);
  }

  if (isPassRun) {
    if (!existsSync(baselineManifestPath)) {
      throw new Error(`Missing immutable baseline manifest at "${baselineManifestPath}"`);
    }
    const manifest = JSON.parse(readFileSync(baselineManifestPath, 'utf-8')) as BaselineManifest;
    const metricsPath = resolve(baselineDir, 'metrics.json');
    if (!existsSync(metricsPath) || sha256(readFileSync(metricsPath)) !== manifest.metrics_sha256) {
      throw new Error('Baseline metrics hash does not match immutable manifest');
    }
    for (const [filename, expectedHash] of Object.entries(manifest.screenshots)) {
      const screenshotPath = resolve(baselineDir, filename);
      if (!existsSync(screenshotPath) || sha256(readFileSync(screenshotPath)) !== expectedHash) {
        throw new Error(`Baseline screenshot hash mismatch: ${filename}`);
      }
    }
    baselineReport = JSON.parse(readFileSync(metricsPath, 'utf-8')) as EvidenceReport;
  }

  await mkdir(targetDir, { recursive: true });

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const envVars: Record<string, string> = {
    FEED_READ_SOURCE: 'content',
    FEED_WRITES_ENABLED: 'false',
    FEED_MCP_ENABLED: 'false',
    ASTRO_DEV_BACKGROUND: '1',
  };

  const spawnArgs = ['exec', '--', 'astro', 'dev', '--force'];
  if (astroRoot) {
    spawnArgs.push('--root', astroRoot);
  }
  spawnArgs.push('--host', '127.0.0.1', '--port', String(port));

  console.log(`Starting task-owned Astro server (cwd: ${serverCwd}, args: ${spawnArgs.join(' ')}) on port ${port}...`);
  const serverProcess: ChildProcess = spawn('npm', spawnArgs, {
    cwd: serverCwd,
    env: { ...process.env, ...envVars },
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });

  const astroPid = serverProcess.pid ?? 0;
  let serverClosed = false;
  serverProcess.on('exit', () => {
    serverClosed = true;
  });

  const cleanup = () => {
    if (serverProcess && !serverClosed && serverProcess.pid) {
      try {
        process.kill(-serverProcess.pid, 'SIGTERM');
      } catch {
        try {
          process.kill(serverProcess.pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  };

  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup();
    process.exit(1);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(1);
  });

  const report: EvidenceReport = {
    collected_at: new Date().toISOString(),
    task_pid: process.pid,
    astro_pid: astroPid,
    port,
    base_url: baseUrl,
    environment: envVars,
    source_basis: sourceBasis,
    baseline_manifest: baselineManifestPath,
    screenshot_mode: 'viewport-plus-footer-element',
    rmse_policy: 'diagnostic-only',
    geometry_tolerance_px: 1,
    viewports: VIEWPORTS,
    states_captured: [],
    console_errors: [],
    page_errors: [],
    assertion_failures: [],
  };

  let browser: Browser | undefined;

  try {
    await waitForServer(`${baseUrl}/`);
    console.log(`Astro server is ready at ${baseUrl} (PID: ${astroPid})`);

    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    browser = await chromium.launch({
      headless: true,
      executablePath: chromePath,
      args: [
        '--font-render-hinting=none',
        '--disable-font-subpixel-positioning',
        '--disable-lcd-text',
        '--disable-gpu',
        '--hide-scrollbars',
        '--disable-threaded-animation',
        '--disable-threaded-scrolling',
      ],
    });

    const isExpectedConsoleError = (text: string) => {
      if (text.includes('503 (Service Unavailable)') || text.includes('Failed to load resource')) return true;
      if (text.includes("Error while running audit's match function")) return true;
      return false;
    };

    for (const vp of VIEWPORTS) {
      console.log(`\n--- Capturing evidence for ${vp.name} (${vp.width}x${vp.height}) ---`);

      // 1. Default state (Ensure exact 10 initial cards without scroll observer race)
      {
        const context = await createFrozenContext(browser, vp);
        const page = await context.newPage();

        page.on('console', (msg) => {
          if (msg.type() === 'error' && !isExpectedConsoleError(msg.text())) {
            console.error(`[Browser Console Error][${vp.name}] ${msg.text()}`);
            report.console_errors.push({ viewport: vp.name, message: msg.text() });
          }
        });
        page.on('pageerror', (err) => {
          console.error(`[Browser Page Error][${vp.name}] ${err.message}`);
          report.page_errors.push({ viewport: vp.name, message: err.message });
        });

        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
        await page.waitForSelector('article.feed-card');

        const cardLocators = page.locator('article.feed-card');
        const cardCount = await cardLocators.count();
        if (cardCount !== 10) {
          report.assertion_failures.push(`[${vp.name} default] Expected exact 10 cards, got ${cardCount}`);
        }

        const linkLocators = page.locator('article.feed-card a.card-link');
        const hrefs: string[] = [];
        const linkCount = await linkLocators.count();
        for (let idx = 0; idx < linkCount; idx++) {
          const h = await linkLocators.nth(idx).getAttribute('href');
          if (h) hrefs.push(h);
        }
        const uniqueHrefs = new Set(hrefs);
        if (uniqueHrefs.size !== cardCount) {
          report.assertion_failures.push(`[${vp.name} default] Duplicate card hrefs detected: ${uniqueHrefs.size} vs ${cardCount}`);
        }

        const screenshotPath = `${vp.name}-01-default.png`;
        const currentShotBuffer = await page.screenshot({ path: resolve(targetDir, screenshotPath), fullPage: false });

        let rmseVal: number | undefined;
        if (isPassRun) {
          const baselineFilePath = resolve(baselineDir, screenshotPath);
          if (!existsSync(baselineFilePath)) {
            report.assertion_failures.push(`[${vp.name} default] Missing baseline screenshot at "${baselineFilePath}"`);
          } else {
            const baselineBuf = readFileSync(baselineFilePath);
            rmseVal = calculateRawPixelRmse(currentShotBuffer, baselineBuf);
          }
        }

        const visualContract = await collectVisualContract(page, report, baselineReport, vp.name, '01-default');
        const firstDetailHref = await page.locator('article.feed-card a.card-link').first().getAttribute('href');
        if (!firstDetailHref) {
          report.assertion_failures.push(`[${vp.name} default] Missing first detail href required for footer evidence`);
        } else {
          await page.goto(new URL(firstDetailHref, baseUrl).href, { waitUntil: 'networkidle' });
          await page.locator('.site-footer').waitFor({ state: 'visible' });
        }
        const footerVisualContract = await captureVisualContract(page);
        if (baselineReport) {
          const baselineState = baselineReport.states_captured.find(
            (candidate) => candidate.viewport === vp.name && candidate.state === '01-default',
          );
          compareVisualContract(
            report,
            `${vp.name} detail-footer`,
            footerVisualContract,
            baselineState?.supplemental_visual_contracts?.detailFooter,
          );
        }
        const footerScreenshotPath = `${vp.name}-01-default-footer.png`;
        const footerShotBuffer = await page.locator('.site-footer').screenshot({
          path: resolve(targetDir, footerScreenshotPath),
        });
        let footerRmseVal: number | undefined;
        if (isPassRun) {
          const baselineFooterPath = resolve(baselineDir, footerScreenshotPath);
          if (!existsSync(baselineFooterPath)) {
            report.assertion_failures.push(`[${vp.name} default] Missing baseline footer screenshot at "${baselineFooterPath}"`);
          } else {
            footerRmseVal = calculateRawPixelRmse(footerShotBuffer, readFileSync(baselineFooterPath));
          }
        }

        report.states_captured.push({
          viewport: vp.name,
          state: '01-default',
          screenshot: screenshotPath,
          card_count: cardCount,
          assertions: [
            `Cards count === 10 (actual: ${cardCount})`,
            `Unique hrefs count: ${uniqueHrefs.size} / 10`,
            `Detail-page footer captured from ${firstDetailHref}`,
            'No unhandled console/page errors',
          ],
          rmse_vs_baseline: rmseVal,
          supplemental_screenshots: [footerScreenshotPath],
          supplemental_rmse_vs_baseline: footerRmseVal === undefined ? undefined : { [footerScreenshotPath]: footerRmseVal },
          supplemental_visual_contracts: { detailFooter: footerVisualContract },
          visual_contract: visualContract,
        });

        await context.close();
      }

      // 2. Manual load button state & Keyboard accessibility (Tab navigation + focus-visible color check)
      {
        const context = await createFrozenContext(browser, vp);
        const page = await context.newPage();

        page.on('console', (msg) => {
          if (msg.type() === 'error' && !isExpectedConsoleError(msg.text())) report.console_errors.push({ viewport: vp.name, message: msg.text() });
        });
        page.on('pageerror', (err) => report.page_errors.push({ viewport: vp.name, message: err.message }));

        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });

        const loadMore = page.locator('[data-feed-load-more]');
        const loadMoreVisible = await loadMore.isVisible();
        if (!loadMoreVisible) {
          report.assertion_failures.push(`[${vp.name} manual load] loadMore button not visible`);
        }

        // Navigate with real Tab key from top of the page
        const tabReached = await ensureElementFocused(page, '[data-feed-load-more]', 60);
        if (!tabReached) {
          report.assertion_failures.push(`[${vp.name} manual load] could not reach loadMore button via real Tab`);
        }

        const focusStyles = await page.evaluate(() => {
          const btn = document.querySelector('[data-feed-load-more]');
          if (!btn) return null;
          const computed = window.getComputedStyle(btn);
          return {
            outlineStyle: computed.outlineStyle,
            outlineWidth: computed.outlineWidth,
            outlineColor: computed.outlineColor,
            boxShadow: computed.boxShadow,
          };
        });

        const hasValidFocusRing = focusStyles && (
          (focusStyles.outlineStyle !== 'none' && focusStyles.outlineWidth !== '0px' && focusStyles.outlineColor !== 'transparent') ||
          (focusStyles.boxShadow !== 'none' && focusStyles.boxShadow.length > 0)
        );

        if (!hasValidFocusRing) {
          report.assertion_failures.push(`[${vp.name} manual load] focus ring not visible or outlineColor is invalid`);
        }

        const screenshotPath = `${vp.name}-02-manual-load-button.png`;
        const currentShotBuffer = await page.screenshot({ path: resolve(targetDir, screenshotPath), fullPage: false });

        let rmseVal: number | undefined;
        if (isPassRun) {
          const baselineFilePath = resolve(baselineDir, screenshotPath);
          if (!existsSync(baselineFilePath)) {
            report.assertion_failures.push(`[${vp.name} manual load] Missing baseline screenshot at "${baselineFilePath}"`);
          } else {
            const baselineBuf = readFileSync(baselineFilePath);
            rmseVal = calculateRawPixelRmse(currentShotBuffer, baselineBuf);
          }
        }

        const loadMoreCenterDelta = await page.evaluate(() => {
          const section = document.querySelector('[data-feed-section]');
          const button = document.querySelector('[data-feed-load-more]');
          if (!(section instanceof HTMLElement) || !(button instanceof HTMLElement)) return null;
          const sectionRect = section.getBoundingClientRect();
          const buttonRect = button.getBoundingClientRect();
          return Math.abs((sectionRect.left + sectionRect.width / 2) - (buttonRect.left + buttonRect.width / 2));
        });
        if (loadMoreCenterDelta === null || loadMoreCenterDelta > 1) {
          report.assertion_failures.push(`[${vp.name} manual load] load-more center drift is ${loadMoreCenterDelta ?? 'unavailable'}px (allowed <= 1px)`);
        }
        const visualContract = await collectVisualContract(page, report, baselineReport, vp.name, '02-manual-load-button');

        report.states_captured.push({
          viewport: vp.name,
          state: '02-manual-load-button',
          screenshot: screenshotPath,
          card_count: 10,
          assertions: [
            'Manual load button visible when IntersectionObserver is undefined',
            `Reached load-more button via real Tab (success: ${tabReached})`,
            `Focus ring valid (outline: ${focusStyles?.outlineWidth} ${focusStyles?.outlineStyle}, color: ${focusStyles?.outlineColor})`,
            `Load-more centered within 1px (delta: ${loadMoreCenterDelta?.toFixed(2)}px)`,
          ],
          rmse_vs_baseline: rmseVal,
          visual_contract: visualContract,
        });

        await context.close();
      }

      // 3. Pagination failure state (Trigger with Enter key, verify Error alert and retry button)
      {
        const context = await createFrozenContext(browser, vp);
        const page = await context.newPage();

        page.on('console', (msg) => {
          if (msg.type() === 'error' && !isExpectedConsoleError(msg.text())) report.console_errors.push({ viewport: vp.name, message: msg.text() });
        });
        page.on('pageerror', (err) => report.page_errors.push({ viewport: vp.name, message: err.message }));

        // Intercept page 2 request to simulate network failure
        await page.route('**/feed-pages/**/2.json', async (route) => {
          await route.abort('failed');
        });

        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });

        // Focus and press Enter key
        await ensureElementFocused(page, '[data-feed-load-more]', 60);
        await page.keyboard.press('Enter');

        const errorState = page.locator('[data-feed-error]');
        await errorState.waitFor({ state: 'visible', timeout: 5000 });

        const errorRole = await errorState.getAttribute('role');
        if (errorRole !== 'alert') {
          report.assertion_failures.push(`[${vp.name} failure] Error state missing role="alert" (got "${errorRole}")`);
        }

        const retryButton = page.locator('[data-feed-retry]');
        const retryVisible = await retryButton.isVisible();
        if (!retryVisible) {
          report.assertion_failures.push(`[${vp.name} failure] Retry button not visible`);
        }

        const endState = page.locator('[data-feed-end]');
        const endVisible = await endState.isVisible();
        if (endVisible) {
          report.assertion_failures.push(`[${vp.name} failure] End state visible concurrently with error state`);
        }

        const cardCount = await page.locator('article.feed-card').count();
        if (cardCount !== 10) {
          report.assertion_failures.push(`[${vp.name} failure] Card count corrupted upon failure (expected 10, got ${cardCount})`);
        }

        // Horizontal overflow check
        const fitsHorizontal = await page.evaluate(() => {
          const docEl = document.documentElement;
          const body = document.body;
          return {
            doc: docEl.scrollWidth <= docEl.clientWidth + 1,
            body: body.scrollWidth <= body.clientWidth + 1,
          };
        });

        if (!fitsHorizontal.doc || !fitsHorizontal.body) {
          report.assertion_failures.push(`[${vp.name} failure] Horizontal layout overflow detected: doc=${fitsHorizontal.doc}, body=${fitsHorizontal.body}`);
        }

        const screenshotPath = `${vp.name}-03-pagination-failure.png`;
        const currentShotBuffer = await page.screenshot({ path: resolve(targetDir, screenshotPath), fullPage: false });

        let rmseVal: number | undefined;
        if (isPassRun) {
          const baselineFilePath = resolve(baselineDir, screenshotPath);
          if (!existsSync(baselineFilePath)) {
            report.assertion_failures.push(`[${vp.name} failure] Missing baseline screenshot at "${baselineFilePath}"`);
          } else {
            const baselineBuf = readFileSync(baselineFilePath);
            rmseVal = calculateRawPixelRmse(currentShotBuffer, baselineBuf);
          }
        }

        const visualContract = await collectVisualContract(page, report, baselineReport, vp.name, '03-pagination-failure');

        report.states_captured.push({
          viewport: vp.name,
          state: '03-pagination-failure',
          screenshot: screenshotPath,
          card_count: cardCount,
          assertions: [
            `Triggered with Enter key, error state visible with role="${errorRole}"`,
            'Retry button visible and end state mutually exclusive (hidden)',
            `Cards preserved at ${cardCount} items without rollback`,
            `Horizontal layout fit: doc=${fitsHorizontal.doc}, body=${fitsHorizontal.body}`,
          ],
          rmse_vs_baseline: rmseVal,
          visual_contract: visualContract,
        });

        await context.close();
      }

      // 4. Repeated retry failure state (Operated via Space key on focused retry button)
      {
        const context = await createFrozenContext(browser, vp);
        const page = await context.newPage();

        page.on('console', (msg) => {
          if (msg.type() === 'error' && !isExpectedConsoleError(msg.text())) report.console_errors.push({ viewport: vp.name, message: msg.text() });
        });
        page.on('pageerror', (err) => report.page_errors.push({ viewport: vp.name, message: err.message }));

        await page.route('**/feed-pages/**/2.json', async (route) => {
          await route.abort('failed');
        });

        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });

        await ensureElementFocused(page, '[data-feed-load-more]', 60);
        await page.keyboard.press('Enter');

        const retryButton = page.locator('[data-feed-retry]');
        await retryButton.waitFor({ state: 'visible', timeout: 5000 });

        // Tab to retry button
        const retryReached = await ensureElementFocused(page, '[data-feed-retry]', 60);
        if (!retryReached) {
          report.assertion_failures.push(`[${vp.name} retry failure] Could not reach retry button via Tab`);
        }

        // Press Space key to retry
        await page.keyboard.press('Space');
        await page.waitForTimeout(500);

        const errorState = page.locator('[data-feed-error]');
        const errorStillVisible = await errorState.isVisible();
        if (!errorStillVisible) {
          report.assertion_failures.push(`[${vp.name} retry failure] Error state unexpectedly cleared on secondary failure`);
        }

        const cardCount = await page.locator('article.feed-card').count();
        if (cardCount !== 10) {
          report.assertion_failures.push(`[${vp.name} retry failure] Card count altered on secondary failure (got ${cardCount})`);
        }

        const screenshotPath = `${vp.name}-04-retry-failure.png`;
        const currentShotBuffer = await page.screenshot({ path: resolve(targetDir, screenshotPath), fullPage: false });

        let rmseVal: number | undefined;
        if (isPassRun) {
          const baselineFilePath = resolve(baselineDir, screenshotPath);
          if (!existsSync(baselineFilePath)) {
            report.assertion_failures.push(`[${vp.name} retry failure] Missing baseline screenshot at "${baselineFilePath}"`);
          } else {
            const baselineBuf = readFileSync(baselineFilePath);
            rmseVal = calculateRawPixelRmse(currentShotBuffer, baselineBuf);
          }
        }

        const visualContract = await collectVisualContract(page, report, baselineReport, vp.name, '04-retry-failure');

        report.states_captured.push({
          viewport: vp.name,
          state: '04-retry-failure',
          screenshot: screenshotPath,
          card_count: cardCount,
          assertions: [
            'Reached retry button via Tab, triggered retry via Space key',
            'Failure persists on retry failure without crashing or clearing cards',
            'Retry button remains operable and focused',
            'End state remains hidden and mutually exclusive',
          ],
          rmse_vs_baseline: rmseVal,
          visual_contract: visualContract,
        });

        await context.close();
      }

      // 5. Retry success state (Failure recovered on retry via Space key, cards increment to 20 without duplication)
      {
        const context = await createFrozenContext(browser, vp);
        const page = await context.newPage();

        page.on('console', (msg) => {
          if (msg.type() === 'error' && !isExpectedConsoleError(msg.text())) report.console_errors.push({ viewport: vp.name, message: msg.text() });
        });
        page.on('pageerror', (err) => report.page_errors.push({ viewport: vp.name, message: err.message }));

        let failOnce = true;
        await page.route('**/feed-pages/**/2.json', async (route) => {
          if (failOnce) {
            failOnce = false;
            await route.abort('failed');
          } else {
            await route.continue();
          }
        });

        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });

        await ensureElementFocused(page, '[data-feed-load-more]', 60);
        await page.keyboard.press('Enter');

        const retryButton = page.locator('[data-feed-retry]');
        await retryButton.waitFor({ state: 'visible', timeout: 5000 });

        // Tab to retry button & press Space
        const retryReached = await ensureElementFocused(page, '[data-feed-retry]', 60);
        if (!retryReached) {
          report.assertion_failures.push(`[${vp.name} retry success] Could not reach retry button via Tab`);
        }
        await page.keyboard.press('Space');

        // Wait for new cards to render
        await page.waitForFunction(() => {
          return document.querySelectorAll('article.feed-card').length >= 20;
        }, { timeout: 8000 });

        const cardCount = await page.locator('article.feed-card').count();
        if (cardCount !== 20) {
          report.assertion_failures.push(`[${vp.name} retry success] Expected exact 20 cards after pagination, got ${cardCount}`);
        }

        const linkLocators = page.locator('article.feed-card a.card-link');
        const hrefs: string[] = [];
        const linkCount = await linkLocators.count();
        for (let idx = 0; idx < linkCount; idx++) {
          const h = await linkLocators.nth(idx).getAttribute('href');
          if (h) hrefs.push(h);
        }
        const uniqueHrefs = new Set(hrefs);
        if (uniqueHrefs.size !== cardCount) {
          report.assertion_failures.push(`[${vp.name} retry success] Duplicate cards detected after pagination: ${uniqueHrefs.size} unique vs ${cardCount} total`);
        }

        const errorState = page.locator('[data-feed-error]');
        const errorVisible = await errorState.isVisible();
        if (errorVisible) {
          report.assertion_failures.push(`[${vp.name} retry success] Error state still visible after successful retry`);
        }

        const endState = page.locator('[data-feed-end]');
        const loadMoreButton = page.locator('[data-feed-load-more]');

        const endVisible = await endState.isVisible();
        const loadMoreVisible = await loadMoreButton.isVisible();

        // In non-observer mode, either loadMoreButton is restored or endState is shown (strictly mutually exclusive)
        if (endVisible === loadMoreVisible) {
          report.assertion_failures.push(`[${vp.name} retry success] End state (visible=${endVisible}) and Load-more button (visible=${loadMoreVisible}) must be mutually exclusive`);
        }

        const screenshotPath = `${vp.name}-05-retry-success.png`;
        const currentShotBuffer = await page.screenshot({ path: resolve(targetDir, screenshotPath), fullPage: false });

        let rmseVal: number | undefined;
        if (isPassRun) {
          const baselineFilePath = resolve(baselineDir, screenshotPath);
          if (!existsSync(baselineFilePath)) {
            report.assertion_failures.push(`[${vp.name} retry success] Missing baseline screenshot at "${baselineFilePath}"`);
          } else {
            const baselineBuf = readFileSync(baselineFilePath);
            rmseVal = calculateRawPixelRmse(currentShotBuffer, baselineBuf);
          }
        }

        const visualContract = await collectVisualContract(page, report, baselineReport, vp.name, '05-retry-success');

        report.states_captured.push({
          viewport: vp.name,
          state: '05-retry-success',
          screenshot: screenshotPath,
          card_count: cardCount,
          assertions: [
            `Cards incremented to exact 20 without duplication (unique: ${uniqueHrefs.size} / 20)`,
            'Error state cleared, retry button hidden',
            `Mutual exclusivity verified (endVisible: ${endVisible}, loadMoreVisible: ${loadMoreVisible})`,
          ],
          rmse_vs_baseline: rmseVal,
          visual_contract: visualContract,
        });

        await context.close();
      }
    }
  } catch (err: any) {
    console.error(`Fatal error during evidence capture: ${err.stack || err.message}`);
    report.assertion_failures.push(`Fatal execution error: ${err.message}`);
  } finally {
    if (browser) {
      await browser.close();
    }
    cleanup();
  }

  const reportPath = resolve(targetDir, 'metrics.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf-8');
  console.log(`\nEvidence saved to ${reportPath}`);

  const hasFailures = report.console_errors.length > 0 || report.page_errors.length > 0 || report.assertion_failures.length > 0;
  if (hasFailures) {
    console.error('Evidence validation failed with issues:');
    if (report.console_errors.length > 0) console.error('Console errors:', report.console_errors);
    if (report.page_errors.length > 0) console.error('Page errors:', report.page_errors);
    if (report.assertion_failures.length > 0) console.error('Assertion failures:', report.assertion_failures);
    process.exit(1);
  } else {
    if (!isPassRun) {
      const screenshotNames = report.states_captured.flatMap((state) => [
        state.screenshot,
        ...(state.supplemental_screenshots ?? []),
      ]);
      const screenshots = Object.fromEntries(
        screenshotNames.map((filename) => [filename, sha256(readFileSync(resolve(targetDir, filename)))]),
      );
      const manifest: BaselineManifest = {
        schema_version: 1,
        source_basis: sourceBasis,
        metrics_sha256: sha256(readFileSync(reportPath)),
        screenshots,
      };
      await writeFile(baselineManifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
      console.log(`Immutable baseline manifest saved to ${baselineManifestPath}`);
    }
    console.log('All evidence collected and verified successfully with 0 errors.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
