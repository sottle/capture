/* Sottle Capture v1.0 — Lightweight Quick-Clip Popup Controller */

const {
  BRIDGE_BASE,
  EXT_VERSION,
  DEFAULT_SCREENSHOT_BLACKLIST,
  bridgeHeaders,
  fetchWithTimeout,
  compareSemver,
  initTheme,
  canonicalizeUrl,
  computeBookmarkSourceId,
  displayDomain,
  buildIdentifier,
  isClippableWebUrl,
  getScreenshotBlockReason,
  extractPaperIdFromUrl,
  cleanTabPaperTitle,
  resizeScreenshotDataUrl,
  relativeTimeShort,
  pageContentExtractorScript,
} = SottleShared;

const el = {
  bridgeDot: document.getElementById("bridgeDot"),
  bridgeText: document.getElementById("bridgeText"),
  openDashboardBtn: document.getElementById("openDashboardBtn"),
  versionLabel: document.getElementById("versionLabel"),
  updateBanner: document.getElementById("updateBanner"),
  updateBannerText: document.getElementById("updateBannerText"),
  openExtensionsBtn: document.getElementById("openExtensionsBtn"),
  tokenDivider: document.getElementById("tokenDivider"),
  tokenSection: document.getElementById("tokenSection"),
  tokenInput: document.getElementById("tokenInput"),
  saveTokenBtn: document.getElementById("saveTokenBtn"),
  paperDivider: document.getElementById("paperDivider"),
  paperSection: document.getElementById("paperSection"),
  paperIdBadge: document.getElementById("paperIdBadge"),
  paperTitle: document.getElementById("paperTitle"),
  savePaperBtn: document.getElementById("savePaperBtn"),
  clipDivider: document.getElementById("clipDivider"),
  clipSection: document.getElementById("clipSection"),
  alreadySavedBanner: document.getElementById("alreadySavedBanner"),
  alreadySavedMeta: document.getElementById("alreadySavedMeta"),
  screenshotCard: document.getElementById("screenshotCard"),
  screenshotPreview: document.getElementById("screenshotPreview"),
  screenshotPlaceholder: document.getElementById("screenshotPlaceholder"),
  toggleScreenshotBtn: document.getElementById("toggleScreenshotBtn"),
  screenshotPillLabel: document.getElementById("screenshotPillLabel"),
  clipTitleInput: document.getElementById("clipTitleInput"),
  clipMetaLine: document.getElementById("clipMetaLine"),
  selectionBox: document.getElementById("selectionBox"),
  selectionPreview: document.getElementById("selectionPreview"),
  clipNoteInput: document.getElementById("clipNoteInput"),
  clipTagsInput: document.getElementById("clipTagsInput"),
  agentCurateToggle: document.getElementById("agentCurateToggle"),
  agentToggleSub: document.getElementById("agentToggleSub"),
  saveClipBtn: document.getElementById("saveClipBtn"),
  resultSection: document.getElementById("resultSection"),
  resultThumb: document.getElementById("resultThumb"),
  resultTitle: document.getElementById("resultTitle"),
  resultStatusText: document.getElementById("resultStatusText"),
  curateResultCard: document.getElementById("curateResultCard"),
  curateCardEyebrow: document.getElementById("curateCardEyebrow"),
  curateSummaryText: document.getElementById("curateSummaryText"),
  curateTagsRow: document.getElementById("curateTagsRow"),
  openInSottleBtn: document.getElementById("openInSottleBtn"),
  doneBtn: document.getElementById("doneBtn"),
  nonWebSection: document.getElementById("nonWebSection"),
  nonWebDashboardBtn: document.getElementById("nonWebDashboardBtn"),
  statusBox: document.getElementById("statusBox"),
  footerXDot: document.getElementById("footerXDot"),
  footerXText: document.getElementById("footerXText"),
  footerDashboardLink: document.getElementById("footerDashboardLink"),
};

let currentToken = "";
let bridgeConnected = false;
let bridgeCapabilities = {
  agentCurationAvailable: false,
  activeAgentName: "",
  visualEmbeddingAvailable: false,
};
let activeTab = null;
let detectedPaper = null; // { id, url, title, saved }
let clipContext = null; // { url, canonicalUrl, sourceId, title, description, author, markdown, readingMinutes, selectionText }
let existingBookmark = null;
let screenshotDataUrl = null;
let screenshotEnabled = true;
let screenshotBlockReason = null;
let busy = false;
let lastSavedItemId = null;
let pollTimer = null;

