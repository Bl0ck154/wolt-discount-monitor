import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("production updater keeps the normal monitor path dependency-free", async () => {
  const workflow = await readFile(new URL("../.github/workflows/check-discounts.yml", import.meta.url), "utf8");
  const testCount = (workflow.match(/- name: Run tests[\s\S]*?run: node --test/g) ?? []).length;

  assert.equal(testCount, 1, "only the GitHub-hosted monitor should run tests");
  assert.ok(workflow.includes("default: \"ltu/vilnius,deu/frankfurt\""), "scheduled monitor must include Frankfurt and Vilnius");
  assert.doesNotMatch(workflow, /WOLT_CITIES:.*deu\/nuremberg/, "scheduled scans must exclude Nuremberg");
  assert.ok(workflow.includes("inputs.cities || 'ltu/vilnius,deu/frankfurt'"));
  assert.doesNotMatch(workflow, /^  schedule:/m, "external timer is the only schedule owner");
  assert.match(workflow, /runs-on: ubuntu-latest/, "monitor must run on GitHub infrastructure");
  assert.doesNotMatch(workflow, /self-hosted/, "the update workflow must never require a self-hosted runner");
  assert.ok(workflow.includes("uses: ./.github/workflows/deploy-pages.yml"), "updated data must trigger Pages");
  assert.ok(workflow.includes("if: needs.cloud.outputs.changed == 'true'"), "Pages should run only when data changed");
  assert.doesNotMatch(workflow, /run: npm ci/, "production monitor must not depend on npm registry availability");
  assert.doesNotMatch(workflow, /SCRAPERAPI/i);
  assert.ok(workflow.includes("WOLT_API_BASE_URL: ${{ secrets.WOLT_API_BASE_URL }}"));
  assert.ok(workflow.includes("WOLT_NOTIFICATION_SECRET:"));
  assert.doesNotMatch(workflow, /Wolt connectivity preflight/, "avoid a spare Wolt request on every scan");
  assert.match(workflow, /WOLT_REFRESH_CITY_CATALOG: "false"/, "reuse Wolt city catalog during normal scans");
});

test("city catalog uses a daily cache and survives transient upstream failures", async () => {
  const source = await readFile(new URL("../src/check-discounts.mjs", import.meta.url), "utf8");
  assert.match(source, /CITY_CATALOG_REFRESH_MS = 24 \* 60 \* 60 \* 1000/);
  assert.match(source, /cachedFresh && process\.env\.WOLT_REFRESH_CITY_CATALOG !== "true"/);
  assert.match(source, /if \(!existing\?\.cities\?\.length\) throw error/);
  assert.match(source, /lastRefreshAttemptAt: new Date\(\)\.toISOString\(\)/);
  const fetcher = await readFile(new URL("../src/wolt-cities.mjs", import.meta.url), "utf8");
  assert.match(fetcher, /maxAttempts: 2, retryBaseMs: 60_000/);
  assert.match(source, /monitor\.catalog\(\)/);
  assert.match(source, /monitor\.snapshot\(city/);
  assert.match(source, /async function checkCity\(city, settings, monitor\)/);
  assert.doesNotMatch(source, /await fetchCityData\(|await fetchWoltCityCatalog\(/);
});

test("direct Wolt fetch loads and runs without installed npm packages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wolt-runtime-"));
  try {
    await cp(new URL("../src/wolt-api.mjs", import.meta.url), join(dir, "wolt-api.mjs"));
    await cp(new URL("../src/config.mjs", import.meta.url), join(dir, "config.mjs"));
    await cp(new URL("../src/upstream-guard.mjs", import.meta.url), join(dir, "upstream-guard.mjs"));
    await cp(new URL("../src/proxyscrape-pool.mjs", import.meta.url), join(dir, "proxyscrape-pool.mjs"));
    await writeFile(join(dir, "package.json"), '{"type":"module"}\n', "utf8");

    const script = `
      import { fetchJson } from "./wolt-api.mjs";
      const result = await fetchJson("https://example.test", {
        maxAttempts: 1,
        proxyDispatcher: null,
        fetchImpl: async () => new Response('{"ok":true}', { status: 200 }),
      });
      if (result.ok !== true) process.exit(2);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, WOLT_PROXY_URL: "", WOLT_PROXYSCRAPE_ENABLED: "0", WOLT_PROXY_MODE: "direct-first" },
    });

    assert.equal(child.status, 0, child.stderr || child.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
