/* Sottle Capture v1.2 — Local Bridge Service Worker & Declarative Capture Plugin Orchestrator
 *
 * Zero hardcoded site sync code and zero always-on page listeners.
 * All site syncs (X, RedNote, and community capture plugins) are driven by pure JSON recipes
 * loaded from Sottle (`GET /v1/capture/recipes`) with on-demand Chrome host permissions.
 */

const BRIDGE_BASE = "http://127.0.0.1:43822";
const WATCHDOG_ALARM_NAME = "sottle-flush-queue";
const RECIPE_SCRIPT_ID = "sottle-recipe-engine";
const EXT_VERSION = chrome.runtime.getManifest().version || "1.2.0";

const managedBackgroundTabIds = new Set();
const activeRecipeSyncIds = new Set();
const recipeSyncCancelledIds = new Set();

chrome.tabs.onRemoved.addListener((tabId) => {
  managedBackgroundTabIds.delete(tabId);
});

function randomInt(min, max) {
  return min + Math.floor(Math.random() * (Math.max(min, max) - min + 1));
}

function randomFloat(min, max) {
  return min + Math.random() * (max - min);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseTimestampMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function computeJitteredNextRunMs(baseMs, intervalMinutes) {
  const intervalMs = intervalMinutes * 60 * 1000;
  // -15% .. +20% jitter so scheduled syncs never fire on exact clockwork intervals
  return baseMs + Math.round(intervalMs * randomFloat(0.85, 1.2));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function bridgeHeaders(token, withJson = false) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-Sottle-Extension-Version": EXT_VERSION,
  };
  if (withJson) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

// MARK: - Buffered Client Log Shipper -> POST /v1/logs

let pendingLogEntries = [];
let logFlushTimer = null;

function extLog(level, message, meta = null) {
  let fullMessage = String(message || "");
  if (meta && typeof meta === "object") {
    try {
      fullMessage += " " + JSON.stringify(meta);
    } catch {
      // Ignore unserializable meta
    }
  }
  pendingLogEntries.push({
    level: level || "info",
    source: `capture/${EXT_VERSION}`,
    message: fullMessage.slice(0, 1900),
    timestamp: new Date().toISOString(),
  });
  if (pendingLogEntries.length > 60) {
    pendingLogEntries = pendingLogEntries.slice(-60);
  }
  if (level === "error") {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
    flushExtensionLogs();
  } else if (!logFlushTimer) {
    logFlushTimer = setTimeout(() => {
      logFlushTimer = null;
      flushExtensionLogs();
    }, 250);
  }
}

async function flushExtensionLogs() {
  if (pendingLogEntries.length === 0) return;
  const batch = pendingLogEntries.splice(0, 50);
  try {
    const state = await chrome.storage.local.get({ sottleToken: "" });
    const token = state.sottleToken || "";
    if (!token) return;
    await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/logs`,
      {
        method: "POST",
        headers: bridgeHeaders(token, true),
        body: JSON.stringify({ entries: batch }),
      },
      2500
    );
  } catch {
    // Never block extension workflows on log delivery
  }
}

// MARK: - Persistent State & Alarms

const DEFAULT_SETTINGS = {
  sottleToken: "",
  pendingWebClips: [],
  themeMode: "system",
  defaultCaptureScreenshot: true,
  defaultAgentCurate: true,
  installedCaptureRecipes: [],
  recipeSyncStates: {},
  lastRecipesFetchAt: 0,
};

async function getState() {
  return await chrome.storage.local.get(DEFAULT_SETTINGS);
}

async function updateBadge() {
  try {
    const state = await getState();
    const pendingClips = Array.isArray(state.pendingWebClips) ? state.pendingWebClips.length : 0;
    if (activeRecipeSyncIds.size > 0) {
      await chrome.action.setBadgeText({ text: "•••" });
      await chrome.action.setBadgeBackgroundColor({ color: "#3b3f4a" });
    } else if (pendingClips > 0) {
      await chrome.action.setBadgeText({ text: String(Math.min(pendingClips, 99)) });
      await chrome.action.setBadgeBackgroundColor({ color: "#f2c21f" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore badge errors
  }
}

async function ensureWatchdogAlarm() {
  const existing = await chrome.alarms.get(WATCHDOG_ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(WATCHDOG_ALARM_NAME, { periodInMinutes: 1 });
  }
}

async function unregisterLegacyContentScripts() {
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [RECIPE_SCRIPT_ID] });
    if (existing && existing.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [RECIPE_SCRIPT_ID] });
    }
  } catch {
    // Ignore if none registered
  }
}

ensureWatchdogAlarm();

chrome.runtime.onInstalled.addListener(() => {
  ensureWatchdogAlarm();
  clearStaleRecipeSyncStates();
  unregisterLegacyContentScripts();
  syncCaptureRecipesFromBridge();
  updateBadge();
});

chrome.runtime.onStartup.addListener(() => {
  ensureWatchdogAlarm();
  clearStaleRecipeSyncStates();
  unregisterLegacyContentScripts();
  flushWebClips();
  syncCaptureRecipesFromBridge();
  updateBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM_NAME) {
    flushWebClips().finally(() => {
      maybeRunScheduledRecipeSyncs();
    });
  }
});

// MARK: - Bridge HTTP Helpers

async function checkBridgeOnline(token) {
  if (!token) return { ok: false, reason: "no_token" };
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/health`,
      { headers: bridgeHeaders(token) },
      3500
    );
    if (resp.status === 401) return { ok: false, reason: "auth_invalid" };
    if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` };
    const data = await resp.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, reason: err?.name === "AbortError" ? "timeout" : "offline" };
  }
}

async function enqueueWebClip(clip, curate = false) {
  if (!clip || !clip.sourceId) return { ok: false };
  const state = await getState();
  const list = Array.isArray(state.pendingWebClips) ? [...state.pendingWebClips] : [];
  const filtered = list.filter((entry) => entry?.clip?.sourceId !== clip.sourceId);
  filtered.push({ clip, curate: Boolean(curate), queuedAt: Date.now() });
  const trimmed = filtered.slice(-100);
  await chrome.storage.local.set({ pendingWebClips: trimmed });
  await updateBadge();
  return { ok: true, pending: trimmed.length };
}

async function flushWebClips() {
  const state = await getState();
  const token = state.sottleToken || "";
  const list = Array.isArray(state.pendingWebClips) ? state.pendingWebClips : [];
  if (!token || list.length === 0) return { flushed: 0, remaining: list.length };

  const remaining = [];
  let flushed = 0;
  for (const entry of list) {
    try {
      const resp = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/items`,
        {
          method: "POST",
          headers: bridgeHeaders(token, true),
          body: JSON.stringify({
            sourceType: "bookmark",
            pluginId: "capture.web",
            curate: Boolean(entry.curate),
            items: [entry.clip],
          }),
        },
        15000
      );
      if (resp.ok) {
        flushed += 1;
      } else if (resp.status >= 400 && resp.status < 500 && resp.status !== 403 && resp.status !== 401) {
        // Drop malformed 4xx entries permanently
      } else {
        remaining.push(entry);
      }
    } catch {
      remaining.push(entry);
    }
  }
  await chrome.storage.local.set({ pendingWebClips: remaining });
  await updateBadge();
  return { flushed, remaining: remaining.length };
}