function openDashboard(tab = "bookmarks") {
  const url = chrome.runtime.getURL(`dashboard.html#${tab}`);
  chrome.tabs.create({ url });
}

function showStatus(text, kind = "") {
  if (!text) {
    el.statusBox.classList.add("hidden");
    return;
  }
  el.statusBox.textContent = text;
  el.statusBox.className = `status-box ${kind}`.trim();
  el.statusBox.classList.remove("hidden");
}

function setBridgeUI(state, text) {
  el.bridgeDot.className = `dot ${state}`.trim();
  el.bridgeText.textContent = text;
}

function updateVersionBanner(bundledVersion) {
  if (bundledVersion && compareSemver(EXT_VERSION, bundledVersion) < 0) {
    el.updateBannerText.textContent = `v${bundledVersion} ready · reload in chrome://extensions`;
    el.updateBanner.classList.remove("hidden");
  } else {
    el.updateBanner.classList.add("hidden");
  }
}

function renderTokenVisibility() {
  const show = !bridgeConnected;
  el.tokenSection.classList.toggle("hidden", !show);
  el.tokenDivider.classList.toggle("hidden", !show);
}

function renderAgentCapabilityUI(defaultAgentCurate) {
  if (!bridgeConnected) {
    el.agentCurateToggle.disabled = true;
    el.agentToggleSub.textContent = "Offline";
    return;
  }
  if (bridgeCapabilities.licenseActive === false) {
    el.agentCurateToggle.checked = false;
    el.agentCurateToggle.disabled = true;
    el.agentToggleSub.textContent = "Free Mode";
  } else if (bridgeCapabilities.agentCurationAvailable) {
    el.agentCurateToggle.disabled = false;
    el.agentCurateToggle.checked = Boolean(defaultAgentCurate);
    el.agentToggleSub.textContent = bridgeCapabilities.activeAgentName || "Local Agent";
  } else {
    el.agentCurateToggle.checked = false;
    el.agentCurateToggle.disabled = true;
    el.agentToggleSub.textContent = "Local-Only";
  }
}

function renderScreenshotUI() {
  if (!screenshotEnabled) {
    el.screenshotCard.classList.add("disabled");
    el.screenshotPreview.classList.add("hidden");
    el.screenshotPlaceholder.classList.remove("hidden");
    el.screenshotPlaceholder.textContent = screenshotBlockReason
      ? `Disabled · ${screenshotBlockReason}`
      : "Screenshot disabled for this clip";
    el.screenshotPillLabel.textContent = "Screenshot Off";
    return;
  }

  el.screenshotCard.classList.remove("disabled");
  el.screenshotPillLabel.textContent = "Screenshot On";
  if (screenshotDataUrl) {
    el.screenshotPreview.src = screenshotDataUrl;
    el.screenshotPreview.classList.remove("hidden");
    el.screenshotPlaceholder.classList.add("hidden");
  } else {
    el.screenshotPreview.classList.add("hidden");
    el.screenshotPlaceholder.classList.remove("hidden");
    el.screenshotPlaceholder.textContent = "Capturing preview…";
  }
}

function renderClipActions() {
  const canSave = !busy && Boolean(clipContext);
  el.saveClipBtn.disabled = !canSave;
  if (existingBookmark) {
    el.alreadySavedBanner.classList.remove("hidden");
    const rel = relativeTimeShort(existingBookmark.savedAt);
    const tagHint =
      Array.isArray(existingBookmark.tags) && existingBookmark.tags.length > 0
        ? ` · ${existingBookmark.tags.slice(0, 2).join(", ")}`
        : "";
    el.alreadySavedMeta.textContent = `Saved ${rel || "earlier"}${tagHint}`;
    el.saveClipBtn.textContent = busy
      ? "Updating…"
      : "Refresh Content & Screenshot";
    el.saveClipBtn.className = "btn full-width";
  } else {
    el.alreadySavedBanner.classList.add("hidden");
    el.saveClipBtn.textContent = busy
      ? "Saving…"
      : bridgeConnected
        ? "Save to Sottle"
        : "Queue Offline for Sottle";
    el.saveClipBtn.className = "btn primary full-width";
  }
}

