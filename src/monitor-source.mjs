import { timingSafeEqual } from "node:crypto";

export function monitorAuthorized(header, secret) {
  if (!secret) return false;
  const actual = Buffer.from(String(header ?? ""));
  const expected = Buffer.from("Bearer " + secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function validMonitorSnapshot(snapshot, cityId, { now = Date.now(), maxAgeMs = 3600000 } = {}) {
  const age = now - Date.parse(snapshot?.generatedAt ?? "");
  return snapshot?.schemaVersion === 2 && snapshot.city?.id === cityId &&
    Number.isFinite(age) && age >= -60000 && age < maxAgeMs &&
    Array.isArray(snapshot.venues) && Number.isInteger(snapshot.counts?.restaurantsUniqueVenues) &&
    snapshot.counts?.restaurantsUniqueVenues >= 0 &&
    snapshot.counts?.promotionsUniqueVenues === snapshot.venues.length;
}

export async function freshMonitorSnapshot({ city, cached, refresh, force = false, ttlMs = 3600000 }) {
  if (!force && validMonitorSnapshot(cached, city.id, { maxAgeMs: ttlMs })) {
    return { snapshot: cached, cacheStatus: "HIT" };
  }
  const snapshot = await refresh();
  if (!validMonitorSnapshot(snapshot, city.id, { maxAgeMs: Math.max(ttlMs, 60000) })) {
    throw new Error("Monitor refresh did not produce a valid fresh snapshot");
  }
  return { snapshot, cacheStatus: "REFRESH" };
}

export function createMonitorSource({
  base = process.env.WOLT_API_BASE_URL,
  secret = process.env.WOLT_NOTIFICATION_SECRET,
  fetchImpl = fetch,
  timeoutMs = 120000,
  maxAgeMs = 3600000,
} = {}) {
  if (!base || !secret) throw new Error("WOLT_API_BASE_URL and WOLT_NOTIFICATION_SECRET are required for collection");
  const origin = new URL(base);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname))) {
    throw new Error("Wolt monitor requires HTTPS or loopback");
  }
  async function request(path) {
    const response = await fetchImpl(new URL(path, origin), {
      method: "POST",
      headers: { authorization: "Bearer " + secret, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error("Wolt VPS monitor HTTP " + response.status);
    return response.json();
  }
  return {
    async catalog() {
      const result = await request("/api/monitor/catalog");
      if (!Array.isArray(result?.cities) || !result.cities.length ||
          !result.cities.every(city => typeof city.id === "string" && Number.isFinite(city.lat) && Number.isFinite(city.lon))) {
        throw new Error("Invalid Wolt VPS city catalog");
      }
      return result;
    },
    async snapshot(city, { force = false } = {}) {
      const parts = city.id.split("/");
      if (parts.length !== 2 || parts.some(part => !part)) throw new Error("Invalid city id");
      const path = "/api/monitor/cities/" + parts.map(encodeURIComponent).join("/") + "/snapshot" + (force ? "?force=1" : "");
      const result = await request(path);
      if (!validMonitorSnapshot(result, city.id, { maxAgeMs })) throw new Error("Invalid or stale Wolt VPS snapshot");
      return result;
    },
  };
}