// MARK: - Managed Tab Navigation Helper

function waitForTabComplete(tabId, timeoutMs = 20000, { triggerNavigate = null, minSettleMs = 0 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let activeTabId = tabId;
    let sawLoading = false;
    const startedAt = Date.now();

    const done = (ok, reason = "") => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (chrome.tabs.onReplaced) {
        chrome.tabs.onReplaced.removeListener(onReplaced);
      }
      clearTimeout(timer);
      clearInterval(pollInterval);
      resolve({ ok, tabId: activeTabId, reason });
    };

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId !== activeTabId) return;
      if (info.status === "loading") {
        sawLoading = true;
      } else if (info.status === "complete") {
        if (sawLoading || Date.now() - startedAt >= minSettleMs) {
          done(true, "updated_complete");
        }
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === activeTabId) {
        done(false, "tab_removed");
      }
    };

    const onReplaced = (addedTabId, removedTabId) => {
      if (removedTabId === activeTabId) {
        activeTabId = addedTabId;
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (chrome.tabs.onReplaced) {
      chrome.tabs.onReplaced.addListener(onReplaced);
    }

    const timer = setTimeout(() => done(false, "timeout"), timeoutMs);
    const pollInterval = setInterval(async () => {
      if (settled) return;
      const elapsed = Date.now() - startedAt;
      try {
        const tab = await chrome.tabs.get(activeTabId);
        if (!tab || !tab.url || tab.url === "about:blank") return;
        if (tab.status === "loading") {
          sawLoading = true;
        }
        if (tab.status === "complete" && (sawLoading || elapsed >= Math.max(1200, minSettleMs))) {
          done(true, "polled_complete");
          return;
        }
        // Some SPAs (e.g. X /i/history/likes) keep persistent streaming connections that leave Chrome
        // tab.status === "loading" even after the DOM is interactive/complete.
        if (elapsed >= 4500) {
          try {
            const res = await chrome.scripting.executeScript({
              target: { tabId: activeTabId },
              func: () => document.readyState,
            });
            const rs = res?.[0]?.result;
            if (rs === "complete" || rs === "interactive") {
              done(true, `readyState_${rs}`);
            }
          } catch {
            // Still navigating / cross-origin transitional state
          }
        }
      } catch {
        done(false, "tab_missing");
      }
    }, 750);

    if (typeof triggerNavigate === "function") {
      Promise.resolve()
        .then(() => triggerNavigate())
        .catch((err) => done(false, `navigate_failed: ${err?.message || String(err)}`));
    }
  });
}

function navigateTabAndWait(tabId, url, timeoutMs = 20000) {
  return waitForTabComplete(tabId, timeoutMs, {
    minSettleMs: 600,
    triggerNavigate: () => chrome.tabs.update(tabId, { url }),
  });
}

async function isTabAlive(tabId) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    return Boolean(tab && typeof tab.id === "number");
  } catch {
    return false;
  }
}

async function ensureRecipeContentScriptOnTab(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["recipe-content.js"],
    });
  } catch {
    // Already injected or restricted
  }
}

// MARK: - Declarative Capture Plugin Engine (v2)

function makeDefaultRecipeSyncState() {
  return {
    running: false,
    phase: "",
    message: "",
    scanned: 0,
    added: 0,
    updated: 0,
    hydrated: 0,
    error: "",
    startedAt: null,
    finishedAt: null,
    lastSyncAt: null,
    cooldownUntil: null,
    autoIntervalMinutes: 0,
    nextRunAt: null,
  };
}

async function getRecipeSyncState(pluginId) {
  const s = await getState();
  const map = s.recipeSyncStates || {};
  return { ...makeDefaultRecipeSyncState(), ...(map[pluginId] || {}) };
}

async function saveRecipeSyncState(pluginId, patch) {
  const s = await getState();
  const map = { ...(s.recipeSyncStates || {}) };
  const next = { ...makeDefaultRecipeSyncState(), ...(map[pluginId] || {}), ...patch };
  map[pluginId] = next;
  await chrome.storage.local.set({ recipeSyncStates: map });
  return next;
}

async function clearStaleRecipeSyncStates() {
  const s = await getState();
  const map = { ...(s.recipeSyncStates || {}) };
  let changed = false;
  for (const [pid, st] of Object.entries(map)) {
    if (st && st.running && !activeRecipeSyncIds.has(pid)) {
      map[pid] = {
        ...makeDefaultRecipeSyncState(),
        ...st,
        running: false,
        message: "Stopped",
        finishedAt: new Date().toISOString(),
      };
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ recipeSyncStates: map });
  }
}

