const BRIDGE_BASE = "http://127.0.0.1:43822";
const EXT_VERSION = chrome.runtime.getManifest().version || "0.8.0";

async function fetchWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const el = {
  bridgeBadge: document.getElementById("bridgeBadge"),
  toggleTokenBtn: document.getElementById("toggleTokenBtn"),
  versionLabel: document.getElementById("versionLabel"),
  updateBanner: document.getElementById("updateBanner"),
  updateBannerText: document.getElementById("updateBannerText"),
  openExtensionsBtn: document.getElementById("openExtensionsBtn"),
  paperDivider: document.getElementById("paperDivider"),
  paperSection: document.getElementById("paperSection"),
  paperIdBadge: document.getElementById("paperIdBadge"),
  paperTitle: document.getElementById("paperTitle"),
  savePaperBtn: document.getElementById("savePaperBtn"),
  tokenDivider: document.getElementById("tokenDivider"),
  tokenSection: document.getElementById("tokenSection"),
  tokenInput: document.getElementById("tokenInput"),
  saveTokenBtn: document.getElementById("saveTokenBtn"),
  syncDivider: document.getElementById("syncDivider"),
  syncSection: document.getElementById("syncSection"),
  lastSyncBadge: document.getElementById("lastSyncBadge"),
  catchUpBtn: document.getElementById("catchUpBtn"),
  catchUpBox: document.getElementById("catchUpBox"),
  catchUpText: document.getElementById("catchUpText"),
  stopCatchUpBtn: document.getElementById("stopCatchUpBtn"),
  scheduleSelect: document.getElementById("scheduleSelect"),
  scheduleMeta: document.getElementById("scheduleMeta"),
  queueBox: document.getElementById("queueBox"),
  queueLabel: document.getElementById("queueLabel"),
  flushQueueBtn: document.getElementById("flushQueueBtn"),
  statusBox: document.getElementById("statusBox"),
};

let detectedPaper = null; // { id, url, title, saved }
let bridgeConnected = false;
let currentToken = "";
let catchUpRunning = false;
let manualBusy = false;
let tokenEditorExpanded = false;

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

