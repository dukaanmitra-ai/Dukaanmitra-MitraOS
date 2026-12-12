#!/usr/bin/env node
/**
 * Playwright + axe-core color-contrast verification script for core routes.
 * Usage:
 *   BASE_URL=http://127.0.0.1:3000 node scripts/a11y-contrast-check.mjs
 */
import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:3000";
const ROUTES = ["/", "/features", "/pricing", "/contact", "/faq", "/downloads"];
const AXE_CDN =
  "https://cdnjs.cloudflare.com/ajax/libs/axe-core/4.10.2/axe.min.js";

async function run() {
  const fs = await import("node:fs");
  const browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      (fs.existsSync("/usr/bin/google-chrome")
        ? "/usr/bin/google-chrome"
        : undefined),
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  const summary = [];
  let totalViolations = 0;

  try {
    for (const route of ROUTES) {
      const url = `${BASE_URL}${route}`;
      await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
      await page.waitForTimeout(500);

      // Inject axe-core from local node_modules if present, else CDN
      let loadedLocal = false;
      try {
        const axeModule = await import("axe-core");
        await page.addScriptTag({ content: axeModule.default.source });
        loadedLocal = true;
      } catch {
        // fallback to CDN
      }
      if (!loadedLocal) {
        await page.addScriptTag({ url: AXE_CDN });
      }

      const results = await page.evaluate(async () => {
        // @ts-ignore
        return await window.axe.run(document, {
          runOnly: { type: "rule", values: ["color-contrast"] },
        });
      });

      const violationNodes = results.violations.reduce(
        (acc, v) => acc + v.nodes.length,
        0,
      );
      totalViolations += violationNodes;
      summary.push({
        route,
        violations: violationNodes,
        details: results.violations.flatMap((v) =>
          v.nodes.map((n) => ({
            target: n.target.join(" "),
            html: n.html.slice(0, 140),
            summary: n.failureSummary,
          })),
        ),
      });
    }
  } finally {
    await browser.close();
  }

  console.log(JSON.stringify({ baseUrl: BASE_URL, totalViolations, summary }, null, 2));

  if (totalViolations > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("a11y-contrast-check failed:", err);
  process.exit(1);
});