function getRecipeMatchPatterns(envelope) {
  const raw =
    Array.isArray(envelope?.matchPatterns) && envelope.matchPatterns.length > 0
      ? envelope.matchPatterns
      : (envelope?.domains || envelope?.recipe?.domains || []).map((d) => `https://${d}/*`);
  return Array.from(new Set(raw.filter((p) => typeof p === "string" && p.startsWith("https://"))));
}

async function hasHostPermissionForRecipe(envelope) {
  const origins = getRecipeMatchPatterns(envelope);
  if (origins.length === 0) return false;
  return new Promise((resolve) => {
    chrome.permissions.contains({ origins }, (granted) => resolve(Boolean(granted)));
  });
}

async function syncCaptureRecipesFromBridge({ force = false } = {}) {
  const state = await getState();
  const token = state.sottleToken || "";
  if (!token) return { ok: false, reason: "no_token", recipes: [] };
  if (!force && Date.now() - Number(state.lastRecipesFetchAt || 0) < 30_000) {
    return { ok: true, recipes: state.installedCaptureRecipes || [] };
  }

  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/capture/recipes`,
      { headers: bridgeHeaders(token) },
      4000
    );
    if (!resp.ok) {
      return { ok: false, reason: `HTTP ${resp.status}`, recipes: state.installedCaptureRecipes || [] };
    }
    const data = await resp.json();
    const recipes = Array.isArray(data.recipes) ? data.recipes : [];
    await chrome.storage.local.set({
      installedCaptureRecipes: recipes,
      lastRecipesFetchAt: Date.now(),
    });
    await unregisterLegacyContentScripts();
    return { ok: true, recipes };
  } catch (err) {
    return { ok: false, reason: err?.message || "offline", recipes: state.installedCaptureRecipes || [] };
  }
}

async function checkExistingForEnvelope(envelope, ids, token) {
  const matched = new Set();
  if (!token || !Array.isArray(ids) || ids.length === 0) return matched;
  const ingest = envelope?.recipe?.ingest || {};
  const isXPosts = ingest.payloadFormat === "x_posts";
  const CHUNK = 50;

  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const url = isXPosts
        ? `${BRIDGE_BASE}/v1/x/posts?ids=${encodeURIComponent(chunk.join(","))}`
        : `${BRIDGE_BASE}/v1/items?source=${encodeURIComponent(envelope.sourceType)}&source_ids=${encodeURIComponent(chunk.join(","))}`;
      const resp = await fetchWithTimeout(url, { headers: bridgeHeaders(token) }, 5000);
      if (!resp.ok) continue;
      const data = await resp.json();
      for (const id of data.existingIds || []) matched.add(id);
    }
  } catch {
    // Non-fatal
  }
  return matched;
}

async function postPayloadsForEnvelope(envelope, payloads, token) {
  if (!payloads || payloads.length === 0) return { added: 0, updated: 0 };
  const ingest = envelope?.recipe?.ingest || {};
  const isXPosts = ingest.payloadFormat === "x_posts";
  const url = isXPosts ? `${BRIDGE_BASE}/v1/x/posts` : `${BRIDGE_BASE}/v1/items`;
  const body = isXPosts
    ? { tweets: payloads }
    : {
        sourceType: envelope.sourceType,
        pluginId: envelope.pluginId,
        curate: false,
        items: payloads,
      };

  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: bridgeHeaders(token, true),
      body: JSON.stringify(body),
    },
    30000
  );
  let data = {};
  try {
    data = await resp.json();
  } catch {
    // non-json
  }
  if (!resp.ok) {
    throw new Error(data?.error?.message || `HTTP ${resp.status}`);
  }
  return { added: data.added || 0, updated: data.updated || 0 };
}

async function updateRecipeSchedule(pluginId, minutes) {
  const cleanMinutes = Number.isFinite(minutes) && minutes >= 60 ? minutes : 0;
  const nextRunAt =
    cleanMinutes > 0
      ? new Date(computeJitteredNextRunMs(Date.now(), cleanMinutes)).toISOString()
      : null;
  const st = await saveRecipeSyncState(pluginId, {
    autoIntervalMinutes: cleanMinutes,
    nextRunAt,
  });
  return { ok: true, syncState: st };
}

async function maybeRunScheduledRecipeSyncs() {
  const state = await getState();
  if (!state.sottleToken) return;
  if (Date.now() - Number(state.lastRecipesFetchAt || 0) > 5 * 60 * 1000) {
    await syncCaptureRecipesFromBridge();
  }
  const latest = await getState();
  const recipes = Array.isArray(latest.installedCaptureRecipes) ? latest.installedCaptureRecipes : [];
  const states = latest.recipeSyncStates || {};
  const now = Date.now();

  for (const env of recipes) {
    if (activeRecipeSyncIds.has(env.pluginId)) continue;
    const st = states[env.pluginId] || makeDefaultRecipeSyncState();
    if (!st.autoIntervalMinutes || st.autoIntervalMinutes < 60) continue;
    const cooldownMs = parseTimestampMs(st.cooldownUntil);
    if (cooldownMs !== null && cooldownMs > now) continue;
    const nextMs = parseTimestampMs(st.nextRunAt);
    if (nextMs !== null && now >= nextMs) {
      if (await hasHostPermissionForRecipe(env)) {
        startRecipeCatchUp(env.pluginId, { reason: "scheduled" });
        break;
      }
    }
  }
}

async function startRecipeCatchUp(pluginId, { reason = "manual" } = {}) {
  if (!pluginId || activeRecipeSyncIds.has(pluginId)) {
    return { ok: false, error: "Already syncing" };
  }
  activeRecipeSyncIds.add(pluginId);
  recipeSyncCancelledIds.delete(pluginId);
  await updateBadge();

  let managedWindowId = null;
  let managedTabId = null;
  const ownedWindowIds = new Set();
  const ownedTabIds = new Set();
  const touchedTabIds = new Set();
  let totalScanned = 0;
  let totalAdded = 0;
  let totalUpdated = 0;
  let totalHydrated = 0;
  let allCollectionsEmptyState = true;

  const isCancelled = () => recipeSyncCancelledIds.has(pluginId);
  const sleepRecipe = async (ms) => {
    const end = Date.now() + Math.max(0, ms);
    while (!isCancelled() && Date.now() < end) {
      await sleep(Math.min(250, Math.max(0, end - Date.now())));
    }
  };

  try {
    const state = await getState();
    const token = state.sottleToken || "";
    if (!token) throw new Error("Pair Sottle in Settings first.");

    const health = await checkBridgeOnline(token);
    if (!health.ok) throw new Error("Sottle.app is offline.");

    let recipes = Array.isArray(state.installedCaptureRecipes) ? state.installedCaptureRecipes : [];
    let envelope = recipes.find((r) => r.pluginId === pluginId);
    if (!envelope) {
      const synced = await syncCaptureRecipesFromBridge({ force: true });
      recipes = synced.recipes || [];
      envelope = recipes.find((r) => r.pluginId === pluginId);
    }
    if (!envelope) throw new Error(`Capture plugin "${pluginId}" is not enabled in Sottle.`);

    const hasPerm = await hasHostPermissionForRecipe(envelope);
    if (!hasPerm) {
      throw new Error(`Grant browser site access for ${(envelope.domains || []).join(", ")} first.`);
    }

    const prevSyncState = await getRecipeSyncState(pluginId);
    const cooldownMs = parseTimestampMs(prevSyncState.cooldownUntil);
    if (cooldownMs !== null && cooldownMs > Date.now()) {
      const mins = Math.max(1, Math.ceil((cooldownMs - Date.now()) / 60_000));
      throw new Error(`Anti-risk cooldown active (~${mins}m remaining).`);
    }

    const recipe = envelope.recipe || {};
    const anti = recipe.antiRisk || {};
    const detailCfg = recipe.detail || {};
    const detailMode = detailCfg.mode || (detailCfg.closeSelector ? "modal" : "none");

    const initialSettleMin = Number(anti.initialSettleMinMs || 2000);
    const initialSettleMax = Number(anti.initialSettleMaxMs || 3400);
    const scrollDelayMin = Number(anti.scrollDelayMinMs || 1800);
    const scrollDelayMax = Number(anti.scrollDelayMaxMs || 3800);
    const scrollStepMin = Number(anti.scrollStepMinPx || 520);
    const scrollStepMax = Number(anti.scrollStepMaxPx || 980);
    const readingPauseEvery = Number(anti.readingPauseEvery || 5);
    const readingPauseMin = Number(anti.readingPauseMinMs || 3200);
    const readingPauseMax = Number(anti.readingPauseMaxMs || 6200);
    const detailDelayMin = Number(anti.detailDelayMinMs || anti.modalDelayMinMs || 4500);
    const detailDelayMax = Number(anti.detailDelayMaxMs || anti.modalDelayMaxMs || 8500);
    const maxItemsPerCol = Number(anti.maxItemsPerCollection || 80);
    const maxHydrations = Number(anti.maxHydrationsPerRun || 5);
    const stopAfterExisting = Number(anti.stopAfterConsecutiveExisting || 5);
    const cooldownMinutes = Number(anti.cooldownMinutes || 60);

    await saveRecipeSyncState(pluginId, {
      running: true,
      phase: "opening",
      message: `Opening ${envelope.name}…`,
      scanned: 0,
      added: 0,
      updated: 0,
      hydrated: 0,
      error: "",
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });

    const collections = Array.isArray(recipe.collections) ? recipe.collections : [];
    const needsUserIdUpfront = collections.some((c) => String(c.urlTemplate || "").includes("{userId}"));
    const firstUrl =
      recipe?.profile?.entryUrl ||
      collections[0]?.url ||
      `https://${(envelope.domains || [])[0] || ""}/`;

    const findExistingTabForCollection = async (targetUrl, col) => {
      try {
        const patterns = getRecipeMatchPatterns(envelope);
        if (patterns.length === 0) return null;
        const tabs = await chrome.tabs.query({ url: patterns });
        let targetOriginPath = "";
        if (targetUrl) {
          try {
            const u = new URL(targetUrl);
            targetOriginPath = `${u.origin}${u.pathname.replace(/\/+$/, "")}`.toLowerCase();
          } catch {
            // ignore
          }
        }
        let colRegex = null;
        if (col?.urlMatchRegex) {
          try {
            colRegex = new RegExp(col.urlMatchRegex);
          } catch {
            colRegex = null;
          }
        }
        const candidates = tabs.filter((t) => {
          if (!t || typeof t.id !== "number" || !t.url || ownedTabIds.has(t.id)) return false;
          try {
            const tu = new URL(t.url);
            const tOriginPath = `${tu.origin}${tu.pathname.replace(/\/+$/, "")}`.toLowerCase();
            if (targetOriginPath && tOriginPath === targetOriginPath) return true;
          } catch {
            // ignore
          }
          if (colRegex && colRegex.test(t.url)) return true;
          return false;
        });
        if (candidates.length === 0) return null;
        // Prefer an inactive tab first so we don't disturb what the user is actively viewing
        return candidates.find((t) => !t.active) || candidates[0];
      } catch {
        return null;
      }
    };

    const openOwnedPopupTab = async (url) => {
      const prevOwnedWinId = managedWindowId !== null && ownedWindowIds.has(managedWindowId) ? managedWindowId : null;
      const win = await chrome.windows.create({
        url,
        type: "popup",
        focused: false,
        width: 1120,
        height: 860,
      });
      if (prevOwnedWinId !== null && prevOwnedWinId !== win?.id) {
        ownedWindowIds.delete(prevOwnedWinId);
        chrome.windows.remove(prevOwnedWinId).catch(() => {});
      }
      const winId = win?.id ?? null;
      const tabId = win?.tabs?.[0]?.id ?? null;
      if (winId !== null) ownedWindowIds.add(winId);
      if (tabId === null) {
        return { ok: false, tabId: null, reason: "create_window_failed" };
      }
      ownedTabIds.add(tabId);
      managedWindowId = winId;
      managedTabId = tabId;
      managedBackgroundTabIds.add(tabId);
      touchedTabIds.add(tabId);
      return await waitForTabComplete(tabId, 20000);
    };

    const attachToExistingTab = async (tab, label) => {
      managedTabId = tab.id;
      managedBackgroundTabIds.add(tab.id);
      touchedTabIds.add(tab.id);
      extLog("info", `recipe reusing existing tab (${pluginId}/${label})`, { tabId: tab.id, url: tab.url });
      if (tab.status !== "complete") {
        await waitForTabComplete(tab.id, 15000);
      }
      await sleepRecipe(randomInt(500, 1000));
      await ensureRecipeContentScriptOnTab(tab.id);
    };

    // Reuse an existing tab if the user already has the first collection open (avoids duplicate-tab-closer conflicts!)
    const existingFirst = await findExistingTabForCollection(firstUrl, collections[0] || null);
    if (existingFirst) {
      await attachToExistingTab(existingFirst, collections[0]?.id || "entry");
    } else {
      let loadRes = await openOwnedPopupTab(firstUrl);
      if (!loadRes.ok && loadRes.reason === "tab_removed") {
        // Redirected URL (e.g. /i/bookmarks -> /i/history) may already be open and closed by a duplicate-tab closer
        const afterDup = await findExistingTabForCollection(firstUrl, collections[0] || null);
        if (afterDup) {
          await attachToExistingTab(afterDup, collections[0]?.id || "entry");
          loadRes = { ok: true, tabId: afterDup.id };
        }
      }
      if (!loadRes.ok) {
        throw new Error(
          loadRes.reason === "tab_removed"
            ? `Sync tab was closed externally (e.g. a duplicate-tab extension) while opening ${envelope.name}.`
            : `Timed out loading ${envelope.name} (${loadRes.reason || "timeout"}).`
        );
      }
      managedTabId = loadRes.tabId;
      managedBackgroundTabIds.add(managedTabId);
      touchedTabIds.add(managedTabId);
      await sleepRecipe(randomInt(initialSettleMin, initialSettleMax));
      if (isCancelled()) throw new Error("Cancelled");
      await ensureRecipeContentScriptOnTab(managedTabId);
    }

    // Resolve logged-in userId / handle when profile config is present
    let userId = null;
    if (recipe.profile?.userIdRegex || recipe.profile?.userTextRegex) {
      const maxAttempts = needsUserIdUpfront ? 10 : 3;
      for (let attempt = 0; attempt < maxAttempts && !isCancelled(); attempt += 1) {
        try {
          const ping = await chrome.tabs.sendMessage(managedTabId, {
            type: "SOTTLE_RECIPE_PING",
            envelope,
          });
          if (ping?.risk?.blocked) throw new Error(`RISK_BLOCKED:${ping.risk.reason}`);
          if (ping?.risk?.isLogin) throw new Error(`Please sign in to ${envelope.name} in Chrome first.`);
          if (ping?.userId) {
            userId = ping.userId;
            break;
          }
          if (!needsUserIdUpfront && (ping?.cardCount || 0) > 0) break;
        } catch (pingErr) {
          if (
            String(pingErr?.message || "").startsWith("RISK_BLOCKED:") ||
            String(pingErr?.message || "").includes("sign in")
          ) {
            throw pingErr;
          }
        }
        await sleepRecipe(900);
      }
      if (needsUserIdUpfront && !userId) {
        throw new Error(`Not signed in to ${envelope.name}. Open ${firstUrl} in Chrome, sign in, then retry.`);
      }
    }

    const navigateHydrationQueue = [];
    let remainingHydrationBudget = maxHydrations;

    const navigateAndWaitForCards = async (targetUrl, col) => {
      let readyOnTarget = false;

      // 1. If the user already has this collection open in an existing tab, reuse it non-destructively!
      //    This seamlessly works alongside duplicate-tab-closer extensions without ever closing the user's tab.
      if (targetUrl) {
        const existingTab = await findExistingTabForCollection(targetUrl, col);
        if (existingTab) {
          await attachToExistingTab(existingTab, col.id);
          readyOnTarget = true;
        }
      }

      // 2. Otherwise, if our current tab is an OWNED sync tab, try natural in-page SPA tab click first
      if (
        targetUrl &&
        !readyOnTarget &&
        ownedTabIds.has(managedTabId) &&
        Array.isArray(col.tabTextMatches) &&
        col.tabTextMatches.length > 0 &&
        (await isTabAlive(managedTabId))
      ) {
        try {
          await ensureRecipeContentScriptOnTab(managedTabId);
          const clickRes = await chrome.tabs.sendMessage(managedTabId, {
            type: "SOTTLE_RECIPE_CLICK_TAB",
            envelope,
            collection: col,
          });
          if (clickRes?.clicked) {
            await sleepRecipe(randomInt(1400, 2400));
            if (await isTabAlive(managedTabId)) {
              const verify = await chrome.tabs.sendMessage(managedTabId, {
                type: "SOTTLE_RECIPE_PING",
                envelope,
                collection: col,
              });
              if (verify?.activeCollection === col.id) {
                readyOnTarget = true;
              }
            }
          }
        } catch {
          // Fall through to URL navigation / existing-tab check below
        }
      }

      // 3. Direct URL navigation (always on an OWNED tab — never navigate a user's reused tab away!)
      if (targetUrl && !readyOnTarget) {
        let navLoad;
        if (ownedTabIds.has(managedTabId) && (await isTabAlive(managedTabId))) {
          navLoad = await navigateTabAndWait(managedTabId, targetUrl, 20000);
        } else {
          navLoad = await openOwnedPopupTab(targetUrl);
        }

        // If a duplicate-tab closer removed our owned tab mid-navigation, attach to the existing tab it kept!
        if (!navLoad.ok && (navLoad.reason === "tab_removed" || navLoad.reason === "tab_missing" || String(navLoad.reason || "").includes("No tab"))) {
          const fallbackExisting = await findExistingTabForCollection(targetUrl, col);
          if (fallbackExisting) {
            await attachToExistingTab(fallbackExisting, col.id);
            readyOnTarget = true;
            navLoad = { ok: true, tabId: fallbackExisting.id };
          }
        }

        if (!navLoad.ok) {
          throw new Error(
            navLoad.reason === "tab_removed"
              ? `Sync tab was closed externally (e.g. a duplicate-tab extension) while opening ${col.label}.`
              : `Timed out loading ${col.label} (${navLoad.reason || "timeout"}).`
          );
        }
        if (!readyOnTarget) {
          managedTabId = navLoad.tabId;
          managedBackgroundTabIds.add(managedTabId);
          touchedTabIds.add(managedTabId);
          await sleepRecipe(randomInt(initialSettleMin, initialSettleMax));
          if (isCancelled()) return { cardCount: 0, isEmptyState: false };
          await ensureRecipeContentScriptOnTab(managedTabId);
        }
      }

      // If redirected to a shared history page with tabs on an OWNED tab, click matching tab when needed
      if (!readyOnTarget && ownedTabIds.has(managedTabId) && Array.isArray(col.tabTextMatches) && col.tabTextMatches.length > 0) {
        const prePing = await chrome.tabs.sendMessage(managedTabId, {
          type: "SOTTLE_RECIPE_PING",
          envelope,
          collection: col,
        });
        if (prePing?.risk?.blocked) throw new Error(`RISK_BLOCKED:${prePing.risk.reason}`);
        if (prePing?.risk?.isLogin) throw new Error(`Please sign in to ${envelope.name} in Chrome first.`);
        if (prePing?.userId && !userId) userId = prePing.userId;
        if (prePing?.activeCollection !== col.id) {
          const clickRes = await chrome.tabs.sendMessage(managedTabId, {
            type: "SOTTLE_RECIPE_CLICK_TAB",
            envelope,
            collection: col,
          });
          if (clickRes?.clicked && !clickRes?.alreadySelected) {
            await sleepRecipe(randomInt(1400, 2400));
          }
        }
      }

      let lastPing = { cardCount: 0, isEmptyState: false };
      for (let w = 0; w < 10 && !isCancelled(); w += 1) {
        lastPing = await chrome.tabs.sendMessage(managedTabId, {
          type: "SOTTLE_RECIPE_PING",
          envelope,
          collection: col,
        });
        if (lastPing?.risk?.blocked) throw new Error(`RISK_BLOCKED:${lastPing.risk.reason}`);
        if (lastPing?.risk?.isLogin) throw new Error(`Please sign in to ${envelope.name} in Chrome first.`);
        if (lastPing?.userId && !userId) userId = lastPing.userId;
        if ((lastPing?.cardCount || 0) > 0 || lastPing?.isEmptyState) break;
        await sleepRecipe(800);
      }
      return lastPing;
    };

    for (let colIdx = 0; colIdx < collections.length; colIdx += 1) {
      if (isCancelled()) break;
      const col = collections[colIdx];
      const resolveUrl = (tpl) =>
        tpl ? String(tpl).replace("{userId}", encodeURIComponent(userId || "")) : null;

      let primaryUrl = col.url || resolveUrl(col.urlTemplate);
      // Skip redundant navigation if we already opened primaryUrl as firstUrl on col 0
      const skipNav = colIdx === 0 && primaryUrl && primaryUrl === firstUrl;

      await saveRecipeSyncState(pluginId, {
        phase: col.id,
        message: `Loading ${col.nativeLabel || col.label}…`,
      });

      let pingRes = await navigateAndWaitForCards(skipNav ? null : primaryUrl, col);

      // Fallback URL (e.g. X `/i/history/likes` -> `https://x.com/{handle}/likes`)
      if (
        !isCancelled() &&
        (pingRes?.cardCount || 0) === 0 &&
        !pingRes?.isEmptyState &&
        col.fallbackUrlTemplate &&
        userId
      ) {
        const fbUrl = resolveUrl(col.fallbackUrlTemplate);
        if (fbUrl && fbUrl !== primaryUrl) {
          extLog("info", `recipe fallback URL (${pluginId}/${col.id})`, { fbUrl });
          pingRes = await navigateAndWaitForCards(fbUrl, col);
        }
      }

      if (!pingRes?.isEmptyState) {
        allCollectionsEmptyState = false;
      }

      const seenInCollection = new Set();
      const modalHydrationIds = [];
      let consecutiveExisting = 0;
      let stagnantRounds = 0;
      let scrollSteps = 0;

      while (!isCancelled() && seenInCollection.size < maxItemsPerCol && stagnantRounds < 4) {
        const scan = await chrome.tabs.sendMessage(managedTabId, {
          type: "SOTTLE_RECIPE_SCAN_CARDS",
          envelope,
          collection: col,
        });
        if (scan?.risk?.blocked) throw new Error(`RISK_BLOCKED:${scan.risk.reason}`);
        if (scan?.risk?.isLogin) throw new Error(`Please sign in to ${envelope.name} in Chrome first.`);

        const visible = Array.isArray(scan?.records) ? scan.records : [];
        const freshBatch = [];
        for (const rec of visible) {
          const rid = rec?._meta?.id;
          if (rid && !seenInCollection.has(rid)) {
            seenInCollection.add(rid);
            freshBatch.push(rec);
          }
        }

        if (freshBatch.length > 0) {
          stagnantRounds = 0;
          totalScanned += freshBatch.length;
          const existingIds = await checkExistingForEnvelope(
            envelope,
            freshBatch.map((r) => r._meta.id),
            token
          );

          const toInsertPayloads = [];
          for (const rec of freshBatch) {
            if (existingIds.has(rec._meta.id)) {
              consecutiveExisting += 1;
            } else {
              consecutiveExisting = 0;
              toInsertPayloads.push(rec.payload);
              if (rec._meta.needsHydration && remainingHydrationBudget > 0) {
                if (detailMode === "modal" && modalHydrationIds.length < remainingHydrationBudget) {
                  modalHydrationIds.push(rec._meta.id);
                } else if (
                  detailMode === "navigate" &&
                  rec._meta.url &&
                  navigateHydrationQueue.length < maxHydrations
                ) {
                  navigateHydrationQueue.push({ rec, col });
                }
              }
            }
          }

          if (toInsertPayloads.length > 0) {
            const rep = await postPayloadsForEnvelope(envelope, toInsertPayloads, token);
            totalAdded += rep.added;
            totalUpdated += rep.updated;
          }

          await saveRecipeSyncState(pluginId, {
            scanned: totalScanned,
            added: totalAdded,
            updated: totalUpdated,
            message: `${col.nativeLabel || col.label} · ${seenInCollection.size} checked · +${totalAdded} new`,
          });

          if (consecutiveExisting >= stopAfterExisting) {
            extLog("info", `recipe early-stop (${pluginId}/${col.id})`, {
              consecutiveExisting,
              scanned: seenInCollection.size,
            });
            break;
          }
        } else {
          stagnantRounds += 1;
        }

        scrollSteps += 1;
        const stepPx = randomInt(scrollStepMin, scrollStepMax);
        const stepRes = await chrome.tabs.sendMessage(managedTabId, {
          type: "SOTTLE_RECIPE_SCROLL_STEP",
          envelope,
          stepPx,
        });
        if (stepRes?.risk?.blocked) throw new Error(`RISK_BLOCKED:${stepRes.risk.reason}`);
        if (stepRes?.atBottom && freshBatch.length === 0) {
          stagnantRounds += 1;
        }

        if (readingPauseEvery > 0 && scrollSteps % readingPauseEvery === 0) {
          await sleepRecipe(randomInt(readingPauseMin, readingPauseMax));
        } else {
          await sleepRecipe(randomInt(scrollDelayMin, scrollDelayMax));
        }
      }

      // In-page modal hydration (e.g. RedNote signed xsec_token modal)
      if (!isCancelled() && detailMode === "modal" && modalHydrationIds.length > 0 && remainingHydrationBudget > 0) {
        const batchHydrate = modalHydrationIds.slice(0, remainingHydrationBudget);
        for (let h = 0; h < batchHydrate.length && !isCancelled(); h += 1) {
          const nid = batchHydrate[h];
          await saveRecipeSyncState(pluginId, {
            phase: "hydrating",
            message: `Reading details (${h + 1}/${batchHydrate.length})…`,
          });
          const hRes = await chrome.tabs.sendMessage(managedTabId, {
            type: "SOTTLE_RECIPE_HYDRATE_MODAL",
            envelope,
            noteId: nid,
            collection: col,
          });
          if (hRes?.risk?.blocked) throw new Error(`RISK_BLOCKED:${hRes.risk.reason}`);
          if (hRes?.ok && hRes.item) {
            await postPayloadsForEnvelope(envelope, [hRes.item], token);
            totalHydrated += 1;
            remainingHydrationBudget -= 1;
            await saveRecipeSyncState(pluginId, { hydrated: totalHydrated });
          }
          if (h + 1 < batchHydrate.length && !isCancelled()) {
            await sleepRecipe(randomInt(detailDelayMin, detailDelayMax));
          }
        }
      }

      if (colIdx + 1 < collections.length && !isCancelled()) {
        await sleepRecipe(randomInt(2600, 4800));
      }
    }

    // Standalone URL navigate hydration (e.g. X Articles & truncated Long Posts)
    if (!isCancelled() && detailMode === "navigate" && navigateHydrationQueue.length > 0) {
      const batch = navigateHydrationQueue.slice(0, maxHydrations);
      for (let i = 0; i < batch.length && !isCancelled(); i += 1) {
        const { rec, col } = batch[i];
        await saveRecipeSyncState(pluginId, {
          phase: "hydrating",
          message: `Reading full post ${i + 1}/${batch.length}…`,
        });
        // Always hydrate standalone detail pages in an OWNED tab so we never navigate a reused user tab away
        const navLoad =
          ownedTabIds.has(managedTabId) && (await isTabAlive(managedTabId))
            ? await navigateTabAndWait(managedTabId, rec._meta.url, 18000)
            : await openOwnedPopupTab(rec._meta.url);
        if (navLoad.ok) {
          managedTabId = navLoad.tabId;
          managedBackgroundTabIds.add(managedTabId);
          touchedTabIds.add(managedTabId);
          await sleepRecipe(randomInt(1500, 2600));
          await ensureRecipeContentScriptOnTab(managedTabId);
          const dRes = await chrome.tabs.sendMessage(managedTabId, {
            type: "SOTTLE_RECIPE_EXTRACT_PAGE_DETAIL",
            envelope,
            seedRecord: rec,
            collection: col,
          });
          if (dRes?.risk?.blocked) throw new Error(`RISK_BLOCKED:${dRes.risk.reason}`);
          if (dRes?.ok && dRes.item) {
            await postPayloadsForEnvelope(envelope, [dRes.item], token);
            totalHydrated += 1;
            await saveRecipeSyncState(pluginId, { hydrated: totalHydrated });
          }
        }
        if (i + 1 < batch.length && !isCancelled()) {
          await sleepRecipe(randomInt(detailDelayMin, detailDelayMax));
        }
      }
    }

    const nowIso = new Date().toISOString();
    const curState = await getRecipeSyncState(pluginId);
    const nextRunAt =
      curState.autoIntervalMinutes >= 60
        ? new Date(computeJitteredNextRunMs(Date.now(), curState.autoIntervalMinutes)).toISOString()
        : null;

    const cancelled = isCancelled();
    const zeroScanError = !cancelled && totalScanned === 0 && !allCollectionsEmptyState;
    const doneMsg = cancelled
      ? `Stopped · +${totalAdded} new`
      : totalAdded > 0
      ? `Done: +${totalAdded} new${totalHydrated > 0 ? ` · ${totalHydrated} full details` : ""}`
      : totalScanned > 0
      ? `Up to date · ${totalScanned} checked`
      : allCollectionsEmptyState
      ? "Up to date (0 items)"
      : `0 items readable — verify login on ${envelope.name} and retry`;

    await saveRecipeSyncState(pluginId, {
      running: false,
      phase: cancelled ? "stopped" : zeroScanError ? "error" : "done",
      message: zeroScanError ? "" : doneMsg,
      scanned: totalScanned,
      added: totalAdded,
      updated: totalUpdated,
      hydrated: totalHydrated,
      error: zeroScanError ? doneMsg : "",
      finishedAt: nowIso,
      lastSyncAt: cancelled || zeroScanError ? curState.lastSyncAt : nowIso,
      cooldownUntil: null,
      nextRunAt,
    });

    extLog(zeroScanError ? "error" : "info", `recipe sync finished (${pluginId})`, {
      reason,
      totalScanned,
      totalAdded,
      totalUpdated,
      totalHydrated,
      cancelled,
    });
    await flushExtensionLogs();
    return { ok: !zeroScanError, added: totalAdded, updated: totalUpdated, scanned: totalScanned, hydrated: totalHydrated };
  } catch (err) {
    const msg = String(err?.message || "Sync failed");
    const cancelled = isCancelled() || msg === "Cancelled";
    const isRiskBlocked = msg.startsWith("RISK_BLOCKED:");
    const cooldownMins = Number(
      (await getState()).installedCaptureRecipes?.find((r) => r.pluginId === pluginId)?.recipe?.antiRisk?.cooldownMinutes || 60
    );
    const cooldownUntil = isRiskBlocked
      ? new Date(Date.now() + cooldownMins * 60 * 1000).toISOString()
      : null;
    const userError = cancelled
      ? ""
      : isRiskBlocked
      ? `Paused for ${cooldownMins}m — site requested verification (${msg.replace("RISK_BLOCKED:", "")}).`
      : msg;

    await saveRecipeSyncState(pluginId, {
      running: false,
      phase: cancelled ? "stopped" : isRiskBlocked ? "cooldown" : "error",
      message: cancelled ? `Stopped (+${totalAdded} saved)` : "",
      scanned: totalScanned,
      added: totalAdded,
      updated: totalUpdated,
      hydrated: totalHydrated,
      error: userError,
      finishedAt: new Date().toISOString(),
      ...(cooldownUntil ? { cooldownUntil } : {}),
    });

    extLog(cancelled ? "info" : "error", `recipe sync error (${pluginId})`, {
      error: msg,
      totalAdded,
      totalScanned,
    });
    await flushExtensionLogs();
    return { ok: false, error: userError || "Cancelled", riskBlocked: isRiskBlocked };
  } finally {
    for (const tid of touchedTabIds) {
      managedBackgroundTabIds.delete(tid);
    }
    // Only close windows/tabs that Sottle Capture itself created — NEVER close a reused user tab!
    for (const wid of ownedWindowIds) {
      chrome.windows.remove(wid).catch(() => {});
    }
    for (const tid of ownedTabIds) {
      chrome.tabs.remove(tid).catch(() => {});
    }
    activeRecipeSyncIds.delete(pluginId);
    recipeSyncCancelledIds.delete(pluginId);
    await updateBadge();
  }
}