function compareSemver(a, b) {
  const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

function updateVersionBanner(bundledVersion) {
  if (bundledVersion && compareSemver(EXT_VERSION, bundledVersion) < 0) {
    el.updateBannerText.textContent = `v${bundledVersion} ready · reload in chrome://extensions`;
    el.updateBanner.classList.remove("hidden");
  } else {
    el.updateBanner.classList.add("hidden");
  }
}

function extractPaperIdFromUrl(url) {
  if (!url) return null;
  const match = url.match(
    /(?:arxiv\.org\/(?:abs|pdf|html)|ar5iv\.(?:labs\.)?arxiv\.org\/html|huggingface\.co\/papers)\/(\d{4}\.\d{4,5})(?:v\d+)?/i
  );
  return match ? match[1] : null;
}

function cleanTabPaperTitle(rawTitle, arxivId) {
  if (!rawTitle) return `arXiv:${arxivId}`;
  return (
    rawTitle
      .replace(/^\[\d{4}\.\d{4,5}(?:v\d+)?\]\s*/i, "")
      .replace(/\s*[-|–]\s*(arXiv|Hugging Face|Paper page).*$/i, "")
      .trim() || `arXiv:${arxivId}`
  );
}

function showStatus(text, kind = "") {
  el.statusBox.textContent = text;
  el.statusBox.className = `status-box ${kind}`.trim();
  el.statusBox.classList.remove("hidden");
}

function renderTokenVisibility() {
  const showTokenSection = !bridgeConnected || tokenEditorExpanded;
  el.tokenSection.classList.toggle("hidden", !showTokenSection);
  el.tokenDivider.classList.toggle("hidden", !showTokenSection);
  el.toggleTokenBtn.classList.toggle("hidden", !bridgeConnected);
}

function refreshControlStates() {
  el.catchUpBtn.disabled = manualBusy || catchUpRunning || !bridgeConnected;
  el.savePaperBtn.disabled = manualBusy || !detectedPaper || !bridgeConnected;
  el.catchUpBtn.textContent = catchUpRunning
    ? "Syncing in background…"
    : "Sync Bookmarks & Likes";
}

function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins >= 15 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function renderScheduleMeta(schedule) {
  if (!el.scheduleMeta) return;
  if (schedule?.cooldownRemainingMs > 0) {
    el.scheduleMeta.textContent = `Cooling down · ${formatDurationShort(schedule.cooldownRemainingMs)} left`;
    return;
  }
  if (!schedule || !schedule.enabled) {
    el.scheduleMeta.textContent = "Manual sync only";
    return;
  }

  const lastMs = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : NaN;
  const lastPart = Number.isFinite(lastMs)
    ? `Last ${formatDurationShort(Date.now() - lastMs)} ago`
    : "No auto-sync yet";

  if (catchUpRunning) {
    el.scheduleMeta.textContent = `${lastPart} · Running now`;
    return;
  }

  if (schedule.due) {
    const note = schedule.skipReason || (bridgeConnected ? "Due now" : "Waiting for Sottle");
    el.scheduleMeta.textContent = `${lastPart} · ${note}`;
    return;
  }

  el.scheduleMeta.textContent = `${lastPart} · Next in ${formatDurationShort(schedule.remainingMs)}`;
}

function refreshScheduleDisplay() {
  chrome.runtime.sendMessage({ type: "SOTTLE_GET_CATCHUP_STATE" }, (res) => {
    if (res?.schedule) renderScheduleMeta(res.schedule);
  });
}

function renderCatchUpState(state, { surfaceFinishedStatus = false } = {}) {
  const s = state || {};
  catchUpRunning = Boolean(s.running);
  if (catchUpRunning) {
    el.catchUpBox.classList.remove("hidden");
    el.catchUpText.textContent = s.message || "Syncing in background…";
  } else {
    el.catchUpBox.classList.add("hidden");
    const finishedMs = s.finishedAt ? Date.parse(s.finishedAt) : NaN;
    const isRecent = Number.isFinite(finishedMs) && Date.now() - finishedMs < 10 * 60 * 1000;
    if (surfaceFinishedStatus || isRecent) {
      if (s.error) {
        showStatus(s.error, "err");
      } else if (s.message) {
        showStatus(s.message, "ok");
      }
    }
  }
  refreshControlStates();
}

async function refreshQueueUI() {
  const state = await chrome.storage.local.get({
    pendingQueue: [],
    lastSyncSummary: "",
  });
  const count = Array.isArray(state.pendingQueue) ? state.pendingQueue.length : 0;
  el.queueBox.classList.toggle("hidden", count === 0);
  el.queueLabel.textContent = `${count} post${count === 1 ? "" : "s"} queued offline`;
  if (state.lastSyncSummary) {
    el.lastSyncBadge.textContent = state.lastSyncSummary;
  }
}

async function checkBridge(token) {
  if (!token) {
    bridgeConnected = false;
    el.bridgeBadge.textContent = "Not paired";
    el.bridgeBadge.className = "badge warn";
    updateVersionBanner(null);
    renderTokenVisibility();
    refreshControlStates();
    return false;
  }
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/health`,
      { headers: bridgeHeaders(token) },
      3500
    );
    if (resp.status === 401) {
      bridgeConnected = false;
      el.bridgeBadge.textContent = "Invalid token";
      el.bridgeBadge.className = "badge err";
      updateVersionBanner(null);
      renderTokenVisibility();
      refreshControlStates();
      return false;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    bridgeConnected = true;
    const xCount = data.counts?.x ?? 0;
    const arxivCount = data.counts?.arxiv ?? 0;
    el.bridgeBadge.textContent =
      arxivCount > 0 ? `${xCount} X · ${arxivCount} arXiv` : `${xCount} X`;
    el.bridgeBadge.className = "badge ok";
    updateVersionBanner(data.bundledExtensionVersion || null);
    renderTokenVisibility();
    refreshControlStates();
    return true;
  } catch (err) {
    bridgeConnected = false;
    el.bridgeBadge.textContent = err?.name === "AbortError" ? "Bridge timeout" : "Sottle offline";
    el.bridgeBadge.className = "badge warn";
    updateVersionBanner(null);
    renderTokenVisibility();
    refreshControlStates();
    return false;
  }
}

async function checkPaperSavedStatus(arxivId) {
  if (!bridgeConnected || !currentToken || !arxivId) return false;
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/arxiv/papers/${encodeURIComponent(arxivId)}`,
      {
        method: "HEAD",
        headers: bridgeHeaders(currentToken),
      },
      3500
    );
    return resp.status === 204 || resp.ok;
  } catch {
    return false;
  }
}

