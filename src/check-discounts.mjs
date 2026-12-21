import { enabledFor, notificationPreferences } from "./notification-controls.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CACHE_TTL_MS, CITY, PATHS, cityDataPaths, cityKey, cityLabel, isDefaultCity, notificationsEnabledFor } from "./config.mjs";
import { diffSnapshots, interestingOfferIndex, isInterestingOffer, offerIndex, offerStableKey } from "./diff.mjs";
import { isSnapshotFresh } from "./wolt-api.mjs";
import { createMonitorSource } from "./monitor-source.mjs";
import { formatTelegramMessage, sendTelegramMessage } from "./telegram.mjs";
import { offerScore, sortOffersByValue } from "./offer-value.mjs";
import { buildSeoSite } from "./build-seo-site.mjs";
import { syncCatalogStats } from "./sync-catalog-stats.mjs";
import { runCityScans } from "./parallel-city-scans.mjs";
import {
  compactChangeLog,
  compactChangesDocument,
  compactCitiesIndex,
  compactNotifiedState,
  compactOfferRecord,
  compactSnapshot,
  jsonText,
} from "./public-snapshot.mjs";

async function main() {
  const monitor = createMonitorSource();
  const settings = await notificationPreferences();
  const catalog = await loadOrFetchCityCatalog(monitor);
  const cities = catalog.cities ?? [];
  const selectedCityIds = cityIdsToCheck(cities);
  const selectedCities = selectedCityIds.map((cityId) => {
    const city = findCity(cities, cityId);
    if (!city) {
      throw new Error('Unknown city "' + cityId + '". Use country/slug like "ltu/vilnius" or a city key like "ltu-vilnius".');
    }
    return city;
  });
  // City files are independent; shared index and SEO write only after all settle.
  const requestedParallelism = Number(process.env.WOLT_SCAN_CONCURRENCY || 1);
  const concurrency = Number.isInteger(requestedParallelism)
    ? Math.max(1, Math.min(3, requestedParallelism)) : 1;
  const { results, failures } = await runCityScans(
    selectedCities, (city) => checkCity(city, settings, monitor), { concurrency },
  );
  for (const failure of failures) {
    console.error("City scan failed (" + failure.cityId.id + "): " + failure.error.message);
  }
  if (!results.length && failures.length) {
    throw new AggregateError(failures.map((f) => f.error), "All requested city scans failed");
  }

  await writeCatalog(catalog);
  await writeCitiesIndex(catalog, results);
  await syncCatalogStats();
  const seo = await buildSeoSite();

  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(), cacheTtlMs: CACHE_TTL_MS,
    concurrency, cities: results,
    failures: failures.map((f) => ({ cityId: f.cityId.id, message: f.error.message })),
    seo,
  }, null, 2));
}