async function checkBridge(token) {
  if (!token) {
    bridgeConnected = false;
    setBridgeUI("warn", "Pair token needed");
    renderTokenVisibility();
    return false;
  }
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/health`,
      { headers: bridgeHeaders(token) },
      3000
    );
    if (!resp.ok) {
      bridgeConnected = false;
      setBridgeUI("err", resp.status === 401 ? "Invalid token" : `HTTP ${resp.status}`);
      renderTokenVisibility();
      return false;
    }
    const data = await resp.json();
    bridgeConnected = true;
    bridgeCapabilities = {
      agentCurationAvailable: Boolean(data?.capabilities?.agentCurationAvailable),
      activeAgentName: String(data?.capabilities?.activeAgentName || ""),
      visualEmbeddingAvailable: Boolean(data?.capabilities?.visualEmbeddingAvailable),
      licenseActive: data?.capabilities?.licenseActive !== false,
    };
    setBridgeUI("ok", "Connected");
    updateVersionBanner(data.bundledExtensionVersion || null);
    renderTokenVisibility();
    return true;
  } catch {
    bridgeConnected = false;
    setBridgeUI("err", "Sottle offline");
    renderTokenVisibility();
    return false;
  }
}

async function captureCurrentScreenshot() {
  if (!activeTab || !screenshotEnabled) return;
  try {
    const rawDataUrl = await chrome.tabs.captureVisibleTab(activeTab.windowId, {
      format: "jpeg",
      quality: 82,
    });
    const resized = await resizeScreenshotDataUrl(rawDataUrl, 1440, 0.78);
    screenshotDataUrl = resized || rawDataUrl;
    renderScreenshotUI();
  } catch {
    screenshotDataUrl = null;
    if (screenshotEnabled) {
      el.screenshotPlaceholder.textContent = "Preview unavailable on this tab";
    }
  }
}

async function extractCurrentPageContent() {
  if (!activeTab?.id) return null;
  try {
    // Inject bundled Defuddle (Obsidian's HTML-to-Markdown engine) first; falls back cleanly to DOM walker if unavailable.
    try {
      await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        files: ["vendor/defuddle.min.js"],
      });
    } catch {
      // Ignore injection failure and let pageContentExtractorScript fallback run
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      func: pageContentExtractorScript,
    });
    return results?.[0]?.result || null;
  } catch {
    return null;
  }
}

async function checkExistingBookmark(sourceId) {
  if (!bridgeConnected || !currentToken || !sourceId) return null;
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/items/bookmark:${encodeURIComponent(sourceId)}`,
      { headers: bridgeHeaders(currentToken) },
      3000
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.item || null;
  } catch {
    return null;
  }
}

