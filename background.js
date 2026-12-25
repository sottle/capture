const BRIDGE_BASE = "http://127.0.0.1:43822";
const ALARM_NAME = "sottle-flush-queue";
const CATCHUP_ALARM_NAME = "sottle-auto-catchup";
const SCHEDULED_RETRY_BACKOFF_MS = 10 * 60 * 1000; // Retry every 10 min if Sottle was offline or sleep interrupted
const RATE_LIMIT_COOLDOWN_MS = 45 * 60 * 1000; // Cool down 45 min if X shows a rate-limit / retry error
const CATCHUP_MAX_ITEMS_PER_PHASE = 200; // Conservative per-run cap per collection (Bookmarks / Likes)
const MAX_HYDRATIONS_PER_RUN = 10; // Cap full-article detail navigations per burst
const MAX_QUEUE_SIZE = 2000;
const EXT_VERSION = chrome.runtime.getManifest().version || "0.8.0";

// Background tabs created by this extension (checked by content.js via SOTTLE_IS_MANAGED_TAB
// so URLs stay clean without any ?sottle_sync=... query parameter).
const managedBackgroundTabIds = new Set();

chrome.tabs.onRemoved.addListener((tabId) => {
  managedBackgroundTabIds.delete(tabId);
});

function randomInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function randomFloat(min, max) {
  return min + Math.random() * (max - min);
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

// Fire-and-forget buffered client log shipper -> POST /v1/logs (persisted in ~/Library/Logs/Sottle/agent.log)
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
    source: `x-ext/${EXT_VERSION}`,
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

const DEFAULT_CATCHUP_STATE = {
  running: false,
  reason: "",
  phase: "",
  message: "",
  scanned: 0,
  added: 0,
  updated: 0,
  error: "",
  startedAt: null,
  finishedAt: null,
};

const DEFAULT_SETTINGS = {
  sottleToken: "",
  autoCaptureEnabled: true,
  autoSyncPagesEnabled: true,
  showPageToast: true,
  autoCatchUpIntervalMinutes: 360, // Default: Every 6 hours (0 = Off)
  lastCatchUpAt: null,
  nextScheduledCatchUpAt: null,
  rateLimitCooldownUntil: null,
  lastScheduledAttemptAt: null,
  lastScheduledSkipReason: "",
  catchUpState: DEFAULT_CATCHUP_STATE,
  pendingQueue: [],
  pendingWebClips: [],
  lastSyncSummary: "",
  lastSyncAt: null,
  themeMode: "system",
  defaultCaptureScreenshot: true,
  defaultAgentCurate: true,
  installedCaptureRecipes: [],
  recipeSyncStates: {},
  lastRecipesFetchAt: 0,
};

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepCancellable(ms) {
  const end = Date.now() + Math.max(0, ms);
  while (!catchUpCancelled && Date.now() < end) {
    await sleep(Math.min(250, Math.max(0, end - Date.now())));
  }
}

function getCooldownRemainingMs(state, now = Date.now()) {
  const untilMs = parseTimestampMs(state?.rateLimitCooldownUntil);
  if (untilMs === null || untilMs <= now) return 0;
  return untilMs - now;
}

async function triggerRateLimitCooldown(reason = "rate_limit") {
  const untilIso = new Date(Date.now() + RATE_LIMIT_COOLDOWN_MS).toISOString();
  await chrome.storage.local.set({
    rateLimitCooldownUntil: untilIso,
    lastScheduledSkipReason: "Paused (X rate limit)",
  });
  extLog("warn", "rate-limit cooldown activated", { reason, untilIso });
  return untilIso;
}

async function getState() {
  return await chrome.storage.local.get(DEFAULT_SETTINGS);
}

async function updateBadge(queueLength, isCatchingUp = false) {
  try {
    if (isCatchingUp) {
      await chrome.action.setBadgeText({ text: "•••" });
      await chrome.action.setBadgeBackgroundColor({ color: "#3b3f4a" });
    } else if (queueLength > 0) {
      await chrome.action.setBadgeText({ text: String(Math.min(queueLength, 99)) });
      await chrome.action.setBadgeBackgroundColor({ color: "#f2c21f" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore badge errors
  }
}

function parseTimestampMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function computeJitteredNextRunMs(baseMs, intervalMinutes) {
  const intervalMs = intervalMinutes * 60 * 1000;
  // Apply -15% .. +20% jitter so scheduled syncs never fire on exact clockwork intervals
  const jitterFactor = randomFloat(0.85, 1.2);
  return baseMs + Math.round(intervalMs * jitterFactor);
}

function computeScheduleStatus(state, now = Date.now()) {
  const cooldownRemainingMs = getCooldownRemainingMs(state, now);
  const intervalMinutes = Number(state.autoCatchUpIntervalMinutes ?? 360);
  if (!Number.isFinite(intervalMinutes) || intervalMinutes < 30) {
    return {
      enabled: false,
      intervalMinutes: 0,
      lastRunAt: state.lastCatchUpAt || state.lastSyncAt || null,
      nextRunAt: null,
      due: false,
      remainingMs: null,
      cooldownRemainingMs,
      skipReason: cooldownRemainingMs > 0 ? "Paused (X rate limit)" : "",
    };
  }

  const intervalMs = intervalMinutes * 60 * 1000;
  const lastRunMs = parseTimestampMs(state.lastCatchUpAt) ?? parseTimestampMs(state.lastSyncAt);
  const storedNextMs = parseTimestampMs(state.nextScheduledCatchUpAt);
  let nextRunMs;
  if (
    storedNextMs !== null &&
    (lastRunMs === null || (storedNextMs > lastRunMs && storedNextMs <= lastRunMs + intervalMs * 1.35))
  ) {
    nextRunMs = storedNextMs;
  } else {
    nextRunMs = lastRunMs !== null ? lastRunMs + intervalMs : now;
  }

  if (cooldownRemainingMs > 0) {
    nextRunMs = Math.max(nextRunMs, now + cooldownRemainingMs);
  }
  const remainingMs = Math.max(0, nextRunMs - now);

  return {
    enabled: true,
    intervalMinutes,
    lastRunAt: lastRunMs !== null ? new Date(lastRunMs).toISOString() : null,
    nextRunAt: new Date(nextRunMs).toISOString(),
    due: cooldownRemainingMs === 0 && now >= nextRunMs,
    remainingMs,
    cooldownRemainingMs,
    skipReason: cooldownRemainingMs > 0 ? "Paused (X rate limit)" : state.lastScheduledSkipReason || "",
  };
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  }
}

async function syncCatchUpAlarm(explicitMinutes = null, { forceRescheduleJitter = false } = {}) {
  const state = await getState();
  const minutes =
    explicitMinutes !== null ? Number(explicitMinutes) : Number(state.autoCatchUpIntervalMinutes ?? 360);
  await chrome.alarms.clear(CATCHUP_ALARM_NAME);
  if (Number.isFinite(minutes) && minutes >= 30) {
    const now = Date.now();
    const intervalMs = minutes * 60 * 1000;
    const lastRunMs = parseTimestampMs(state.lastCatchUpAt) ?? parseTimestampMs(state.lastSyncAt);
    const storedNextMs = parseTimestampMs(state.nextScheduledCatchUpAt);

    let nextRunMs = storedNextMs;
    const storedValid =
      storedNextMs !== null &&
      (lastRunMs === null || (storedNextMs > lastRunMs && storedNextMs <= lastRunMs + intervalMs * 1.35));

    if (forceRescheduleJitter || !storedValid) {
      nextRunMs =
        lastRunMs !== null
          ? computeJitteredNextRunMs(lastRunMs, minutes)
          : now + Math.round(randomFloat(1, 5) * 60 * 1000);
      await chrome.storage.local.set({ nextScheduledCatchUpAt: new Date(nextRunMs).toISOString() });
    }

    const cooldownRemainingMs = getCooldownRemainingMs(state, now);
    const effectiveNextMs = Math.max(nextRunMs, now + cooldownRemainingMs);
    const remainingMs = Math.max(0, effectiveNextMs - now);
    const delayInMinutes = remainingMs <= 0 ? 1 : Math.max(1, Math.ceil(remainingMs / 60_000));
    chrome.alarms.create(CATCHUP_ALARM_NAME, {
      delayInMinutes,
    });
  } else {
    await chrome.storage.local.set({ nextScheduledCatchUpAt: null });
  }
}

let scheduledCheckInFlight = false;

async function maybeRunScheduledCatchUp({ trigger = "alarm", ignoreRetryBackoff = false } = {}) {
  if (catchUpRunning || scheduledCheckInFlight) return { triggered: false, reason: "busy" };
  scheduledCheckInFlight = true;
  try {
    const state = await getState();
    const status = computeScheduleStatus(state);
    if (!status.enabled) {
      return { triggered: false, reason: "disabled" };
    }
    if (!status.due) {
      return { triggered: false, reason: "not_due", remainingMs: status.remainingMs };
    }
    if (!state.sottleToken) {
      if (state.lastScheduledSkipReason !== "Not paired") {
        await chrome.storage.local.set({ lastScheduledSkipReason: "Not paired" });
      }
      return { triggered: false, reason: "no_token" };
    }

    const now = Date.now();
    const lastAttemptMs = parseTimestampMs(state.lastScheduledAttemptAt);
    if (
      !ignoreRetryBackoff &&
      lastAttemptMs !== null &&
      now - lastAttemptMs < SCHEDULED_RETRY_BACKOFF_MS
    ) {
      return { triggered: false, reason: "retry_backoff" };
    }

    await chrome.storage.local.set({ lastScheduledAttemptAt: new Date(now).toISOString() });
    const result = await startBackgroundCatchUp({ reason: "scheduled", trigger });
    return { triggered: Boolean(result?.ok), result };
  } finally {
    scheduledCheckInFlight = false;
  }
}

async function injectIntoOpenXTabs() {
  try {
    const tabs = await chrome.tabs.query({
      url: ["https://x.com/*", "https://twitter.com/*"],
    });
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ["content.js"] })
        .catch(() => {});
    }
  } catch {
    // Ignore if scripting permission not granted yet
  }
}