// MARK: - Runtime Messages

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "SOTTLE_IS_MANAGED_TAB") {
    const tabId = sender?.tab?.id;
    sendResponse({ managed: Boolean(typeof tabId === "number" && managedBackgroundTabIds.has(tabId)) });
    return false;
  }

  if (msg.type === "SOTTLE_ENQUEUE_WEB_CLIP") {
    enqueueWebClip(msg.clip, Boolean(msg.curate))
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "SOTTLE_FLUSH_QUEUE") {
    flushWebClips()
      .then((clipRes) => sendResponse({ status: "synced", webClipsFlushed: clipRes.flushed }))
      .catch((err) => sendResponse({ status: "error", error: err.message }));
    return true;
  }

  if (msg.type === "SOTTLE_SYNC_RECIPES") {
    syncCaptureRecipesFromBridge({ force: true })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || "sync_recipes_failed" }));
    return true;
  }

  if (msg.type === "SOTTLE_GET_RECIPE_STATES") {
    getState()
      .then(async (s) => {
        const recipes = Array.isArray(s.installedCaptureRecipes) ? s.installedCaptureRecipes : [];
        const states = s.recipeSyncStates || {};
        const enriched = await Promise.all(
          recipes.map(async (env) => ({
            ...env,
            hasPermission: await hasHostPermissionForRecipe(env),
            syncState: states[env.pluginId] || makeDefaultRecipeSyncState(),
          }))
        );
        sendResponse({ ok: true, recipes: enriched });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message }));
    return true;
  }

  if (msg.type === "SOTTLE_START_RECIPE_SYNC") {
    startRecipeCatchUp(msg.pluginId, { reason: "manual" });
    sendResponse({ ok: true, started: true });
    return false;
  }

  if (msg.type === "SOTTLE_STOP_RECIPE_SYNC") {
    if (msg.pluginId) {
      recipeSyncCancelledIds.add(msg.pluginId);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "SOTTLE_UPDATE_RECIPE_SCHEDULE") {
    updateRecipeSchedule(msg.pluginId, Number(msg.minutes ?? 0))
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message }));
    return true;
  }

  return false;
});
