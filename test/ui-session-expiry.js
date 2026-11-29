#!/usr/bin/env node
/**
 * Regression test: a dead session must surface the PIN gate with EXACTLY ONE toast.
 *
 * Guards the bug where apiFetch() showed "Sesi berakhir..." and the caller then also
 * showed "Gagal memuat mesin: Akses ditolak..." — two stacked red banners on mobile.
 *
 * Requires Playwright (not a runtime dep of the app):
 *   npm i -g playwright  /  or point PLAYWRIGHT_PATH at a node_modules dir that has it
 * Usage:
 *   BASE=https://bf.rndsa.cyou BOXD_PIN=... node test/ui-session-expiry.js
 */
const path = require('path');

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    'playwright',
    '/root/lokacity/node_modules/playwright'
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (e) {}
  }
  throw new Error('Playwright not found. Set PLAYWRIGHT_PATH to a dir containing playwright.');
}

const { chromium } = loadPlaywright();
const BASE = process.env.BASE || 'http://127.0.0.1:7070';
const PIN = process.env.BOXD_PIN;
const CHROME = process.env.CHROME_PATH || undefined;

if (!PIN) {
  console.error('BOXD_PIN env var required.');
  process.exit(2);
}

(async () => {
  const launchOpts = { args: ['--no-sandbox'] };
  if (CHROME) launchOpts.executablePath = CHROME;

  const browser = await chromium.launch(launchOpts);
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  const page = await ctx.newPage();
  let failures = 0;
  const check = (label, ok, detail = '') => {
    console.log(`${ok ? '  ✓' : '  ✗'} ${label}${detail ? ' — ' + detail : ''}`);
    if (!ok) failures += 1;
  };

  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.fill('#pinInput', PIN);
    await page.click('#pinSubmitBtn');
    await page.waitForTimeout(2500);
    check('login succeeds (gate hidden)', !(await page.locator('#securityGate').isVisible()));

    // Record every toast from here on
    await page.evaluate(() => {
      window.__toasts = [];
      const c = document.getElementById('toastContainer');
      new MutationObserver(muts => {
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && n.classList.contains('toast')) window.__toasts.push(n.textContent.trim());
          }
        }
      }).observe(c, { childList: true });
    });

    // Invalidate the session (tampered signature keeps the same cookie shape)
    const c = (await ctx.cookies()).find(x => x.name === 'boxd_session');
    const domain = new URL(BASE).hostname;
    await ctx.clearCookies();
    await ctx.addCookies([{
      name: 'boxd_session', value: c.value.slice(0, -6) + 'AAA111',
      domain, path: '/', httpOnly: true,
      secure: BASE.startsWith('https:'), sameSite: 'Lax'
    }]);

    await page.click('#syncTelemetryBtn').catch(() => {});
    await page.waitForTimeout(5000);

    const toasts = await page.evaluate(() => window.__toasts);
    check('PIN gate reshown on 401', await page.locator('#securityGate').isVisible());
    check('exactly ONE toast (no stacked errors)', toasts.length === 1, `got ${toasts.length}: ${JSON.stringify(toasts)}`);
    check('toast is the session-expired message', /Sesi berakhir/i.test(toasts[0] || ''), toasts[0] || '(none)');

    // Dead cookie must be dropped so the next request isn't rejected again
    const remaining = (await ctx.cookies()).filter(x => x.name === 'boxd_session' && x.value);
    check('dead cookie cleared', remaining.length === 0, remaining.map(x => `len=${x.value.length}`).join(','));

    // Re-login must work on the first try
    await page.fill('#pinInput', PIN);
    await page.click('#pinSubmitBtn');
    await page.waitForTimeout(3000);
    check('re-login succeeds first try', !(await page.locator('#securityGate').isVisible()));

    // And survive a reload (no repeated "Sesi berakhir")
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(2500);
    check('session persists across reload', !(await page.locator('#securityGate').isVisible()));
  } finally {
    await browser.close();
  }

  if (failures) {
    console.error(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nSession-expiry UI regression: PASS');
})().catch(e => {
  console.error('FATAL', e.message);
  process.exit(1);
});