async function clearStaleCatchUpState() {
  if (catchUpRunning) return;
  const state = await getState();
  if (state.catchUpState && state.catchUpState.running) {
    await chrome.storage.local.set({
      catchUpState: {
        ...DEFAULT_CATCHUP_STATE,
        ...state.catchUpState,
        running: false,
        message: "Stopped",
        finishedAt: new Date().toISOString(),
      },
    });
    await updateBadge((state.pendingQueue || []).length, false);
  }
}

// Always ensure our 1-minute watchdog alarm is alive whenever Chrome wakes the service worker
ensureAlarm();

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  syncCatchUpAlarm();
  injectIntoOpenXTabs();
  clearStaleCatchUpState();
  clearStaleRecipeSyncStates();
  syncCaptureRecipesFromBridge();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  syncCatchUpAlarm();
  injectIntoOpenXTabs();
  clearStaleCatchUpState();
  clearStaleRecipeSyncStates();
  flushQueue();
  syncCaptureRecipesFromBridge();
  setTimeout(() => {
    maybeRunScheduledCatchUp({ trigger: "startup" });
  }, 3000);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    flushQueue().finally(() => {
      maybeRunScheduledCatchUp({ trigger: "watchdog" });
      maybeRunScheduledRecipeSyncs();
    });
  } else if (alarm.name === CATCHUP_ALARM_NAME) {
    maybeRunScheduledCatchUp({ trigger: "catchup_alarm", ignoreRetryBackoff: true });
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

async function checkExistingOnBridge(ids, token) {
  if (!token || !ids.length) return new Set();
  const matched = new Set();
  const CHUNK_SIZE = 50;
  try {
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const query = encodeURIComponent(chunk.join(","));
      const resp = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/x/posts?ids=${query}`,
        {
          method: "GET",
          headers: bridgeHeaders(token),
        },
        4500
      );
      if (!resp.ok) continue;
      const data = await resp.json();
      for (const id of data.existingIds || []) {
        matched.add(id);
      }
    }
    return matched;
  } catch {
    return matched;
  }
}

async function postBatchToBridge(tweets, token) {
  const resp = await fetchWithTimeout(
    `${BRIDGE_BASE}/v1/x/posts`,
    {
      method: "POST",
      headers: bridgeHeaders(token, true),
      body: JSON.stringify({ tweets }),
    },
    25000
  );
  let data = {};
  try {
    data = await resp.json();
  } catch {
    // non-json
  }
  if (resp.status === 401) {
    throw new Error("AUTH_INVALID");
  }
  if (!resp.ok) {
    throw new Error(data?.error?.message || `HTTP ${resp.status}`);
  }
  return data;
}

// MARK: - Queue Flusher (race-safe)

let activeFlushPromise = null;

async function runFlushPass() {
  const initialState = await getState();
  const initialQueue = Array.isArray(initialState.pendingQueue) ? initialState.pendingQueue : [];
  await updateBadge(initialQueue.length, catchUpRunning);

  if (initialQueue.length === 0) {
    return { status: "empty", added: 0, updated: 0, pending: 0 };
  }
  if (!initialState.sottleToken) {
    return { status: "no_token", added: 0, updated: 0, pending: initialQueue.length };
  }

  let totalAdded = 0;
  let totalUpdated = 0;

  try {
    while (true) {
      const state = await getState();
      const queue = Array.isArray(state.pendingQueue) ? state.pendingQueue : [];
      if (queue.length === 0) break;
      if (!state.sottleToken) {
        await updateBadge(queue.length, catchUpRunning);
        return { status: "no_token", added: totalAdded, updated: totalUpdated, pending: queue.length };
      }

      const batch = queue.slice(0, 50);
      const report = await postBatchToBridge(batch, state.sottleToken);
      totalAdded += report.added || 0;
      totalUpdated += report.updated || 0;

      // Remove ONLY the sent batch IDs from the latest storage snapshot so concurrent enqueues are never lost.
      const sentIds = new Set(batch.map((t) => t.id));
      const latestState = await getState();
      const latestQueue = Array.isArray(latestState.pendingQueue) ? latestState.pendingQueue : [];
      const remaining = latestQueue.filter((item) => item && !sentIds.has(item.id));
      await chrome.storage.local.set({ pendingQueue: remaining });
      await updateBadge(remaining.length, catchUpRunning);
    }

    const summary =
      totalAdded > 0
        ? `+${totalAdded} synced${totalUpdated > 0 ? ` · ${totalUpdated} updated` : ""}`
        : `${totalUpdated} refreshed`;

    await chrome.storage.local.set({
      lastSyncSummary: summary,
      lastSyncAt: new Date().toISOString(),
    });
    await updateBadge(0, catchUpRunning);
    return { status: "synced", added: totalAdded, updated: totalUpdated, pending: 0 };
  } catch (err) {
    const state = await getState();
    const pending = Array.isArray(state.pendingQueue) ? state.pendingQueue.length : 0;
    await updateBadge(pending, catchUpRunning);
    if (err.message === "AUTH_INVALID") {
      return { status: "auth_invalid", added: totalAdded, updated: totalUpdated, pending };
    }
    return { status: "queued", added: totalAdded, updated: totalUpdated, pending, error: err.message };
  }
}

async function flushQueue() {
  if (activeFlushPromise) {
    const prev = await activeFlushPromise;
    const latest = await getState();
    if (Array.isArray(latest.pendingQueue) && latest.pendingQueue.length > 0 && latest.sottleToken) {
      return await flushQueue();
    }
    return prev;
  }

  activeFlushPromise = runFlushPass().finally(() => {
    activeFlushPromise = null;
  });
  return await activeFlushPromise;
}

async function enqueueTweets(incomingTweets, { skipIfExisting = false } = {}) {
  const valid = (incomingTweets || []).filter((t) => t && t.id);
  if (valid.length === 0) {
    return { status: "empty", added: 0, updated: 0, pending: 0 };
  }

  const state = await getState();
  if (!state.sottleToken && skipIfExisting) {
    return { status: "no_token", added: 0, updated: 0, pending: (state.pendingQueue || []).length };
  }

  let filtered = valid;

  if (skipIfExisting && state.sottleToken) {
    const existing = await checkExistingOnBridge(
      valid.map((t) => t.id),
      state.sottleToken
    );
    filtered = valid.filter((t) => !existing.has(t.id));
    if (filtered.length === 0) {
      return {
        status: "already_saved",
        added: 0,
        updated: 0,
        skipped: valid.length,
        pending: (state.pendingQueue || []).length,
      };
    }
  }

  const freshState = await getState();
  const map = new Map();
  for (const item of freshState.pendingQueue || []) {
    if (item && item.id) map.set(item.id, item);
  }
  for (const item of filtered) {
    const prev = map.get(item.id);
    if (!prev) {
      map.set(item.id, item);
    } else {
      map.set(item.id, {
        ...prev,
        ...item,
        collection: item.collection === "bookmark" || prev.collection === "bookmark" ? "bookmark" : "like",
        mediaUrls: item.mediaUrls && item.mediaUrls.length > 0 ? item.mediaUrls : prev.mediaUrls || [],
      });
    }
  }

  const merged = Array.from(map.values()).slice(-MAX_QUEUE_SIZE);
  await chrome.storage.local.set({ pendingQueue: merged });
  await updateBadge(merged.length, catchUpRunning);
  await ensureAlarm();

  const flushRes = await flushQueue();

  // If any newly captured X Article or truncated Long Post ("Show more") lacked its full body,
  // hydrate full text / Markdown silently in a background tab and upsert the enriched post.
  if (flushRes?.status === "synced") {
    const postsToHydrate = filtered.filter(
      (t) => t && t.url && (t.needsFullFetch || (t.isArticle && !t.articleMarkdown) || t.isTruncated)
    );
    if (postsToHydrate.length > 0) {
      scheduleArticleHydration(postsToHydrate);
    }
  }

  return flushRes;
}

// MARK: - Background X Article Full-Content Hydration

const articleHydrationQueue = [];
const queuedArticleIds = new Set();
let articleHydrationActive = false;

async function extractFullArticleInTab(tabId, tweet) {
  if (!tweet || !tweet.url) return { tweet: null, rateLimited: false };
  managedBackgroundTabIds.add(tabId);
  await chrome.tabs.update(tabId, { url: tweet.url });
  const loadRes = await waitForTabComplete(tabId, 18000);
  if (!loadRes.ok) return { tweet: null, rateLimited: false };
  const activeId = loadRes.tabId;
  managedBackgroundTabIds.add(activeId);

  await ensureContentScriptOnTab(activeId);
  try {
    const res = await chrome.tabs.sendMessage(activeId, {
      type: "SOTTLE_EXTRACT_ARTICLE",
      collection: tweet.collection || "bookmark",
      previewLength: (tweet.text || "").length,
      timeoutMs: 12000,
    });
    if (res?.rateLimited) {
      return { tweet: null, rateLimited: true, rateLimitReason: res.rateLimitReason || "error_banner" };
    }
    const extracted = res?.tweet;
    if (!extracted) return { tweet: null, rateLimited: false };
    const mergedMedia = Array.from(
      new Set([...(extracted.mediaUrls || []), ...(tweet.mediaUrls || [])])
    );
    return {
      rateLimited: false,
      tweet: {
        ...tweet,
        ...extracted,
        id: tweet.id,
        url: tweet.url,
        collection: tweet.collection || extracted.collection || "bookmark",
        mediaUrls: mergedMedia,
        isArticle: Boolean(tweet.isArticle || extracted.isArticle || extracted.articleMarkdown),
        articleTitle: extracted.articleTitle || tweet.articleTitle || null,
        articleMarkdown: extracted.articleMarkdown || tweet.articleMarkdown || null,
      },
    };
  } catch {
    return { tweet: null, rateLimited: false };
  }
}

function scheduleArticleHydration(articles) {
  for (const art of articles || []) {
    if (!art || !art.id || !art.url || queuedArticleIds.has(art.id)) continue;
    if (articleHydrationQueue.length >= MAX_HYDRATIONS_PER_RUN) break;
    queuedArticleIds.add(art.id);
    articleHydrationQueue.push(art);
  }
  if (!articleHydrationActive && articleHydrationQueue.length > 0) {
    runStandaloneArticleHydration();
  }
}

async function runStandaloneArticleHydration() {
  if (articleHydrationActive) return;
  articleHydrationActive = true;
  let tabId = null;
  let processedInBurst = 0;

  try {
    while (articleHydrationQueue.length > 0 && processedInBurst < MAX_HYDRATIONS_PER_RUN) {
      // Yield if a full catch-up is running (avoid competing background tabs)
      if (catchUpRunning) {
        await sleep(3000);
        continue;
      }

      const state = await getState();
      if (getCooldownRemainingMs(state) > 0) {
        articleHydrationQueue.length = 0;
        queuedArticleIds.clear();
        break;
      }
      const token = state.sottleToken || "";
      if (!token) break;

      if (tabId === null) {
        const targetWindow = await getTargetNormalWindow();
        if (!targetWindow) break;
        const tab = await chrome.tabs.create({
          url: "about:blank",
          active: false,
          windowId: targetWindow.id,
        });
        tabId = tab.id;
        managedBackgroundTabIds.add(tabId);
        extLog("info", "articleHydration created tab", { tabId, windowId: tab.windowId });
      }

      const next = articleHydrationQueue.shift();
      if (!next) continue;
      let hitRateLimit = false;
      try {
        const result = await extractFullArticleInTab(tabId, next);
        if (result?.rateLimited) {
          hitRateLimit = true;
          await triggerRateLimitCooldown(result.rateLimitReason);
          articleHydrationQueue.length = 0;
          queuedArticleIds.clear();
          break;
        }
        const hydrated = result?.tweet;
        if (hydrated && (hydrated.articleMarkdown || (hydrated.text && hydrated.text.length > (next.text || "").length))) {
          await postBatchToBridge([hydrated], token);
        }
        processedInBurst += 1;
      } catch {
        // Non-fatal: preview is already saved in Sottle
      } finally {
        queuedArticleIds.delete(next.id);
      }

      if (!hitRateLimit && articleHydrationQueue.length > 0 && processedInBurst < MAX_HYDRATIONS_PER_RUN) {
        await sleep(randomInt(4200, 8800));
      }
    }
  } finally {
    if (tabId !== null) {
      managedBackgroundTabIds.delete(tabId);
      chrome.tabs.remove(tabId).catch(() => {});
    }
    articleHydrationActive = false;
  }
}

// MARK: - Background Tab Scroll-Driven Catch-Up Engine (Bookmarks -> Likes)

let catchUpRunning = false;
let catchUpCancelled = false;
let catchUpStopAtExisting = true;
let catchUpTabId = null;
let liveCatchUpState = { ...DEFAULT_CATCHUP_STATE };

async function saveCatchUpState(patch) {
  liveCatchUpState = { ...liveCatchUpState, ...patch };
  await chrome.storage.local.set({ catchUpState: liveCatchUpState });
  return liveCatchUpState;
}

async function getTargetNormalWindow() {
  try {
    const last = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (last && typeof last.id === "number") return last;
  } catch {
    // Fallback below
  }
  try {
    const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
    return windows.find((w) => w.focused) || windows[0] || null;
  } catch {
    return null;
  }
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let settled = false;
    let activeTabId = tabId;
    let sawLoading = false;

    const done = (ok, reason = "") => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (chrome.tabs.onReplaced) {
        chrome.tabs.onReplaced.removeListener(onReplaced);
      }
      clearTimeout(timer);
      clearTimeout(pollTimer);
      resolve({ ok, tabId: activeTabId, reason });
    };

    const onUpdated = (updatedTabId, info, tab) => {
      if (updatedTabId !== activeTabId) return;
      if (info.status || info.url) {
        extLog("debug", "catchUp tab updated", {
          tabId: updatedTabId,
          status: info.status || tab?.status,
          url: info.url || tab?.url || null,
        });
      }
      if (info.status === "loading") {
        sawLoading = true;
      } else if (info.status === "complete") {
        done(true, "updated_complete");
      }
    };
    const onRemoved = (removedTabId, removeInfo) => {
      if (removedTabId === activeTabId) {
        extLog("error", "catchUp tab removed before load completed", {
          tabId: removedTabId,
          windowId: removeInfo?.windowId,
          isWindowClosing: removeInfo?.isWindowClosing,
          sawLoading,
        });
        done(false, "tab_removed");
      }
    };
    const onReplaced = (addedTabId, removedTabId) => {
      if (removedTabId === activeTabId) {
        extLog("info", "catchUp tab replaced", { removedTabId, addedTabId });
        if (managedBackgroundTabIds.has(removedTabId)) {
          managedBackgroundTabIds.delete(removedTabId);
          managedBackgroundTabIds.add(addedTabId);
        }
        activeTabId = addedTabId;
        if (catchUpTabId === removedTabId) {
          catchUpTabId = addedTabId;
        }
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (chrome.tabs.onReplaced) {
      chrome.tabs.onReplaced.addListener(onReplaced);
    }
    const timer = setTimeout(() => done(true, "timeout"), timeoutMs);

    // Gentle fallback check after 600ms (never treat transient tabs.get errors as tab closure)
    const pollTimer = setTimeout(() => {
      if (settled) return;
      chrome.tabs
        .get(activeTabId)
        .then((tab) => {
          if (tab && tab.status === "complete" && sawLoading) {
            done(true, "polled_complete");
          }
        })
        .catch(() => {
          // Ignore transient "Tabs cannot be edited right now" errors during popup close
        });
    }, 600);
  });
}

async function ensureContentScriptOnTab(tabId) {
  try {
    const info = await chrome.tabs.sendMessage(tabId, { type: "SOTTLE_PAGE_INFO" });
    if (info && info.version === EXT_VERSION) return true;
  } catch {
    // Inject fresh script below
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
  await sleep(250);
  return true;
}

async function waitForXHistoryReady(tabId, timeoutMs = 15000, { requireArticles = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    if (catchUpCancelled) return { ready: false, cancelled: true, status: lastStatus };
    try {
      await ensureContentScriptOnTab(tabId);
      const status = await chrome.tabs.sendMessage(tabId, { type: "SOTTLE_CATCHUP_READY_CHECK" });
      if (status) lastStatus = status;
      if (status?.isLogin) {
        return { ready: false, isLogin: true, status };
      }
      if (status?.rateLimited) {
        return { ready: false, rateLimited: true, rateLimitReason: status.rateLimitReason || "error_banner", status };
      }
      if (status) {
        const hasTweets = status.articleCount > 0;
        const settledEmpty = Boolean(status.isEmptyState && !status.isLoading);
        const onHistoryTabs = !requireArticles && status.pathname?.startsWith("/i/history") && status.tabCount > 0 && !status.isLoading;
        if (hasTweets || settledEmpty || onHistoryTabs) {
          // Brief extra settle so first batch of articles hydrates
          await sleepCancellable(randomInt(800, 1400));
          return { ready: true, status };
        }
      }
    } catch {
      // Page still booting
    }
    await sleep(600);
  }
  return { ready: true, timedOut: true, status: lastStatus };
}

async function scrollAndCollectCurrentList(
  tabId,
  target,
  label,
  token,
  effectiveLimit,
  phaseSeenIds,
  { stopAtExisting = true, collectedArticles = null } = {}
) {
  let added = 0;
  let updated = 0;
  let stagnantRounds = 0;
  let consecutiveExisting = 0;
  let stopReason = "end";

  const processBatch = async (tweets) => {
    const newOnes = [];
    for (const t of tweets || []) {
      if (t && t.id && !phaseSeenIds.has(t.id)) {
        phaseSeenIds.add(t.id);
        newOnes.push({ ...t, collection: target });
      }
    }

    if (newOnes.length === 0) {
      return { newCount: 0, hitEarlyStop: false };
    }

    const existing = await checkExistingOnBridge(
      newOnes.map((t) => t.id),
      token
    );
    const toSave = newOnes.filter((t) => !existing.has(t.id));

    if (toSave.length > 0) {
      const report = await postBatchToBridge(toSave, token);
      added += report.added || 0;
      updated += report.updated || 0;
      consecutiveExisting = 0;
      if (Array.isArray(collectedArticles)) {
        for (const t of toSave) {
          const needsHydration = t.needsFullFetch || (t.isArticle && !t.articleMarkdown) || t.isTruncated;
          if (needsHydration && t.url && !collectedArticles.some((a) => a.id === t.id)) {
            collectedArticles.push(t);
          }
        }
      }
    } else if (existing.size === newOnes.length) {
      consecutiveExisting += newOnes.length;
    }

    await saveCatchUpState({
      scanned: liveCatchUpState.scanned + newOnes.length,
      added: liveCatchUpState.added + (toSave.length > 0 ? toSave.length : 0),
      message: `${label} · ${phaseSeenIds.size} checked · +${added} new`,
    });

    return {
      newCount: newOnes.length,
      hitEarlyStop: stopAtExisting && catchUpStopAtExisting && consecutiveExisting >= 6,
    };
  };

  await ensureContentScriptOnTab(tabId);

  // Initial visible screen
  const initialRes = await chrome.tabs.sendMessage(tabId, {
    type: "SOTTLE_COLLECT_VISIBLE",
    collection: target,
  });
  const initOutcome = await processBatch(initialRes?.tweets || []);
  if (initOutcome.hitEarlyStop) {
    return { added, updated, reason: "caught_up" };
  }

  // Human-paced scroll loop: variable scroll distances, 2.2s-4.4s base cadence,
  // and periodic 6s-12s reading pauses every 5-8 steps.
  let stepsSinceReadingPause = 0;
  let nextReadingPauseAfter = randomInt(5, 8);

  while (!catchUpCancelled && phaseSeenIds.size < effectiveLimit && stagnantRounds < (phaseSeenIds.size === 0 ? 3 : 5)) {
    const delayMs = randomInt(2200, 4400);
    const ratio = Number(randomFloat(0.68, 1.04).toFixed(2));
    const shouldNudge = stagnantRounds >= 2;
    const step = await chrome.tabs.sendMessage(tabId, {
      type: "SOTTLE_SCROLL_STEP",
      delayMs,
      ratio,
      collection: target,
      nudge: shouldNudge,
    });

    if (step?.rateLimited) {
      stopReason = "rate_limited";
      return {
        added,
        updated,
        reason: stopReason,
        rateLimited: true,
        rateLimitReason: step.rateLimitReason || "error_banner",
      };
    }

    const outcome = await processBatch(step?.tweets || []);
    if (outcome.hitEarlyStop) {
      stopReason = "caught_up";
      break;
    }

    if (outcome.newCount > 0) {
      stagnantRounds = 0;
    } else if (step?.moved && !step?.atBottom) {
      // Still scrolling past tall media cards or already-seen items — NOT at the bottom yet!
      stagnantRounds = Math.min(stagnantRounds, 1);
    } else {
      stagnantRounds += step?.isLoading ? 0.5 : 1;
    }

    stepsSinceReadingPause += 1;
    if (
      !catchUpCancelled &&
      phaseSeenIds.size < effectiveLimit &&
      stagnantRounds < 5 &&
      stepsSinceReadingPause >= nextReadingPauseAfter
    ) {
      stepsSinceReadingPause = 0;
      nextReadingPauseAfter = randomInt(5, 8);
      await sleepCancellable(randomInt(6000, 12000));
    }
  }

  if (phaseSeenIds.size >= effectiveLimit) {
    stopReason = "limit";
  } else if (catchUpCancelled) {
    stopReason = "stopped";
  }

  return { added, updated, reason: stopReason, rateLimited: false };
}

async function navigateAndPrepareXPage(tabId, url, { requireArticles = true, timeoutMs = 18000 } = {}) {
  await chrome.tabs.update(tabId, { url });
  const loadRes = await waitForTabComplete(tabId, timeoutMs);
  if (!loadRes.ok || catchUpCancelled) {
    return { ok: false, tabId: loadRes.tabId, reason: catchUpCancelled ? "cancelled" : "closed" };
  }
  const ready = await waitForXHistoryReady(loadRes.tabId, 14000, { requireArticles });
  if (ready?.cancelled || catchUpCancelled) {
    return { ok: false, tabId: loadRes.tabId, reason: "cancelled", status: ready?.status };
  }
  if (ready?.isLogin) {
    return { ok: false, tabId: loadRes.tabId, reason: "login_required", isLogin: true, status: ready?.status };
  }
  if (ready?.rateLimited) {
    return {
      ok: false,
      tabId: loadRes.tabId,
      reason: "rate_limited",
      rateLimited: true,
      rateLimitReason: ready.rateLimitReason,
      status: ready?.status,
    };
  }
  await ensureContentScriptOnTab(loadRes.tabId);
  return { ok: true, tabId: loadRes.tabId, status: ready?.status, timedOut: Boolean(ready?.timedOut) };
}

async function runCatchUpPhase(
  tabId,
  target,
  token,
  maxItems,
  { stopAtExisting = true, profileLikesUrl = null, collectedArticles = null, initialStatus = null } = {}
) {
  const label = target === "bookmark" ? "Bookmarks" : "Likes";
  const effectiveLimit = maxItems > 0 ? maxItems : 2000;
  const directUrl =
    target === "bookmark"
      ? "https://x.com/i/history"
      : (profileLikesUrl || "https://x.com/i/history/likes");
  await saveCatchUpState({
    phase: target,
    message: `Opening ${label}…`,
  });

  let activeTabId = tabId;
  let switched = false;
  let emptyState = false;
  let lastStatus = initialStatus;

  const ensureReadyForTarget = async (navUrl) => {
    if (navUrl) {
      const nav = await navigateAndPrepareXPage(activeTabId, navUrl, { requireArticles: true });
      activeTabId = nav.tabId || activeTabId;
      lastStatus = nav.status || lastStatus;
      if (!nav.ok) {
        return {
          ok: false,
          reason: nav.reason,
          rateLimited: Boolean(nav.rateLimited),
          rateLimitReason: nav.rateLimitReason || "",
          isLogin: Boolean(nav.isLogin),
        };
      }
      if (nav.status?.isEmptyState && nav.status?.articleCount === 0) {
        emptyState = true;
      }
    }

    // Check if we're already on the target collection (e.g. /i/bookmarks or /<handle>/likes)
    await ensureContentScriptOnTab(activeTabId);
    const check = await chrome.tabs.sendMessage(activeTabId, { type: "SOTTLE_CATCHUP_READY_CHECK" }).catch(() => null);
    if (check) lastStatus = check;
    if (check?.isEmptyState && check?.articleCount === 0) {
      emptyState = true;
    }

    const onDesiredDirectPage =
      (target === "bookmark" && (check?.pathname?.includes("/bookmarks") || (check?.pathname === "/i/history" && check?.collection === "bookmark"))) ||
      (target === "like" && check?.pathname?.includes("/likes"));

    if (onDesiredDirectPage) {
      return { ok: true };
    }

    // If X redirected /i/bookmarks -> /i/history or we are on /i/history, switch to the matching tab
    const switchRes = await chrome.tabs.sendMessage(activeTabId, {
      type: "SOTTLE_SWITCH_HISTORY_TAB",
      target,
    });
    extLog("info", `catchUp switch ${target}`, {
      pathname: check?.pathname || null,
      switched: Boolean(switchRes?.switched),
      collection: switchRes?.collection || null,
      tabLabels: check?.tabLabels || [],
      articleCount: check?.articleCount ?? null,
    });

    if (switchRes?.switched) {
      const afterSwitch = await waitForXHistoryReady(activeTabId, 10000, { requireArticles: true });
      lastStatus = afterSwitch?.status || lastStatus;
      if (afterSwitch?.rateLimited) {
        return { ok: false, reason: "rate_limited", rateLimited: true, rateLimitReason: afterSwitch.rateLimitReason || "" };
      }
      if (afterSwitch?.status?.isEmptyState && afterSwitch?.status?.articleCount === 0) {
        emptyState = true;
      }
      return { ok: true };
    }

    return { ok: false, reason: "tab_not_found" };
  };

  try {
    // Prefer canonical standalone URLs first (/i/bookmarks and /<handle>/likes); fall back to /i/history
    const alreadyOnTarget =
      (target === "bookmark" && (lastStatus?.pathname?.includes("/bookmarks") || (lastStatus?.pathname === "/i/history" && lastStatus?.collection === "bookmark"))) ||
      (target === "like" && lastStatus?.pathname?.includes("/likes"));

    let prep;
    if (alreadyOnTarget) {
      prep = await ensureReadyForTarget(null);
    } else if (directUrl) {
      prep = await ensureReadyForTarget(directUrl);
    } else {
      prep = await ensureReadyForTarget("https://x.com/i/history");
    }

    if (!prep.ok && !prep.rateLimited && !prep.isLogin && directUrl && !catchUpCancelled) {
      // Fallback to /i/history if direct URL failed
      prep = await ensureReadyForTarget("https://x.com/i/history");
    }

    if (!prep.ok) {
      return {
        added: 0,
        updated: 0,
        scanned: 0,
        reason: prep.reason || "switch_failed",
        skipped: true,
        rateLimited: Boolean(prep.rateLimited),
        rateLimitReason: prep.rateLimitReason || "",
        emptyState,
        status: lastStatus,
      };
    }
    switched = true;
  } catch (err) {
    return {
      added: 0,
      updated: 0,
      scanned: 0,
      reason: `error: ${err?.message || "tab_message_failed"}`,
      skipped: true,
      emptyState,
      status: lastStatus,
    };
  }

  const phaseSeenIds = new Set();
  let phaseAdded = 0;
  let phaseUpdated = 0;
  let stopReason = "end";
  let rateLimited = false;
  let rateLimitReason = "";

  if (switched) {
    await sleepCancellable(randomInt(900, 1800));
    const firstPass = await scrollAndCollectCurrentList(
      activeTabId,
      target,
      label,
      token,
      effectiveLimit,
      phaseSeenIds,
      { stopAtExisting, collectedArticles }
    );
    phaseAdded += firstPass.added;
    phaseUpdated += firstPass.updated;
    stopReason = firstPass.reason;
    rateLimited = Boolean(firstPass.rateLimited);
    rateLimitReason = firstPass.rateLimitReason || "";

    // If /i/history yielded 0 tweets and we have a canonical standalone URL we haven't tried yet, retry directly!
    if (
      phaseSeenIds.size === 0 &&
      !emptyState &&
      !rateLimited &&
      !catchUpCancelled &&
      directUrl &&
      lastStatus?.pathname?.startsWith("/i/history")
    ) {
      extLog("info", `catchUp ${target} yielded 0 on /i/history; retrying direct URL`, { directUrl });
      const retryNav = await navigateAndPrepareXPage(activeTabId, directUrl, { requireArticles: true });
      activeTabId = retryNav.tabId || activeTabId;
      lastStatus = retryNav.status || lastStatus;
      if (retryNav.ok && !retryNav.status?.pathname?.startsWith("/i/history")) {
        const retryPass = await scrollAndCollectCurrentList(
          activeTabId,
          target,
          label,
          token,
          effectiveLimit,
          phaseSeenIds,
          { stopAtExisting, collectedArticles }
        );
        phaseAdded += retryPass.added;
        phaseUpdated += retryPass.updated;
        stopReason = retryPass.reason;
        rateLimited = Boolean(retryPass.rateLimited);
        rateLimitReason = retryPass.rateLimitReason || "";
      }
    }
  }

  return {
    added: phaseAdded,
    updated: phaseUpdated,
    scanned: phaseSeenIds.size,
    reason: stopReason,
    rateLimited,
    rateLimitReason,
    emptyState,
    status: lastStatus,
  };
}

async function startBackgroundCatchUp({ reason = "manual" } = {}) {
  if (catchUpRunning) {
    return { ok: true, alreadyRunning: true, state: liveCatchUpState };
  }

  const state = await getState();
  const token = state.sottleToken || "";
  const limit = CATCHUP_MAX_ITEMS_PER_PHASE;
  // Both scheduled and manual catch-up use incremental early-stop to avoid deep archive bursts
  const stopAtExisting = true;
  catchUpStopAtExisting = true;

  const cooldownRemainingMs = getCooldownRemainingMs(state);
  if (cooldownRemainingMs > 0) {
    const minsLeft = Math.max(1, Math.ceil(cooldownRemainingMs / 60000));
    if (reason === "scheduled") {
      await chrome.storage.local.set({ lastScheduledSkipReason: "Paused (X rate limit)" });
      return { ok: false, skipped: "rate_limit_cooldown" };
    }
    await saveCatchUpState({
      ...DEFAULT_CATCHUP_STATE,
      running: false,
      reason,
      error: `Cooling down (${minsLeft}m left) after X asked to slow down.`,
      finishedAt: new Date().toISOString(),
    });
    return { ok: false, error: "rate_limit_cooldown" };
  }

  const targetWindow = await getTargetNormalWindow();
  const allWindows = await chrome.windows.getAll({}).catch(() => []);
  extLog("info", "catchUp start", {
    reason,
    stopAtExisting,
    limit,
    targetWindow: targetWindow
      ? { id: targetWindow.id, type: targetWindow.type, state: targetWindow.state, focused: targetWindow.focused }
      : null,
    windowCount: allWindows.length,
  });

  if (reason === "scheduled") {
    if (!token) {
      await chrome.storage.local.set({ lastScheduledSkipReason: "Not paired" });
      return { ok: false, skipped: "no_token" };
    }
    if (state.lastCatchUpAt) {
      const elapsedMs = Date.now() - new Date(state.lastCatchUpAt).getTime();
      if (Number.isFinite(elapsedMs) && elapsedMs < 2 * 60 * 1000) {
        return { ok: false, skipped: "cooldown" };
      }
    }
    if (!targetWindow) {
      await chrome.storage.local.set({ lastScheduledSkipReason: "No Chrome window" });
      return { ok: false, skipped: "no_window" };
    }
  }

  const health = await checkBridgeOnline(token);
  if (!health.ok) {
    const skipLabel =
      health.reason === "auth_invalid"
        ? "Invalid token"
        : health.reason === "no_token"
        ? "Not paired"
        : "Waiting for Sottle";
    if (reason === "scheduled") {
      await chrome.storage.local.set({ lastScheduledSkipReason: skipLabel });
    } else {
      await saveCatchUpState({
        ...DEFAULT_CATCHUP_STATE,
        running: false,
        reason,
        error:
          health.reason === "auth_invalid"
            ? "Invalid Sottle pairing token."
            : "Sottle is offline. Open Sottle before catching up.",
        finishedAt: new Date().toISOString(),
      });
    }
    return { ok: false, error: health.reason };
  }

  catchUpRunning = true;
  catchUpCancelled = false;
  catchUpTabId = null;
  await updateBadge(0, true);
  await chrome.storage.local.set({ lastScheduledSkipReason: "" });

  await saveCatchUpState({
    running: true,
    reason,
    phase: "opening",
    message: "Opening X History in background tab…",
    scanned: 0,
    added: 0,
    updated: 0,
    error: "",
    startedAt: new Date().toISOString(),
    finishedAt: null,
  });

  let totalAdded = 0;
  let totalUpdated = 0;
  let totalScanned = 0;
  let errorMsg = "";
  let ownsCatchUpTab = true;
  let ownsCatchUpWindowId = null;

  try {
    const startUrl = "https://x.com/i/history";
    const createProps = {
      url: startUrl,
      active: false,
    };
    if (targetWindow && typeof targetWindow.id === "number") {
      createProps.windowId = targetWindow.id;
    }
    const bgTab = await chrome.tabs.create(createProps);
    if (!bgTab || typeof bgTab.id !== "number") {
      throw new Error("Could not create background tab.");
    }
    managedBackgroundTabIds.add(bgTab.id);
    extLog("info", "catchUp created tab", {
      tabId: bgTab.id,
      windowId: bgTab.windowId,
      status: bgTab.status,
      pendingUrl: bgTab.pendingUrl || null,
      url: bgTab.url || null,
    });
    catchUpTabId = bgTab.id;

    let loadRes = await waitForTabComplete(catchUpTabId, 20000);
    catchUpTabId = loadRes.tabId;
    managedBackgroundTabIds.add(catchUpTabId);

    // Tier 2 fallback: if a duplicate-tab closer or browser deduplicator killed the new tab,
    // retry in an isolated unfocused popup window so it never collides with existing tabs.
    if (!loadRes.ok && loadRes.reason === "tab_removed" && !catchUpCancelled) {
      extLog("info", "catchUp retrying in isolated background window after tab_removed");
      catchUpTabId = null;
      try {
        const win = await chrome.windows.create({
          url: startUrl,
          type: "popup",
          focused: false,
          width: 1080,
          height: 860,
        });
        const winTab = win?.tabs?.[0];
        if (win && typeof win.id === "number" && winTab && typeof winTab.id === "number") {
          ownsCatchUpWindowId = win.id;
          ownsCatchUpTab = true;
          catchUpTabId = winTab.id;
          managedBackgroundTabIds.add(catchUpTabId);
          extLog("info", "catchUp created isolated window", { windowId: win.id, tabId: winTab.id });
          loadRes = await waitForTabComplete(catchUpTabId, 20000);
          catchUpTabId = loadRes.tabId;
          managedBackgroundTabIds.add(catchUpTabId);
        }
      } catch (winErr) {
        extLog("error", "catchUp isolated window fallback failed", { error: winErr?.message });
      }
    }

    // Tier 3 fallback: reuse an already-open bookmarks/history tab non-destructively (never close user's tab!)
    if (!loadRes.ok && loadRes.reason === "tab_removed" && !catchUpCancelled) {
      const existingTabs = await chrome.tabs
        .query({
          url: [
            "https://x.com/i/bookmarks*",
            "https://twitter.com/i/bookmarks*",
            "https://x.com/i/history*",
            "https://twitter.com/i/history*",
          ],
        })
        .catch(() => []);
      if (existingTabs.length > 0 && typeof existingTabs[0].id === "number") {
        catchUpTabId = existingTabs[0].id;
        ownsCatchUpTab = false;
        ownsCatchUpWindowId = null;
        loadRes = { ok: true, tabId: catchUpTabId, reason: "reused_existing" };
        extLog("info", "catchUp reusing existing X tab non-destructively", { tabId: catchUpTabId });
      }
    }

    if (!loadRes.ok || catchUpCancelled) {
      throw new Error(
        catchUpCancelled
          ? "Cancelled"
          : `Background tab closed before loading (${loadRes.reason || "unknown"}).`
      );
    }

    const ready = await waitForXHistoryReady(catchUpTabId, 16000, { requireArticles: true });
    extLog("info", "catchUp ready check", {
      ready: ready.ready,
      isLogin: Boolean(ready.isLogin),
      rateLimited: Boolean(ready.rateLimited),
      timedOut: Boolean(ready.timedOut),
      pathname: ready.status?.pathname || null,
      profileLikesUrl: ready.status?.profileLikesUrl || null,
      articleCount: ready.status?.articleCount ?? null,
      tabCount: ready.status?.tabCount ?? null,
      tabLabels: ready.status?.tabLabels || [],
      isEmptyState: Boolean(ready.status?.isEmptyState),
    });
    if (ready.cancelled || catchUpCancelled) {
      throw new Error("Cancelled");
    }
    if (ready.isLogin) {
      throw new Error("Please sign in to x.com in Chrome first.");
    }
    if (ready.rateLimited) {
      await triggerRateLimitCooldown(ready.rateLimitReason);
      await syncCatchUpAlarm();
      throw new Error("Paused for 45m — X asked to slow down.");
    }

    const profileLikesUrl = ready?.status?.profileLikesUrl || null;
    const articlesToHydrate = [];
    let hitRateLimit = false;
    let rateLimitReason = "";

    const bookmarkReport = await runCatchUpPhase(catchUpTabId, "bookmark", token, limit, {
      stopAtExisting,
      collectedArticles: articlesToHydrate,
      initialStatus: ready?.status || null,
    });
    totalAdded += bookmarkReport.added;
    totalUpdated += bookmarkReport.updated;
    totalScanned += bookmarkReport.scanned;
    if (bookmarkReport.rateLimited) {
      hitRateLimit = true;
      rateLimitReason = bookmarkReport.rateLimitReason || "error_banner";
    }

    const resolvedProfileLikesUrl = profileLikesUrl || bookmarkReport.status?.profileLikesUrl || null;
    let likeReport = { added: 0, updated: 0, scanned: 0, reason: "skipped", emptyState: false };
    if (!catchUpCancelled && !hitRateLimit) {
      // Natural pause before switching from Bookmarks to Likes
      await sleepCancellable(randomInt(2600, 4800));
    }
    if (!catchUpCancelled && !hitRateLimit) {
      likeReport = await runCatchUpPhase(catchUpTabId, "like", token, limit, {
        stopAtExisting,
        profileLikesUrl: resolvedProfileLikesUrl,
        collectedArticles: articlesToHydrate,
      });
      totalAdded += likeReport.added;
      totalUpdated += likeReport.updated;
      totalScanned += likeReport.scanned;
      if (likeReport.rateLimited) {
        hitRateLimit = true;
        rateLimitReason = likeReport.rateLimitReason || "error_banner";
      }
    }

    // Reuse the owned background tab (or a dedicated tab if reusing user's history tab) to hydrate X Articles
    // Capped at MAX_HYDRATIONS_PER_RUN with 4s-9s randomized pacing between detail pages.
    let hydratedArticles = 0;
    const hydrationBatch = articlesToHydrate.slice(0, MAX_HYDRATIONS_PER_RUN);
    const deferredArticles = Math.max(0, articlesToHydrate.length - hydrationBatch.length);
    if (!catchUpCancelled && !hitRateLimit && hydrationBatch.length > 0) {
      await sleepCancellable(randomInt(2500, 4800));
      let articleTabId = ownsCatchUpTab ? catchUpTabId : null;
      let ownsArticleTab = false;
      try {
        if (articleTabId === null && !catchUpCancelled) {
          const artWin = await chrome.windows.create({
            url: "about:blank",
            type: "popup",
            focused: false,
            width: 1080,
            height: 860,
          });
          articleTabId = artWin?.tabs?.[0]?.id ?? null;
          ownsArticleTab = articleTabId !== null;
          if (articleTabId !== null) managedBackgroundTabIds.add(articleTabId);
        }
        if (articleTabId !== null) {
          for (let i = 0; i < hydrationBatch.length; i += 1) {
            if (catchUpCancelled || hitRateLimit) break;
            const art = hydrationBatch[i];
            await saveCatchUpState({
              phase: "articles",
              message: `Reading article ${i + 1}/${hydrationBatch.length}…`,
            });
            try {
              const result = await extractFullArticleInTab(articleTabId, art);
              if (result?.rateLimited) {
                hitRateLimit = true;
                rateLimitReason = result.rateLimitReason || "error_banner";
                break;
              }
              const hydrated = result?.tweet;
              extLog("info", "catchUp post hydrated", {
                id: art.id,
                isArticle: Boolean(hydrated?.isArticle),
                title: hydrated?.articleTitle || null,
                textLen: hydrated?.text?.length || 0,
                markdownLen: hydrated?.articleMarkdown?.length || 0,
              });
              if (hydrated && (hydrated.articleMarkdown || (hydrated.text && hydrated.text.length > (art.text || "").length))) {
                await postBatchToBridge([hydrated], token);
                hydratedArticles += 1;
              }
            } catch (artErr) {
              extLog("error", "catchUp post hydration failed", { id: art.id, error: artErr?.message });
            }
            if (i + 1 < hydrationBatch.length && !catchUpCancelled && !hitRateLimit) {
              await sleepCancellable(randomInt(4200, 9000));
            }
          }
        }
      } finally {
        if (ownsArticleTab && articleTabId !== null) {
          managedBackgroundTabIds.delete(articleTabId);
          chrome.tabs.remove(articleTabId).catch(() => {});
        }
      }
    }

    if (hitRateLimit) {
      await triggerRateLimitCooldown(rateLimitReason);
      await syncCatchUpAlarm();
      const nowIso = new Date().toISOString();
      const savedNote = totalAdded > 0 ? ` (+${totalAdded} saved first)` : "";
      await saveCatchUpState({
        running: false,
        phase: "cooldown",
        message: "",
        scanned: totalScanned,
        added: totalAdded,
        updated: totalUpdated,
        error: `Paused for 45m — X asked to slow down${savedNote}.`,
        finishedAt: nowIso,
      });
      await flushExtensionLogs();
      return { ok: false, rateLimited: true, added: totalAdded, updated: totalUpdated, scanned: totalScanned };
    }

    const nowIso = new Date().toISOString();
    const zeroScanFailure =
      !catchUpCancelled &&
      totalScanned === 0 &&
      !(bookmarkReport.emptyState && likeReport.emptyState);

    const fmtReason = (r) =>
      r === "limit" ? `cap ${limit}` : r === "caught_up" ? "caught up" : r === "end" ? "end" : r;
    const articleNote = hydratedArticles > 0 ? ` · ${hydratedArticles} article${hydratedArticles === 1 ? "" : "s"} read` : "";
    const detailNote = `Bookmarks ${bookmarkReport.scanned} (${fmtReason(bookmarkReport.reason)}) · Likes ${likeReport.scanned} (${fmtReason(likeReport.reason)})${articleNote}`;

    if (zeroScanFailure) {
      const zeroErr = "No X posts were readable in the background tab (0 scanned). Open x.com/i/bookmarks to verify X is logged in & loading, then retry.";
      await chrome.storage.local.set({
        lastSyncSummary: "0 scanned (check X tab)",
        lastScheduledSkipReason: "0 posts scanned",
      });
      await saveCatchUpState({
        running: false,
        phase: "error",
        message: detailNote,
        scanned: 0,
        added: 0,
        updated: 0,
        error: zeroErr,
        finishedAt: nowIso,
      });
      extLog("error", "catchUp scanned 0 posts", {
        bookmarkReason: bookmarkReport.reason,
        likeReason: likeReport.reason,
        bookmarkPathname: bookmarkReport.status?.pathname || null,
        likePathname: likeReport.status?.pathname || null,
        bookmarkTabs: bookmarkReport.status?.tabLabels || [],
        likeTabs: likeReport.status?.tabLabels || [],
        profileLikesUrl: resolvedProfileLikesUrl,
      });
      await flushExtensionLogs();
      return { ok: false, error: zeroErr, added: 0, updated: 0, scanned: 0 };
    }

    const summary = catchUpCancelled
      ? `Stopped · +${totalAdded} synced`
      : totalAdded > 0
      ? `+${totalAdded} caught up`
      : "Up to date";

    const storagePatch = {
      lastSyncSummary: summary,
      lastSyncAt: nowIso,
      lastScheduledSkipReason: "",
      rateLimitCooldownUntil: null,
    };
    if (!catchUpCancelled) {
      storagePatch.lastCatchUpAt = nowIso;
    }
    await chrome.storage.local.set(storagePatch);
    await syncCatchUpAlarm(null, { forceRescheduleJitter: !catchUpCancelled });

    await saveCatchUpState({
      running: false,
      phase: "done",
      message: catchUpCancelled
        ? `Stopped (+${totalAdded} saved · ${detailNote})`
        : totalAdded > 0
        ? `Done: +${totalAdded} new · ${detailNote}`
        : `Up to date · ${detailNote}`,
      scanned: totalScanned,
      added: totalAdded,
      updated: totalUpdated,
      error: "",
      finishedAt: nowIso,
    });

    extLog("info", "catchUp finished", {
      totalAdded,
      totalUpdated,
      totalScanned,
      hydratedArticles,
      deferredArticles,
      bookmarkReason: bookmarkReport.reason,
      likeReason: likeReport.reason,
      bookmarkPathname: bookmarkReport.status?.pathname || null,
      likePathname: likeReport.status?.pathname || null,
      profileLikesUrl: resolvedProfileLikesUrl,
    });
    await flushExtensionLogs();
    return { ok: true, added: totalAdded, updated: totalUpdated, scanned: totalScanned };
  } catch (err) {
    errorMsg = err?.message || "Catch-up failed";
    const cancelled = catchUpCancelled || errorMsg === "Cancelled";
    extLog(cancelled ? "info" : "error", "catchUp failed", {
      error: errorMsg,
      cancelled,
      totalAdded,
      totalScanned,
    });
    await flushExtensionLogs();
    if (!cancelled && reason === "scheduled") {
      await chrome.storage.local.set({ lastScheduledSkipReason: errorMsg });
    }
    await saveCatchUpState({
      running: false,
      phase: cancelled ? "stopped" : "error",
      message: cancelled ? `Stopped (+${totalAdded} saved)` : "",
      scanned: totalScanned,
      added: totalAdded,
      updated: totalUpdated,
      error: cancelled ? "" : errorMsg,
      finishedAt: new Date().toISOString(),
    });
    return { ok: false, cancelled, error: errorMsg };
  } finally {
    const tabToClose = ownsCatchUpTab ? catchUpTabId : null;
    const winToClose = ownsCatchUpWindowId;
    if (catchUpTabId !== null) {
      managedBackgroundTabIds.delete(catchUpTabId);
    }
    catchUpTabId = null;
    catchUpRunning = false;
    catchUpCancelled = false;
    if (winToClose !== null) {
      chrome.windows.remove(winToClose).catch(() => {});
    } else if (tabToClose !== null) {
      chrome.tabs.remove(tabToClose).catch(() => {});
    }
    const latest = await getState();
    await updateBadge((latest.pendingQueue || []).length, false);
  }
}

// MARK: - Runtime Messages

async function enqueueWebClip(clip, curate = false) {
  if (!clip || !clip.sourceId) return { ok: false };
  const state = await getState();
  const list = Array.isArray(state.pendingWebClips) ? [...state.pendingWebClips] : [];
  const filtered = list.filter((entry) => entry?.clip?.sourceId !== clip.sourceId);
  filtered.push({ clip, curate: Boolean(curate), queuedAt: Date.now() });
  const trimmed = filtered.slice(-100);
  await chrome.storage.local.set({ pendingWebClips: trimmed });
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
  return { flushed, remaining: remaining.length };
}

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

  if (msg.type === "SOTTLE_ENQUEUE_TWEETS") {
    enqueueTweets(msg.tweets, { skipIfExisting: Boolean(msg.skipIfExisting) })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ status: "error", error: err.message }));
    return true;
  }

  if (msg.type === "SOTTLE_FLUSH_QUEUE") {
    Promise.all([flushQueue(), flushWebClips()])
      .then(([tweetRes, clipRes]) => sendResponse({ ...tweetRes, webClipsFlushed: clipRes.flushed }))
      .catch((err) => sendResponse({ status: "error", error: err.message }));
    return true;
  }

  if (msg.type === "SOTTLE_START_CATCHUP") {
    // Launch asynchronously so closing the popup never interrupts the catch-up run
    startBackgroundCatchUp({ reason: "manual" });
    sendResponse({ ok: true, started: true });
    return true;
  }

  if (msg.type === "SOTTLE_STOP_CATCHUP") {
    catchUpCancelled = true;
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "SOTTLE_GET_CATCHUP_STATE") {
    getState()
      .then((s) =>
        sendResponse({
          ok: true,
          state: catchUpRunning ? liveCatchUpState : s.catchUpState || DEFAULT_CATCHUP_STATE,
          schedule: computeScheduleStatus(s),
        })
      )
      .catch(() =>
        sendResponse({
          ok: true,
          state: catchUpRunning ? liveCatchUpState : DEFAULT_CATCHUP_STATE,
          schedule: null,
        })
      );
    return true;
  }

  if (msg.type === "SOTTLE_CHECK_SCHEDULE") {
    maybeRunScheduledCatchUp({
      trigger: "popup",
      ignoreRetryBackoff: Boolean(msg.ignoreRetryBackoff),
    })
      .then(async (res) => {
        const s = await getState();
        sendResponse({ ok: true, ...res, schedule: computeScheduleStatus(s) });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "SOTTLE_UPDATE_CATCHUP_SCHEDULE") {
    const minutes = Number(msg.minutes ?? 0);
    chrome.storage.local
      .set({ autoCatchUpIntervalMinutes: minutes, lastScheduledSkipReason: "" })
      .then(() => syncCatchUpAlarm(minutes, { forceRescheduleJitter: true }))
      .then(async () => {
        const s = await getState();
        sendResponse({ ok: true, minutes, schedule: computeScheduleStatus(s) });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // MARK: - Declarative Capture Plugin Recipes Messages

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

  if (msg.type === "SOTTLE_RECIPE_CAPTURE_ITEMS") {
    handleRecipeCapturedItems(msg.pluginId, msg.sourceType, msg.items, {
      skipIfExisting: Boolean(msg.skipIfExisting),
      upgradeOnlyIfExisting: Boolean(msg.upgradeOnlyIfExisting),
    })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message }));
    return true;
  }

  if (msg.type === "SOTTLE_START_RECIPE_SYNC") {
    startRecipeCatchUp(msg.pluginId, { reason: "manual" });
    sendResponse({ ok: true, started: true });
    return true;
  }

  if (msg.type === "SOTTLE_STOP_RECIPE_SYNC") {
    if (msg.pluginId) {
      recipeSyncCancelledIds.add(msg.pluginId);
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "SOTTLE_UPDATE_RECIPE_SCHEDULE") {
    updateRecipeSchedule(msg.pluginId, Number(msg.minutes ?? 0))
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message }));
    return true;
  }

  return false;
});

// MARK: - Declarative Capture Plugin Engine (MV3 Dynamic Registration + Anti-Risk Catch-Up)

const RECIPE_SCRIPT_ID = "sottle-recipe-engine";
const activeRecipeSyncIds = new Set();
const recipeSyncCancelledIds = new Set();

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

async function registerGrantedRecipeContentScripts(recipes) {
  const grantedMatches = [];
  for (const env of recipes || []) {
    if (await hasHostPermissionForRecipe(env)) {
      for (const pat of getRecipeMatchPatterns(env)) {
        if (!grantedMatches.includes(pat)) grantedMatches.push(pat);
      }
    }
  }

  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [RECIPE_SCRIPT_ID] });
    if (existing && existing.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [RECIPE_SCRIPT_ID] });
    }
    if (grantedMatches.length > 0) {
      await chrome.scripting.registerContentScripts([
        {
          id: RECIPE_SCRIPT_ID,
          matches: grantedMatches,
          js: ["recipe-content.js"],
          runAt: "document_idle",
          persistAcrossSessions: true,
        },
      ]);
      // Also inject into already-open tabs matching granted patterns
      try {
        const openTabs = await chrome.tabs.query({ url: grantedMatches });
        for (const tab of openTabs) {
          if (tab.id) {
            chrome.scripting
              .executeScript({ target: { tabId: tab.id }, files: ["recipe-content.js"] })
              .catch(() => {});
          }
        }
      } catch {
        // Ignore query issues
      }
    }
  } catch (err) {
    extLog("warn", "registerGrantedRecipeContentScripts failed", { error: err?.message });
  }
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
    if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}`, recipes: state.installedCaptureRecipes || [] };
    const data = await resp.json();
    const recipes = Array.isArray(data.recipes) ? data.recipes : [];
    await chrome.storage.local.set({
      installedCaptureRecipes: recipes,
      lastRecipesFetchAt: Date.now(),
    });
    await registerGrantedRecipeContentScripts(recipes);
    return { ok: true, recipes };
  } catch (err) {
    return { ok: false, reason: err?.message || "offline", recipes: state.installedCaptureRecipes || [] };
  }
}