async function checkCity(city, settings, monitor) {
  const paths = cityDataPaths(city);
  const notificationsEnabled = settings.available && enabledFor(city.id, notificationsEnabledFor(city), settings.preferences);
  const previousRaw = (await readJsonIfExists(paths.latest)) ?? (isDefaultCity(city) ? await readJsonIfExists(PATHS.latest) : null);
  const previous = previousRaw ? compactSnapshot(previousRaw) : null;
  const notifiedRaw = compactNotifiedState((await readJsonIfExists(paths.notified)) ?? { activeOffers: [] });
  // Migrate notified records that used Wolt's sometimes-changing campaign ID
  // to the same text-based key as the current snapshot, avoiding a one-time
  // wave of duplicate "new" alerts after the key algorithm changes.
  const notified = {
    ...notifiedRaw,
    activeOffers: (notifiedRaw.activeOffers ?? []).map((offer) => ({
      ...offer,
      stableKey: offerStableKey(offer.venue, offer),
    })),
  };

  // A schema upgrade must not reuse a fresh, pre-rating snapshot.
  if (process.env.FORCE_WRITE !== "true" && previous?.schemaVersion === 2 &&
      isSnapshotFresh(previous)) {
    return cityResult(city, previous, {
      cacheHit: true,
      appeared: 0,
      disappeared: 0,
      interestingAppeared: 0,
      interestingEnded: 0,
      wroteFiles: false,
      telegram: { skipped: true, reason: `Cached data is fresh for ${Math.round(CACHE_TTL_MS / 60000)} minutes` },
    });
  }

  let current;
  try {
    current = compactSnapshot(await monitor.snapshot(city, { force: process.env.FORCE_WRITE === "true" }));
    if (previous?.schemaVersion === 2 && Date.parse(current.generatedAt) <= Date.parse(previous.generatedAt)) {
      return cityResult(city, previous, { cacheHit: true, appeared: 0, disappeared: 0, interestingAppeared: 0, interestingEnded: 0, wroteFiles: false, telegram: { skipped: true, reason: "VPS snapshot has already been published" } });
    }
  } catch (error) {
    if (!previous) throw error;

    const generatedAt = new Date().toISOString();
    const fetchError = { message: error.message, at: generatedAt };
    const changes = {
      generatedAt,
      previousGeneratedAt: previous.generatedAt,
      counts: previous.counts,
      appeared: [],
      disappeared: [],
      interestingAppeared: [],
      interestingDisappeared: [],
      fetchError,
    };

    await writeJson(paths.changes, compactChangesDocument({
      ...changes,
      newInteresting: [],
      endedNotified: [],
      notifiedSummary: { newInteresting: 0, endedNotified: 0 },
    }));
    await appendChangeLog(paths.log, changes, { newInteresting: [], endedNotified: [], fetchError });

    return cityResult(city, previous, {
      cacheHit: false,
      fetchError,
      appeared: 0,
      disappeared: 0,
      interestingAppeared: 0,
      interestingEnded: 0,
      wroteFiles: true,
      telegram: { skipped: true, reason: `Wolt API fetch failed; kept previous snapshot: ${error.message}` },
    });
  }

  const changes = diffSnapshots(previous, current);
  const currentOffers = offerIndex(current);
  const currentInteresting = interestingOfferIndex(current);
  const notifiedByKey = new Map((notified.activeOffers ?? []).filter((offer) => offer.stableKey).map((offer) => [offer.stableKey, offer]));
  const newInteresting = sortOffersByValue(changes.interestingAppeared.filter((offer) => !notifiedByKey.has(offer.stableKey)));
  const endedNotified = sortOffersByValue([...notifiedByKey.values()].filter((offer) => !currentOffers.has(offer.stableKey) && isInterestingOffer(offer)));
  const hasChanges =
    process.env.FORCE_WRITE === "true" ||
    !previous ||
    changes.appeared.length > 0 ||
    changes.disappeared.length > 0 ||
    previous.counts?.promotionsUniqueVenues !== current.counts.promotionsUniqueVenues ||
    previous.counts?.restaurantsUniqueVenues !== current.counts.restaurantsUniqueVenues;

  await writeJson(paths.latest, current);

  if (hasChanges) {
    await writeJson(paths.changes, compactChangesDocument({
      ...changes,
      newInteresting,
      endedNotified,
      notifiedSummary: {
        newInteresting: newInteresting.length,
        endedNotified: endedNotified.length,
      },
    }));
    await appendChangeLog(paths.log, changes, { newInteresting, endedNotified });
  }

  const shouldNotify = notificationsEnabled && Boolean(previous) && (newInteresting.length > 0 || endedNotified.length > 0);
  let telegram = {
    skipped: true,
    reason: notificationsEnabled
      ? previous ? "No new interesting offers" : "Baseline created; no previous snapshot"
      : "Notifications are disabled for this city",
  };

  if (shouldNotify) {
    telegram = await sendTelegramMessage(formatTelegramMessage({
      city,
      appeared: newInteresting,
      ended: endedNotified,
      allAppeared: changes.appeared.length,
      allDisappeared: changes.disappeared.length,
    }), city, settings.controlChatId);
  }

  if (shouldNotify && telegram.skipped === false) {
    await writeJson(paths.notified, buildNotifiedState({
      previous: notified,
      currentInteresting,
      appeared: newInteresting,
      ended: endedNotified,
      generatedAt: current.generatedAt,
    }));
  } else if (!shouldNotify && notifiedByKey.size) {
    await writeJson(paths.notified, buildNotifiedState({
      previous: notified,
      currentInteresting,
      appeared: [],
      ended: [],
      generatedAt: current.generatedAt,
    }));
  }

  return cityResult(city, current, {
    cacheHit: false,
    appeared: changes.appeared.length,
    disappeared: changes.disappeared.length,
    interestingAppeared: newInteresting.length,
    interestingEnded: endedNotified.length,
    wroteFiles: true,
    telegram,
  });
}