async function checkPaperSavedStatus(arxivId) {
  if (!bridgeConnected || !currentToken || !arxivId) return false;
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/arxiv/papers/${encodeURIComponent(arxivId)}`,
      { method: "HEAD", headers: bridgeHeaders(currentToken) },
      3000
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
    return;
  }
  el.paperSection.classList.remove("hidden");
  el.paperDivider.classList.remove("hidden");
  el.paperTitle.textContent = detectedPaper.title;
  el.savePaperBtn.disabled = busy || !bridgeConnected;
  if (detectedPaper.saved) {
    el.paperIdBadge.textContent = `arXiv:${detectedPaper.id} · Saved ✓`;
    el.paperIdBadge.className = "badge ok";
    el.savePaperBtn.textContent = "Refresh Paper in Sottle";
    el.savePaperBtn.className = "btn full-width";
  } else {
    el.paperIdBadge.textContent = `arXiv:${detectedPaper.id}`;
    el.paperIdBadge.className = "badge";
    el.savePaperBtn.textContent = "Save Paper to Sottle";
    el.savePaperBtn.className = "btn primary full-width";
  }
}

async function saveCurrentPaper() {
  if (!detectedPaper || !bridgeConnected) return;
  busy = true;
  renderPaperSection();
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
    if (!resp.ok) throw new Error(data?.error?.message || `HTTP ${resp.status}`);
    detectedPaper.saved = true;
    if (data.title) detectedPaper.title = data.title;
    showStatus(
      data.added ? `Saved arXiv:${data.arxivId} to Sottle` : `Refreshed arXiv:${data.arxivId}`,
      "ok"
    );
  } catch (err) {
    showStatus(`Save failed: ${err.message}`, "err");
  } finally {
    busy = false;
    renderPaperSection();
  }
}

function renderCuratedResult(item, isPending202) {
  el.clipSection.classList.add("hidden");
  el.paperSection.classList.add("hidden");
  el.paperDivider.classList.add("hidden");
  el.resultSection.classList.remove("hidden");

  el.resultTitle.textContent = item.title || clipContext?.title || "Saved Page";
  if (screenshotEnabled && screenshotDataUrl) {
    el.resultThumb.src = screenshotDataUrl;
    el.resultThumb.classList.remove("hidden");
  } else {
    el.resultThumb.classList.add("hidden");
  }

  if (isPending202 && !item.isCurated) {
    el.resultStatusText.textContent = "Saved · 202 Analyzing…";
    el.curateResultCard.classList.remove("hidden");
    const agent = bridgeCapabilities.activeAgentName
      ? ` · ${bridgeCapabilities.activeAgentName.toUpperCase()}`
      : "";
    el.curateCardEyebrow.textContent = `LOCAL AGENT SUMMARY${agent}`;
    el.curateSummaryText.textContent = "Analyzing content locally in Sottle… (safe to close popup)";
    el.curateSummaryText.classList.add("loading");
    el.curateTagsRow.classList.add("hidden");
    return;
  }

  if (item.isCurated && item.aiSummary) {
    el.resultStatusText.textContent = "Saved · 202 Curated";
    el.curateResultCard.classList.remove("hidden");
    const agent = bridgeCapabilities.activeAgentName
      ? ` · ${bridgeCapabilities.activeAgentName.toUpperCase()}`
      : "";
    el.curateCardEyebrow.textContent = `LOCAL AGENT SUMMARY${agent}`;
    el.curateSummaryText.textContent = item.aiSummary;
    el.curateSummaryText.classList.remove("loading");
    const tags = Array.isArray(item.aiTags) && item.aiTags.length > 0 ? item.aiTags : item.tags || [];
    el.curateTagsRow.innerHTML = "";
    if (tags.length > 0) {
      for (const t of tags.slice(0, 5)) {
        const span = document.createElement("span");
        span.className = "tag-chip";
        span.textContent = t.startsWith("#") ? t : `#${t}`;
        el.curateTagsRow.appendChild(span);
      }
      el.curateTagsRow.classList.remove("hidden");
    } else {
      el.curateTagsRow.classList.add("hidden");
    }
    return;
  }

  el.resultStatusText.textContent = "Saved to Bookmarks";
  el.curateResultCard.classList.add("hidden");
}