function renderPaperSection() {
  if (!detectedPaper) {
    el.paperSection.classList.add("hidden");
    el.paperDivider.classList.add("hidden");
    el.syncSection.classList.remove("hidden");
    el.syncDivider.classList.remove("hidden");
    return;
  }

  el.paperSection.classList.remove("hidden");
  el.paperDivider.classList.remove("hidden");
  el.syncSection.classList.add("hidden");
  el.syncDivider.classList.add("hidden");

  el.paperTitle.textContent = detectedPaper.title;
  if (detectedPaper.saved) {
    el.paperIdBadge.textContent = `arXiv:${detectedPaper.id} · Saved ✓`;
    el.paperIdBadge.className = "badge ok";
    el.savePaperBtn.textContent = "Refresh Paper in Sottle";
    el.savePaperBtn.className = "btn full-width";
  } else {
    el.paperIdBadge.textContent = `arXiv:${detectedPaper.id}`;
    el.paperIdBadge.className = "badge muted";
    el.savePaperBtn.textContent = "Save Paper to Sottle";
    el.savePaperBtn.className = "btn primary full-width";
  }
  refreshControlStates();
}

async function saveCurrentPaper() {
  if (!detectedPaper) return;
  manualBusy = true;
  refreshControlStates();
  el.savePaperBtn.textContent = "Saving…";
  showStatus(`Importing arXiv:${detectedPaper.id}…`);

  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/arxiv/papers`,
      {
        method: "POST",
        headers: bridgeHeaders(currentToken, true),
        body: JSON.stringify({ url: detectedPaper.url, id: detectedPaper.id }),
      },
      45000
    );
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data?.error?.message || `HTTP ${resp.status}`);
    }
    detectedPaper.saved = true;
    if (data.title) detectedPaper.title = data.title;
    renderPaperSection();
    showStatus(
      data.added ? `Saved arXiv:${data.arxivId} to Sottle` : `Refreshed arXiv:${data.arxivId} in Sottle`,
      "ok"
    );
    await checkBridge(currentToken);
  } catch (err) {
    showStatus(`Save failed: ${err.message}`, "err");
    renderPaperSection();
  } finally {
    manualBusy = false;
    refreshControlStates();
  }
}

async function inspectActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url) {
    detectedPaper = null;
    renderPaperSection();
    return;
  }

  const paperId = extractPaperIdFromUrl(tab.url);
  if (paperId) {
    const saved = await checkPaperSavedStatus(paperId);
    detectedPaper = {
      id: paperId,
      url: tab.url,
      title: cleanTabPaperTitle(tab.title, paperId),
      saved,
    };
    renderPaperSection();
    return;
  }

  detectedPaper = null;
  renderPaperSection();
}

// Live updates from background sync & queue
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.catchUpState) {
    const prevRunning = Boolean(changes.catchUpState.oldValue?.running);
    const nextState = changes.catchUpState.newValue;
    const justFinished = prevRunning && !nextState?.running;
    renderCatchUpState(nextState, { surfaceFinishedStatus: justFinished });
    if (justFinished) {
      checkBridge(currentToken);
      refreshQueueUI();
      refreshScheduleDisplay();
    }
  }
  if (changes.pendingQueue || changes.lastSyncSummary) {
    refreshQueueUI();
  }
  if (
    changes.lastCatchUpAt ||
    changes.lastScheduledSkipReason ||
    changes.autoCatchUpIntervalMinutes ||
    changes.nextScheduledCatchUpAt ||
    changes.rateLimitCooldownUntil
  ) {
    refreshScheduleDisplay();
  }
});

// Event Listeners
el.savePaperBtn.addEventListener("click", saveCurrentPaper);
el.openExtensionsBtn?.addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions" }));
el.toggleTokenBtn.addEventListener("click", () => {
  tokenEditorExpanded = !tokenEditorExpanded;
  renderTokenVisibility();
  if (tokenEditorExpanded) el.tokenInput.focus();
});

el.saveTokenBtn.addEventListener("click", async () => {
  const token = el.tokenInput.value.trim();
  currentToken = token;
  await chrome.storage.local.set({ sottleToken: token });
  const ok = await checkBridge(token);
  if (ok) {
    tokenEditorExpanded = false;
    renderTokenVisibility();
    if (detectedPaper) {
      detectedPaper.saved = await checkPaperSavedStatus(detectedPaper.id);
      renderPaperSection();
    }
    chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" }, async (res) => {
      await Promise.all([checkBridge(currentToken), refreshQueueUI()]);
      showStatus(
        res && res.added > 0 ? `Connected · flushed +${res.added} queued.` : "Connected to Sottle.",
        "ok"
      );
    });
  } else {
    showStatus("Cannot reach Sottle on 127.0.0.1:43822. Check app & token.", "err");
  }
});

el.scheduleSelect.addEventListener("change", () => {
  const minutes = parseInt(el.scheduleSelect.value, 10) || 0;
  chrome.runtime.sendMessage({ type: "SOTTLE_UPDATE_CATCHUP_SCHEDULE", minutes }, (res) => {
    if (res?.schedule) renderScheduleMeta(res.schedule);
    showStatus(
      minutes === 0
        ? "Auto-sync disabled."
        : `Auto-sync set to every ${minutes >= 1440 ? "24 hours" : `${minutes / 60} hours`}.`,
      "ok"
    );
  });
});

el.catchUpBtn.addEventListener("click", () => {
  renderCatchUpState({
    running: true,
    message: "Opening X History in background…",
  });
  showStatus("Running in background — safe to close popup.");
  chrome.runtime.sendMessage({ type: "SOTTLE_START_CATCHUP" });
});

el.stopCatchUpBtn.addEventListener("click", () => {
  el.catchUpText.textContent = "Stopping…";
  chrome.runtime.sendMessage({ type: "SOTTLE_STOP_CATCHUP" });
});

el.flushQueueBtn.addEventListener("click", () => {
  showStatus("Retrying queued posts…");
  chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" }, async (res) => {
    await Promise.all([checkBridge(currentToken), refreshQueueUI()]);
    if (res?.status === "synced") {
      showStatus(`Synced +${res.added} queued posts.`, "ok");
    } else {
      showStatus("Sottle is still offline.", "err");
    }
  });
});

(async () => {
  el.versionLabel.textContent = `v${EXT_VERSION}`;
  const stored = await chrome.storage.local.get({
    sottleToken: "",
    autoCatchUpIntervalMinutes: 360,
    catchUpState: null,
  });
  currentToken = stored.sottleToken || "";
  el.tokenInput.value = currentToken;
  el.scheduleSelect.value = String(stored.autoCatchUpIntervalMinutes ?? 360);

  // Immediately hydrate local UI (queue, active tab, background sync state) without waiting for bridge HTTP
  renderCatchUpState(stored.catchUpState);
  refreshQueueUI();
  chrome.runtime.sendMessage({ type: "SOTTLE_GET_CATCHUP_STATE" }, (res) => {
    if (res?.state) renderCatchUpState(res.state);
    if (res?.schedule) renderScheduleMeta(res.schedule);
  });

  const [online] = await Promise.all([checkBridge(currentToken), inspectActiveTab()]);
  if (online && detectedPaper) {
    detectedPaper.saved = await checkPaperSavedStatus(detectedPaper.id);
    renderPaperSection();
  }

  if (online) {
    chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" }, () => refreshQueueUI());
  }
})();