async function checkExistingSourceIdsOnBridge(sourceType, sourceIds, token) {
  const matched = new Set();
  if (!token || !sourceType || !Array.isArray(sourceIds) || sourceIds.length === 0) return matched;
  const CHUNK = 80;
  try {
    for (let i = 0; i < sourceIds.length; i += CHUNK) {
      const chunk = sourceIds.slice(i, i + CHUNK);
      const resp = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/items?source=${encodeURIComponent(sourceType)}&source_ids=${encodeURIComponent(chunk.join(","))}`,
        { headers: bridgeHeaders(token) },
        5000
      );
      if (!resp.ok) continue;
      const data = await resp.json();
      for (const id of data.existingIds || []) matched.add(id);
    }
  } catch {
    // Non-fatal
  }
  return matched;
}

async function postRecipeItemsToBridge(sourceType, pluginId, items, token) {
  if (!items || items.length === 0) return { added: 0, updated: 0 };
  const resp = await fetchWithTimeout(
    `${BRIDGE_BASE}/v1/items`,
    {
      method: "POST",
      headers: bridgeHeaders(token, true),
      body: JSON.stringify({
        sourceType,
        pluginId,
        curate: false,
        items,
      }),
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

async function handleRecipeCapturedItems(pluginId, sourceType, items, { skipIfExisting = false, upgradeOnlyIfExisting = false } = {}) {
  const valid = (Array.isArray(items) ? items : []).filter((it) => it && it.sourceId);
  if (valid.length === 0) return { ok: true, added: 0, updated: 0 };
  const state = await getState();
  const token = state.sottleToken || "";
  if (!token) return { ok: false, reason: "no_token" };

  let targetItems = valid;
  if (skipIfExisting || upgradeOnlyIfExisting) {
    const existing = await checkExistingSourceIdsOnBridge(
      sourceType,
      valid.map((it) => it.sourceId),
      token
    );
    if (upgradeOnlyIfExisting) {
      targetItems = valid.filter((it) => existing.has(it.sourceId));
    } else if (skipIfExisting) {
      targetItems = valid.filter((it) => !existing.has(it.sourceId));
    }
  }
  if (targetItems.length === 0) {
    return { ok: true, added: 0, updated: 0, skipped: valid.length };
  }

  const report = await postRecipeItemsToBridge(sourceType, pluginId, targetItems, token);
  if (report.added > 0 || report.updated > 0) {
    extLog("info", `recipe capture (${pluginId})`, {
      sourceType,
      added: report.added,
      updated: report.updated,
    });
  }
  return { ok: true, ...report };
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
  // Refresh recipes quietly every ~5 minutes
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
        break; // Run at most one recipe sync at a time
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

  let managedWindowId = null;
  let managedTabId = null;
  let totalScanned = 0;
  let totalAdded = 0;
  let totalUpdated = 0;
  let totalHydrated = 0;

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
    const initialSettleMin = Number(anti.initialSettleMinMs || 2000);
    const initialSettleMax = Number(anti.initialSettleMaxMs || 3400);
    const scrollDelayMin = Number(anti.scrollDelayMinMs || 1700);
    const scrollDelayMax = Number(anti.scrollDelayMaxMs || 3600);
    const scrollStepMin = Number(anti.scrollStepMinPx || 520);
    const scrollStepMax = Number(anti.scrollStepMaxPx || 980);
    const readingPauseEvery = Number(anti.readingPauseEvery || 5);
    const readingPauseMin = Number(anti.readingPauseMinMs || 3200);
    const readingPauseMax = Number(anti.readingPauseMaxMs || 6200);
    const modalDelayMin = Number(anti.modalDelayMinMs || 4500);
    const modalDelayMax = Number(anti.modalDelayMaxMs || 8500);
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

    const entryUrl = recipe?.profile?.entryUrl || `https://${(envelope.domains || [])[0] || ""}/`;
    const popupWin = await chrome.windows.create({
      url: entryUrl,
      type: "popup",
      focused: false,
      width: 1120,
      height: 860,
    });
    managedWindowId = popupWin?.id ?? null;
    managedTabId = popupWin?.tabs?.[0]?.id ?? null;
    if (managedTabId === null) throw new Error("Unable to open background window.");
    managedBackgroundTabIds.add(managedTabId);

    const loadRes = await waitForTabComplete(managedTabId, 20000);
    if (!loadRes.ok) throw new Error(`Timed out loading ${envelope.name}.`);
    managedTabId = loadRes.tabId;
    managedBackgroundTabIds.add(managedTabId);

    // Human initial settle delay (avoids instant <50ms bot interaction signals)
    await sleepRecipe(randomInt(initialSettleMin, initialSettleMax));
    if (isCancelled()) throw new Error("Cancelled");

    await ensureRecipeContentScriptOnTab(managedTabId);

    // Resolve logged-in userId (retry a few times while SPA sidebar mounts)
    let userId = null;
    let lastPing = null;
    for (let attempt = 0; attempt < 10 && !isCancelled(); attempt += 1) {
      try {
        lastPing = await chrome.tabs.sendMessage(managedTabId, {
          type: "SOTTLE_RECIPE_PING",
          envelope,
        });
        if (lastPing?.risk?.blocked) {
          throw new Error(`RISK_BLOCKED:${lastPing.risk.reason}`);
        }
        if (lastPing?.risk?.isLogin) {
          throw new Error(`Please sign in to ${envelope.name} in Chrome first.`);
        }
        if (lastPing?.userId) {
          userId = lastPing.userId;
          break;
        }
      } catch (pingErr) {
        if (String(pingErr?.message || "").startsWith("RISK_BLOCKED:") || String(pingErr?.message || "").includes("sign in")) {
          throw pingErr;
        }
      }
      await sleepRecipe(900);
    }

    if (!userId && (recipe.collections || []).some((c) => String(c.urlTemplate || "").includes("{userId}"))) {
      throw new Error(`Not signed in to ${envelope.name}. Open ${entryUrl} in Chrome, sign in, then retry.`);
    }

    const collections = Array.isArray(recipe.collections) ? recipe.collections : [];
    let remainingHydrationBudget = maxHydrations;

    for (let colIdx = 0; colIdx < collections.length; colIdx += 1) {
      if (isCancelled()) break;
      const col = collections[colIdx];
      const targetUrl = String(col.urlTemplate || "").replace("{userId}", encodeURIComponent(userId || ""));
      if (!targetUrl) continue;

      await saveRecipeSyncState(pluginId, {
        phase: col.id,
        message: `Loading ${col.nativeLabel || col.label}…`,
      });

      await chrome.tabs.update(managedTabId, { url: targetUrl });
      const colLoad = await waitForTabComplete(managedTabId, 20000);
      if (!colLoad.ok) throw new Error(`Timed out loading ${col.label}.`);
      managedTabId = colLoad.tabId;
      managedBackgroundTabIds.add(managedTabId);

      // Human settle delay before scanning cards
      await sleepRecipe(randomInt(initialSettleMin, initialSettleMax));
      if (isCancelled()) break;
      await ensureRecipeContentScriptOnTab(managedTabId);

      // Wait briefly for feed cards to mount in the SPA
      for (let w = 0; w < 8 && !isCancelled(); w += 1) {
        const ping = await chrome.tabs.sendMessage(managedTabId, {
          type: "SOTTLE_RECIPE_PING",
          envelope,
        });
        if (ping?.risk?.blocked) throw new Error(`RISK_BLOCKED:${ping.risk.reason}`);
        if (ping?.risk?.isLogin) throw new Error(`Please sign in to ${envelope.name} in Chrome first.`);
        if ((ping?.cardCount || 0) > 0) break;
        await sleepRecipe(750);
      }

      const seenInCollection = new Set();
      const newIdsToHydrate = [];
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

        const visible = Array.isArray(scan?.items) ? scan.items : [];
        const freshBatch = [];
        for (const it of visible) {
          if (it?.sourceId && !seenInCollection.has(it.sourceId)) {
            seenInCollection.add(it.sourceId);
            freshBatch.push(it);
          }
        }

        if (freshBatch.length > 0) {
          stagnantRounds = 0;
          totalScanned += freshBatch.length;
          const existingIds = await checkExistingSourceIdsOnBridge(
            envelope.sourceType,
            freshBatch.map((it) => it.sourceId),
            token
          );
          const toInsert = [];
          for (const it of freshBatch) {
            if (existingIds.has(it.sourceId)) {
              consecutiveExisting += 1;
            } else {
              consecutiveExisting = 0;
              toInsert.push(it);
              if (newIdsToHydrate.length < remainingHydrationBudget) {
                newIdsToHydrate.push(it.sourceId);
              }
            }
          }

          if (toInsert.length > 0) {
            const rep = await postRecipeItemsToBridge(envelope.sourceType, pluginId, toInsert, token);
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
            extLog("info", `recipe early-stop (${pluginId}/${col.id})`, { consecutiveExisting, scanned: seenInCollection.size });
            break;
          }
        } else {
          stagnantRounds += 1;
        }

        // Scroll step with human pacing & periodic reading pauses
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

      // In-page modal hydration for newly discovered cards (using already-signed card xsec_token!)
      if (!isCancelled() && newIdsToHydrate.length > 0 && remainingHydrationBudget > 0) {
        const batchHydrate = newIdsToHydrate.slice(0, remainingHydrationBudget);
        for (let h = 0; h < batchHydrate.length && !isCancelled(); h += 1) {
          const nid = batchHydrate[h];
          await saveRecipeSyncState(pluginId, {
            phase: "hydrating",
            message: `Reading note details (${h + 1}/${batchHydrate.length})…`,
          });
          const hRes = await chrome.tabs.sendMessage(managedTabId, {
            type: "SOTTLE_RECIPE_HYDRATE_MODAL",
            envelope,
            noteId: nid,
            collection: col,
          });
          if (hRes?.risk?.blocked) throw new Error(`RISK_BLOCKED:${hRes.risk.reason}`);
          if (hRes?.ok && hRes.item) {
            await postRecipeItemsToBridge(envelope.sourceType, pluginId, [hRes.item], token);
            totalHydrated += 1;
            remainingHydrationBudget -= 1;
            await saveRecipeSyncState(pluginId, { hydrated: totalHydrated });
          }
          if (h + 1 < batchHydrate.length && !isCancelled()) {
            await sleepRecipe(randomInt(modalDelayMin, modalDelayMax));
          }
        }
      }

      if (colIdx + 1 < collections.length && !isCancelled()) {
        await sleepRecipe(randomInt(2600, 4800));
      }
    }

    const nowIso = new Date().toISOString();
    const curState = await getRecipeSyncState(pluginId);
    const nextRunAt =
      curState.autoIntervalMinutes >= 60
        ? new Date(computeJitteredNextRunMs(Date.now(), curState.autoIntervalMinutes)).toISOString()
        : null;

    const cancelled = isCancelled();
    const doneMsg = cancelled
      ? `Stopped · +${totalAdded} new`
      : totalAdded > 0
      ? `Done: +${totalAdded} new${totalHydrated > 0 ? ` · ${totalHydrated} details read` : ""}`
      : totalScanned > 0
      ? `Up to date · ${totalScanned} checked`
      : `0 notes scanned — check login on ${envelope.name}`;

    await saveRecipeSyncState(pluginId, {
      running: false,
      phase: cancelled ? "stopped" : "done",
      message: doneMsg,
      scanned: totalScanned,
      added: totalAdded,
      updated: totalUpdated,
      hydrated: totalHydrated,
      error: !cancelled && totalScanned === 0 ? doneMsg : "",
      finishedAt: nowIso,
      lastSyncAt: cancelled ? curState.lastSyncAt : nowIso,
      cooldownUntil: null,
      nextRunAt,
    });

    extLog("info", `recipe sync finished (${pluginId})`, {
      reason,
      totalScanned,
      totalAdded,
      totalUpdated,
      totalHydrated,
      cancelled,
    });
    await flushExtensionLogs();
    return { ok: true, added: totalAdded, updated: totalUpdated, scanned: totalScanned, hydrated: totalHydrated };
  } catch (err) {
    const msg = String(err?.message || "Sync failed");
    const cancelled = isCancelled() || msg === "Cancelled";
    const isRiskBlocked = msg.startsWith("RISK_BLOCKED:");
    const cooldownUntil = isRiskBlocked
      ? new Date(Date.now() + 60 * 60 * 1000).toISOString()
      : null;
    const userError = cancelled
      ? ""
      : isRiskBlocked
      ? `Paused for 60m — site requested verification (${msg.replace("RISK_BLOCKED:", "")}).`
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

    extLog(cancelled ? "info" : "error", `recipe sync error (${pluginId})`, { error: msg, totalAdded, totalScanned });
    await flushExtensionLogs();
    return { ok: false, error: userError || "Cancelled", riskBlocked: isRiskBlocked };
  } finally {
    if (managedTabId !== null) managedBackgroundTabIds.delete(managedTabId);
    if (managedWindowId !== null) {
      chrome.windows.remove(managedWindowId).catch(() => {});
    } else if (managedTabId !== null) {
      chrome.tabs.remove(managedTabId).catch(() => {});
    }
    activeRecipeSyncIds.delete(pluginId);
    recipeSyncCancelledIds.delete(pluginId);
  }
}