function startCuratePolling(itemId) {
  stopCuratePolling();
  let attempts = 0;
  pollTimer = setInterval(async () => {
    attempts += 1;
    if (attempts > 18) {
      stopCuratePolling();
      el.curateSummaryText.textContent = "Still organizing in background — check Sottle anytime.";
      el.curateSummaryText.classList.remove("loading");
      return;
    }
    try {
      const resp = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/items/${encodeURIComponent(itemId)}`,
        { headers: bridgeHeaders(currentToken) },
        3000
      );
      if (!resp.ok) return;
      const data = await resp.json();
      if (data?.item?.isCurated) {
        stopCuratePolling();
        renderCuratedResult(data.item, false);
      }
    } catch {
      // Ignore transient poll error
    }
  }, 2000);
}

function stopCuratePolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function saveCurrentClip() {
  if (!clipContext || busy) return;
  busy = true;
  renderClipActions();
  showStatus("");

  const title = el.clipTitleInput.value.trim() || clipContext.title || clipContext.url;
  const userNote = el.clipNoteInput.value.trim();
  const tags = el.clipTagsInput.value
    .split(/[,，\n]+/)
    .map((s) => s.trim().replace(/^#+/, ""))
    .filter(Boolean);
  const wantCurate = Boolean(el.agentCurateToggle.checked && !el.agentCurateToggle.disabled);
  const domain = displayDomain(clipContext.canonicalUrl);

  const fields = [{ label: "Captured via", value: "Sottle Capture" }];
  if (domain) fields.push({ label: "Domain", value: domain });
  if (clipContext.readingMinutes) {
    fields.push({ label: "Reading Time", value: `~${clipContext.readingMinutes} min` });
  }

  const normalizedItem = {
    sourceId: clipContext.sourceId,
    identifier: buildIdentifier(clipContext.canonicalUrl),
    url: clipContext.canonicalUrl,
    title,
    description: clipContext.description || undefined,
    author: clipContext.author || undefined,
    savedAt: new Date().toISOString(),
    rawContent: clipContext.markdown || undefined,
    contentFormat: "markdown",
    userNote: userNote || undefined,
    coverImageBase64: screenshotEnabled && screenshotDataUrl ? screenshotDataUrl : undefined,
    tags,
    fields,
  };

  // Offline fallback: enqueue in chrome.storage.local (omit base64 if very large)
  if (!bridgeConnected) {
    chrome.runtime.sendMessage(
      {
        type: "SOTTLE_ENQUEUE_WEB_CLIP",
        clip: { ...normalizedItem, coverImageBase64: undefined },
        curate: wantCurate,
      },
      () => {
        busy = false;
        showStatus("Sottle is offline — saved to local queue for auto-sync.", "ok");
        renderClipActions();
      }
    );
    return;
  }

  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/items`,
      {
        method: "POST",
        headers: bridgeHeaders(currentToken, true),
        body: JSON.stringify({
          sourceType: "bookmark",
          pluginId: "capture.web",
          curate: wantCurate,
          items: [normalizedItem],
        }),
      },
      20000
    );
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data?.error?.message || `HTTP ${resp.status}`);
    }

    lastSavedItemId = (Array.isArray(data.ids) && data.ids[0]) || `bookmark:${clipContext.sourceId}`;
    const isQueued202 = resp.status === 202 || data.curation === "queued";
    renderCuratedResult({ title, tags, isCurated: false }, isQueued202);
    if (isQueued202) {
      startCuratePolling(lastSavedItemId);
    }
  } catch (err) {
    showStatus(`Save failed: ${err.message}`, "err");
  } finally {
    busy = false;
    renderClipActions();
  }
}

function renderFooterXStatus(state, lastCatchUpAt) {
  if (state?.running) {
    el.footerXDot.className = "dot warn";
    el.footerXText.textContent = `X · ${state.message || "Syncing…"}`;
    return;
  }
  if (lastCatchUpAt) {
    el.footerXDot.className = "dot ok";
    el.footerXText.textContent = `X · Synced ${relativeTimeShort(lastCatchUpAt)}`;
    return;
  }
  el.footerXDot.className = "dot";
  el.footerXText.textContent = "X · Ready";
}

// Event Listeners
el.openDashboardBtn.addEventListener("click", () => openDashboard("bookmarks"));
el.footerDashboardLink.addEventListener("click", () => openDashboard("bookmarks"));
el.nonWebDashboardBtn.addEventListener("click", () => openDashboard("bookmarks"));
el.openExtensionsBtn?.addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions" }));
el.savePaperBtn.addEventListener("click", saveCurrentPaper);
el.saveClipBtn.addEventListener("click", saveCurrentClip);
el.doneBtn.addEventListener("click", () => window.close());

el.openInSottleBtn.addEventListener("click", () => {
  if (!lastSavedItemId) return;
  const deepLink = `sottle://item?id=${encodeURIComponent(lastSavedItemId)}`;
  chrome.tabs.create({ url: deepLink });
});

el.toggleScreenshotBtn.addEventListener("click", async () => {
  screenshotEnabled = !screenshotEnabled;
  if (screenshotEnabled && !screenshotDataUrl) {
    renderScreenshotUI();
    await captureCurrentScreenshot();
  } else {
    renderScreenshotUI();
  }
});

el.clipNoteInput.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    saveCurrentClip();
  }
});

