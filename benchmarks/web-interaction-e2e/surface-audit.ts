/** Automatic visible interactive control coverage auditor across visited Web surfaces. */
import type { Page } from 'playwright'

/** Per-region interactive control coverage summary. */
export interface RegionCoverage {
  readonly region: string
  readonly discovered: number
  readonly touched: number
  readonly uncoveredSample: readonly string[]
}

/** Full interactive surface coverage audit summary persisted with the benchmark report. */
export interface SurfaceAuditReport {
  readonly totalDiscovered: number
  readonly totalTouched: number
  readonly coveragePct: number
  readonly byRegion: readonly RegionCoverage[]
}

interface AuditWindow extends Window {
  __dshSurfaceAudit?: {
    scan(): void
    report(): SurfaceAuditReport
  }
}

/** Plain JS injected via addInitScript to avoid Vitest/esbuild transform helpers inside the browser. */
const SURFACE_AUDIT_SCRIPT = `(() => {
  const discovered = new Map();
  const touched = new Set();
  const SELECTOR = 'button, [role="tab"], [role="switch"], [role="combobox"], input, [contenteditable="true"]';

  function regionOf(el) {
    if (el.closest('[role="dialog"], [data-shortcut-modal]')) return 'modal';
    if (el.closest('[data-composer-dock]')) return 'dock';
    if (el.closest('[data-composer-card]')) return 'composer';
    if (el.closest('[data-rightbar-col]')) return 'rightbar';
    if (el.closest('[data-sidebar-col], aside, nav[aria-label*="Sidebar" i], [data-sidebar-root]')) return 'sidebar';
    if (el.closest('header')) return 'header';
    return 'main';
  }

  function labelOf(el) {
    const raw = el.getAttribute('aria-label')
      || el.getAttribute('placeholder')
      || el.getAttribute('title')
      || (el.textContent || '')
      || el.tagName.toLowerCase();
    return raw.replace(/\\s+/g, ' ').trim().slice(0, 48);
  }

  function keyOf(el) {
    const region = regionOf(el);
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const label = labelOf(el);
    return region + '::' + role + '::' + label;
  }

  function isVisible(el) {
    if (el.disabled) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.pointerEvents !== 'none';
  }

  function recordTouch(target) {
    if (!(target instanceof Element)) return;
    const ctrl = target.closest(SELECTOR);
    if (!ctrl) return;
    const key = keyOf(ctrl);
    if (!discovered.has(key)) {
      discovered.set(key, { region: regionOf(ctrl), label: labelOf(ctrl) });
    }
    touched.add(key);
  }

  window.addEventListener('click', (e) => recordTouch(e.target), { capture: true });
  window.addEventListener('keydown', (e) => recordTouch(e.target), { capture: true });
  window.addEventListener('input', (e) => recordTouch(e.target), { capture: true });

  window.__dshSurfaceAudit = {
    scan() {
      if (!document.body) return;
      for (const el of document.querySelectorAll(SELECTOR)) {
        if (!isVisible(el)) continue;
        const label = labelOf(el);
        if (!label) continue;
        const key = keyOf(el);
        if (!discovered.has(key)) {
          discovered.set(key, { region: regionOf(el), label });
        }
      }
    },
    report() {
      const regions = new Map();
      for (const [key, info] of discovered.entries()) {
        let bucket = regions.get(info.region);
        if (!bucket) {
          bucket = { region: info.region, discovered: 0, touched: 0, uncovered: [] };
          regions.set(info.region, bucket);
        }
        bucket.discovered += 1;
        if (touched.has(key)) bucket.touched += 1;
        else bucket.uncovered.push(info.label);
      }
      const byRegion = [...regions.values()]
        .sort((a, b) => a.region.localeCompare(b.region))
        .map(b => ({
          region: b.region,
          discovered: b.discovered,
          touched: b.touched,
          uncoveredSample: b.uncovered.slice(0, 8),
        }));
      const totalDiscovered = discovered.size;
      const totalTouched = touched.size;
      const coveragePct = totalDiscovered === 0 ? 100 : Math.round((totalTouched / totalDiscovered) * 1000) / 10;
      return { totalDiscovered, totalTouched, coveragePct, byRegion };
    },
  };
})();`

/**
 * Install the passive interactive-control surface auditor before initial navigation.
 * @param page - Playwright page to observe.
 */
export async function installSurfaceAudit(page: Page): Promise<void> {
  await page.addInitScript(SURFACE_AUDIT_SCRIPT)
}

/**
 * Record all currently visible interactive controls on the active screen into the auditor.
 * @param page - Playwright page showing an active view.
 */
export async function scanVisibleSurface(page: Page): Promise<void> {
  await page.evaluate(() => {
    ;(window as AuditWindow).__dshSurfaceAudit?.scan()
  })
}

/**
 * Collect the aggregated interactive surface coverage report across all scanned views.
 * @param page - Playwright page whose audit state to read.
 * @returns Region-by-region discovered vs. exercised interactive control summary.
 */
export async function collectSurfaceAudit(page: Page): Promise<SurfaceAuditReport> {
  return page.evaluate(() => {
    const api = (window as AuditWindow).__dshSurfaceAudit
    if (api === undefined) {
      return { totalDiscovered: 0, totalTouched: 0, coveragePct: 0, byRegion: [] }
    }
    api.scan()
    return api.report()
  })
}