function cityIdsToCheck(cities) {
  if (process.env.WOLT_ALL_CITIES === "true") return cities.map((city) => city.id);
  return (process.env.WOLT_CITIES || process.env.WOLT_CITY || CITY.id)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

// Catalog data changes slowly. Refresh it daily, not for every selected-city
// scan, and retain the last known good catalog during transient Wolt errors.
const CITY_CATALOG_REFRESH_MS = 24 * 60 * 60 * 1000;

async function loadOrFetchCityCatalog(monitor) {
  const existing = await readJsonIfExists(PATHS.cityCatalog);
  const lastAttempt = Date.parse(existing?.lastRefreshAttemptAt ?? existing?.generatedAt ?? "");
  const cachedFresh = existing?.cities?.length &&
    Number.isFinite(lastAttempt) && Date.now() - lastAttempt < CITY_CATALOG_REFRESH_MS;

  if (cachedFresh && process.env.WOLT_REFRESH_CITY_CATALOG !== "true") {
    return existing;
  }

  try {
    return await monitor.catalog();
  } catch (error) {
    if (!existing?.cities?.length) throw error;
    console.warn("City catalog refresh failed; keeping last known good catalog for another 24h:", error.message);
    return { ...existing, lastRefreshAttemptAt: new Date().toISOString() };
  }
}

function findCity(cities, id) {
  return cities.find((city) => city.id === id || city.key === id || city.slug === id && isDefaultCity(city));
}

async function writeCatalog(catalog) {
  await writeJson(PATHS.cityCatalog, catalog);
}

async function writeCitiesIndex(catalog, results) {
  const byId = new Map(results.map((result) => [result.id, result]));
  const existing = compactCitiesIndex((await readJsonIfExists(PATHS.cities)) ?? { cities: [] });
  const existingById = new Map((existing.cities ?? []).map((city) => [city.id, city]));

  const cities = (catalog.cities ?? []).map((city) => {
    const result = byId.get(city.id);
    const previous = existingById.get(city.id);
    const latestPath = isDefaultCity(city) ? "data/latest.json" : `data/cities/${cityKey(city)}/latest.json`;
    return {
      id: city.id,
      key: cityKey(city),
      slug: city.slug,
      name: city.name,
      country: city.country,
      countryCode2: city.countryCode2,
      lat: city.lat,
      lon: city.lon,
      label: cityLabel(city),
      latestPath,
      updatedAt: result?.generatedAt ?? previous?.updatedAt ?? null,
      counts: result?.counts ?? previous?.counts ?? null,
    };
  });

  await writeJson(PATHS.cities, compactCitiesIndex({
    generatedAt: new Date().toISOString(),
    defaultCityId: CITY.id,
    cacheTtlMs: CACHE_TTL_MS,
    totalCities: catalog.totalCities ?? cities.length,
    cities,
  }));
}

function cityResult(city, snapshot, extra) {
  return {
    id: city.id,
    name: city.name,
    country: city.country,
    label: cityLabel(city),
    generatedAt: snapshot.generatedAt,
    counts: snapshot.counts,
    ...extra,
  };
}

function buildNotifiedState({ previous, currentInteresting, appeared, ended, generatedAt }) {
  const endedKeys = new Set(ended.map((offer) => offer.stableKey));
  const byKey = new Map();

  for (const previousOffer of previous.activeOffers ?? []) {
    const currentOffer = currentInteresting.get(previousOffer.stableKey);
    if (!endedKeys.has(previousOffer.stableKey) && currentOffer) {
      byKey.set(previousOffer.stableKey, notifiedOfferRecord(currentOffer, {
        firstNotifiedAt: previousOffer.firstNotifiedAt ?? generatedAt,
        lastSeenAt: generatedAt,
      }));
    }
  }

  for (const offer of appeared) {
    byKey.set(offer.stableKey, notifiedOfferRecord(offer, {
      firstNotifiedAt: generatedAt,
      lastSeenAt: generatedAt,
    }));
  }

  return compactNotifiedState({
    updatedAt: generatedAt,
    activeOffers: [...byKey.values()].sort((a, b) =>
      offerScore(b) - offerScore(a) || a.venue.name.localeCompare(b.venue.name, "en")),
  });
}

function notifiedOfferRecord(offer, { firstNotifiedAt, lastSeenAt }) {
  return compactOfferRecord({ ...offer, firstNotifiedAt, lastSeenAt });
}

async function readJsonIfExists(path) {
  try {
    return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonText(value), "utf8");
}

async function appendChangeLog(path, changes, notification = {}) {
  const existing = (await readJsonIfExists(path)) ?? [];
  const newInteresting = notification.newInteresting ?? changes.interestingAppeared;
  const endedNotified = notification.endedNotified ?? [];
  const entry = {
    generatedAt: changes.generatedAt,
    previousGeneratedAt: changes.previousGeneratedAt,
    appeared: changes.appeared.length,
    disappeared: changes.disappeared.length,
    interestingAppeared: changes.interestingAppeared.length,
    notifiedNew: newInteresting.length,
    notifiedEnded: endedNotified.length,
    fetchError: notification.fetchError ?? changes.fetchError ?? null,
    interesting: newInteresting,
    ended: endedNotified,
  };
  await writeJson(path, compactChangeLog([entry, ...existing], 100));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