el.saveTokenBtn.addEventListener("click", async () => {
  const token = el.tokenInput.value.trim();
  currentToken = token;
  await chrome.storage.local.set({ sottleToken: token });
  const stored = await chrome.storage.local.get({ defaultAgentCurate: true });
  const ok = await checkBridge(token);
  renderAgentCapabilityUI(stored.defaultAgentCurate);
  if (ok) {
    showStatus("Connected to Sottle.", "ok");
    if (detectedPaper) {
      detectedPaper.saved = await checkPaperSavedStatus(detectedPaper.id);
      renderPaperSection();
    }
    if (clipContext) {
      existingBookmark = await checkExistingBookmark(clipContext.sourceId);
      if (existingBookmark?.userNote && !el.clipNoteInput.value) {
        el.clipNoteInput.value = existingBookmark.userNote;
      }
      renderClipActions();
    }
    chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" });
  } else {
    showStatus("Cannot reach Sottle on 127.0.0.1:43822. Check app & token.", "err");
  }
});

window.addEventListener("unload", stopCuratePolling);

// Bootstrap
(async () => {
  await initTheme();
  el.versionLabel.textContent = `v${EXT_VERSION}`;

  const stored = await chrome.storage.local.get({
    sottleToken: "",
    defaultCaptureScreenshot: true,
    defaultAgentCurate: true,
    screenshotBlacklist: DEFAULT_SCREENSHOT_BLACKLIST,
    catchUpState: null,
    lastCatchUpAt: null,
  });

  currentToken = stored.sottleToken || "";
  el.tokenInput.value = currentToken;
  renderFooterXStatus(stored.catchUpState, stored.lastCatchUpAt);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;

  const onlinePromise = checkBridge(currentToken);

  if (!tab?.url || !isClippableWebUrl(tab.url)) {
    el.clipSection.classList.add("hidden");
    el.clipDivider.classList.add("hidden");
    el.nonWebSection.classList.remove("hidden");
    await onlinePromise;
    return;
  }

  // Detect arXiv / HF paper card
  const paperId = extractPaperIdFromUrl(tab.url);
  if (paperId) {
    detectedPaper = {
      id: paperId,
      url: tab.url,
      title: cleanTabPaperTitle(tab.title, paperId),
      saved: false,
    };
    renderPaperSection();
  }

  // Evaluate privacy blacklist for screenshot default
  screenshotBlockReason = getScreenshotBlockReason(tab.url, stored.screenshotBlacklist);
  screenshotEnabled = Boolean(stored.defaultCaptureScreenshot) && !screenshotBlockReason;
  renderScreenshotUI();

  const canonical = canonicalizeUrl(tab.url);
  const [sourceId, extracted, online] = await Promise.all([
    computeBookmarkSourceId(canonical),
    extractCurrentPageContent(),
    onlinePromise,
  ]);

  clipContext = {
    url: tab.url,
    canonicalUrl: canonical,
    sourceId,
    title: extracted?.title || tab.title || canonical,
    description: extracted?.description || "",
    author: extracted?.author || "",
    markdown: extracted?.markdown || "",
    readingMinutes: extracted?.readingMinutes || 1,
    selectionText: extracted?.selectionText || "",
  };

  el.clipTitleInput.value = clipContext.title;
  const domain = displayDomain(canonical);
  el.clipMetaLine.textContent = `${domain}${clipContext.readingMinutes ? ` · ~${clipContext.readingMinutes} min read` : ""}`;

  if (clipContext.selectionText) {
    el.selectionPreview.textContent = clipContext.selectionText;
    el.selectionBox.classList.remove("hidden");
  }

  renderAgentCapabilityUI(stored.defaultAgentCurate);

  // Capture screenshot + check existing saved status in parallel
  const tasks = [];
  if (screenshotEnabled) tasks.push(captureCurrentScreenshot());
  if (online) {
    tasks.push(
      checkExistingBookmark(sourceId).then((item) => {
        existingBookmark = item;
        if (item?.userNote && !el.clipNoteInput.value) {
          el.clipNoteInput.value = item.userNote;
        }
        renderClipActions();
      })
    );
    if (detectedPaper) {
      tasks.push(
        checkPaperSavedStatus(detectedPaper.id).then((saved) => {
          detectedPaper.saved = saved;
          renderPaperSection();
        })
      );
    }
    chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" });
  }
  renderClipActions();
  await Promise.all(tasks);
})();
