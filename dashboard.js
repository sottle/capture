/* Sottle Capture v1.0 — Full-Page Dashboard Controller */

const {
  BRIDGE_BASE,
  EXT_VERSION,
  DEFAULT_SCREENSHOT_BLACKLIST,
  bridgeHeaders,
  fetchWithTimeout,
  compareSemver,
  applyTheme,
  initTheme,
  canonicalizeUrl,
  computeBookmarkSourceId,
  displayDomain,
  buildIdentifier,
  isClippableWebUrl,
  relativeTimeShort,
} = SottleShared;

let currentToken = "";
let bridgeConnected = false;
let activeTabName = "bookmarks";
let activeCapturesSource = "bookmark";
let healthPollTimer = null;
let healthCheckInFlight = false;
let lastHealthCheckAt = 0;
let lastHealthCountsKey = "";
let capturesHasPending = false;
let hasSyncedExistingBookmarks = false;
const HEALTH_POLL_INTERVAL_MS = 5000;

// Bookmarks state
let folderNodes = []; // [{ id, parentId, name, path, depth, childFolderIds: [], directIds: [], allIds: [] }]
let folderById = new Map();
let selectedFolderIds = new Set(); // tracks selected direct-bookmark folder buckets
let collapsedFolderIds = new Set();
let hasInitializedFolderSelection = false;
let allBookmarks = []; // [{ id, title, url, canonicalUrl, sourceId, folderId, folderPath, dateAdded }]
let existingBookmarkSourceIds = new Set();
let selectedBookmarkIds = new Set();
let bookmarkFilterMode = "new"; // "all" | "new" | "existing"
let bookmarkSearchQuery = "";
let importingBookmarks = false;

const el = {
  railVersion: document.getElementById("railVersion"),
  railBridgeDot: document.getElementById("railBridgeDot"),
  railBridgeText: document.getElementById("railBridgeText"),
  railAgentDot: document.getElementById("railAgentDot"),
  railAgentText: document.getElementById("railAgentText"),
  navBookmarksBadge: document.getElementById("navBookmarksBadge"),
  navXBadge: document.getElementById("navXBadge"),
  navPluginsBadge: document.getElementById("navPluginsBadge"),
  navCapturesBadge: document.getElementById("navCapturesBadge"),
  dashUpdateBanner: document.getElementById("dashUpdateBanner"),
  dashUpdateText: document.getElementById("dashUpdateText"),
  dashReloadExtBtn: document.getElementById("dashReloadExtBtn"),

  // Bookmarks
  bookmarksPermGate: document.getElementById("bookmarksPermGate"),
  grantBookmarksPermBtn: document.getElementById("grantBookmarksPermBtn"),
  bookmarksFolderCol: document.getElementById("bookmarksFolderCol"),
  bookmarksListCol: document.getElementById("bookmarksListCol"),
  rescanBookmarksBtn: document.getElementById("rescanBookmarksBtn"),
  folderTree: document.getElementById("folderTree"),
  bookmarkSearchInput: document.getElementById("bookmarkSearchInput"),
  bmCountAll: document.getElementById("bmCountAll"),
  bmCountNew: document.getElementById("bmCountNew"),
  bmCountExisting: document.getElementById("bmCountExisting"),
  selectVisibleBtn: document.getElementById("selectVisibleBtn"),
  deselectAllBtn: document.getElementById("deselectAllBtn"),
  bookmarkList: document.getElementById("bookmarkList"),
  importSummaryText: document.getElementById("importSummaryText"),
  importProgressWrap: document.getElementById("importProgressWrap"),
  importProgressFill: document.getElementById("importProgressFill"),
  importProgressLabel: document.getElementById("importProgressLabel"),
  skipExistingToggle: document.getElementById("skipExistingToggle"),
  importBookmarksBtn: document.getElementById("importBookmarksBtn"),

  // X Sync
  xLastSyncBadge: document.getElementById("xLastSyncBadge"),
  xCatchUpBtn: document.getElementById("xCatchUpBtn"),
  xStopCatchUpBtn: document.getElementById("xStopCatchUpBtn"),
  xCatchUpProgress: document.getElementById("xCatchUpProgress"),
  xScheduleMeta: document.getElementById("xScheduleMeta"),
  xScheduleSelect: document.getElementById("xScheduleSelect"),
  xQueueCard: document.getElementById("xQueueCard"),
  xQueueLabel: document.getElementById("xQueueLabel"),
  xFlushQueueBtn: document.getElementById("xFlushQueueBtn"),
  xStatusToast: document.getElementById("xStatusToast"),

  // Site Plugins
  refreshRecipesBtn: document.getElementById("refreshRecipesBtn"),
  recipePluginsList: document.getElementById("recipePluginsList"),

  // Captures
  refreshCapturesBtn: document.getElementById("refreshCapturesBtn"),
  capturesList: document.getElementById("capturesList"),

  // Settings
  settingsTokenInput: document.getElementById("settingsTokenInput"),
  settingsSaveTokenBtn: document.getElementById("settingsSaveTokenBtn"),
  settingsConnMsg: document.getElementById("settingsConnMsg"),
  defaultScreenshotToggle: document.getElementById("defaultScreenshotToggle"),
  defaultCurateToggle: document.getElementById("defaultCurateToggle"),
  blacklistTextarea: document.getElementById("blacklistTextarea"),
  resetBlacklistBtn: document.getElementById("resetBlacklistBtn"),
  saveBlacklistBtn: document.getElementById("saveBlacklistBtn"),
  blacklistSavedMsg: document.getElementById("blacklistSavedMsg"),
};

// MARK: - Navigation

function switchTab(tab) {
  const valid = ["bookmarks", "xsync", "plugins", "captures", "settings"];
  activeTabName = valid.includes(tab) ? tab : "bookmarks";
  for (const btn of document.querySelectorAll(".nav-item")) {
    btn.classList.toggle("active", btn.dataset.tab === activeTabName);
  }
  for (const name of valid) {
    document.getElementById(`tab-${name}`).classList.toggle("hidden", name !== activeTabName);
  }
  if (location.hash !== `#${activeTabName}`) {
    history.replaceState(null, "", `#${activeTabName}`);
  }
  if (activeTabName === "captures") {
    loadRecentCaptures();
  } else if (activeTabName === "xsync") {
    refreshXSyncPanel();
  } else if (activeTabName === "plugins") {
    refreshSitePluginsPanel({ syncBridge: true });
  }
}

for (const btn of document.querySelectorAll(".nav-item")) {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}

// MARK: - Bridge Health (Focus + Visible Polling)

async function refreshExistingBookmarksOnly() {
  if (!bridgeConnected || !currentToken || allBookmarks.length === 0) return;
  const freshExisting = new Set();
  const allSids = allBookmarks.map((b) => b.sourceId);
  for (let i = 0; i < allSids.length; i += 150) {
    const chunk = allSids.slice(i, i + 150);
    try {
      const resp = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/items?source=bookmark&source_ids=${encodeURIComponent(chunk.join(","))}`,
        { headers: bridgeHeaders(currentToken) },
        5000
      );
      if (resp.ok) {
        const data = await resp.json();
        for (const sid of data.existingIds || []) {
          freshExisting.add(sid);
        }
      }
    } catch {
      return;
    }
  }
  existingBookmarkSourceIds = freshExisting;
  hasSyncedExistingBookmarks = true;
  if (el.skipExistingToggle.checked) {
    for (const bm of allBookmarks) {
      if (existingBookmarkSourceIds.has(bm.sourceId)) {
        selectedBookmarkIds.delete(bm.id);
      }
    }
  }
  renderBookmarkList();
}

async function refreshBridgeHealth({ force = false } = {}) {
  if (healthCheckInFlight) return bridgeConnected;
  const now = Date.now();
  if (!force && now - lastHealthCheckAt < 750) {
    return bridgeConnected;
  }
  healthCheckInFlight = true;
  lastHealthCheckAt = now;
  const wasConnected = bridgeConnected;

  try {
    if (!currentToken) {
      bridgeConnected = false;
      el.railBridgeDot.className = "dot warn";
      el.railBridgeText.textContent = "Token needed";
      el.railAgentDot.className = "dot";
      el.railAgentText.textContent = "Sottle offline";
      if (wasConnected) renderImportBar();
      return false;
    }

    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/health`,
      { headers: bridgeHeaders(currentToken) },
      3500
    );
    if (!resp.ok) {
      bridgeConnected = false;
      el.railBridgeDot.className = "dot err";
      el.railBridgeText.textContent = resp.status === 401 ? "Invalid token" : `HTTP ${resp.status}`;
      el.railAgentDot.className = "dot";
      el.railAgentText.textContent = resp.status === 401 ? "Token mismatch" : "Sottle offline";
      if (wasConnected) renderImportBar();
      return false;
    }

    const data = await resp.json();
    bridgeConnected = true;
    el.railBridgeDot.className = "dot ok";
    el.railBridgeText.textContent = "Connected · 127.0.0.1:43822";

    const caps = data.capabilities || {};
    if (caps.licenseActive === false) {
      el.railAgentDot.className = "dot warn";
      el.railAgentText.textContent = "Free Mode · Local Only";
    } else if (caps.agentCurationAvailable) {
      el.railAgentDot.className = "dot ok";
      el.railAgentText.textContent = `Local Agent: ${caps.activeAgentName || "Connected"}`;
    } else {
      el.railAgentDot.className = "dot";
      el.railAgentText.textContent = "Local-Only Mode";
    }

    const counts = data.counts || {};
    const bmCount = counts.bookmark || 0;
    const arxivCount = counts.arxiv || 0;
    const xCount = counts.x || 0;
    const rednoteCount = counts.rednote || 0;
    const totalCaptures = bmCount + arxivCount + rednoteCount;
    el.navCapturesBadge.textContent = String(totalCaptures);
    if (typeof caps.captureRecipesCount === "number") {
      el.navPluginsBadge.textContent = String(caps.captureRecipesCount);
    }

    const nextCountsKey = `${bmCount}:${arxivCount}:${xCount}:${rednoteCount}:${caps.captureRecipesCount ?? 0}`;
    const countsChanged = Boolean(lastHealthCountsKey) && lastHealthCountsKey !== nextCountsKey;
    lastHealthCountsKey = nextCountsKey;

    if (data.bundledExtensionVersion && compareSemver(EXT_VERSION, data.bundledExtensionVersion) < 0) {
      el.dashUpdateText.textContent = `Sottle Capture v${data.bundledExtensionVersion} is ready — reload in chrome://extensions`;
      el.dashUpdateBanner.classList.remove("hidden");
    } else {
      el.dashUpdateBanner.classList.add("hidden");
    }

    // Reconnected from offline -> flush queued clips, refresh buttons & existing markers
    if (!wasConnected) {
      renderImportBar();
      chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" }, () => {
        if (activeTabName === "xsync") refreshXSyncPanel();
      });
      if (allBookmarks.length > 0 && !hasSyncedExistingBookmarks) {
        refreshExistingBookmarksOnly();
      }
      if (activeTabName === "captures") {
        loadRecentCaptures({ silent: true });
      }
    } else if (countsChanged) {
      if (activeTabName === "captures") {
        loadRecentCaptures({ silent: true });
      } else if (activeTabName === "bookmarks" && allBookmarks.length > 0 && !importingBookmarks) {
        refreshExistingBookmarksOnly();
      }
    } else if (activeTabName === "captures" && capturesHasPending) {
      loadRecentCaptures({ silent: true });
    }

    return true;
  } catch {
    bridgeConnected = false;
    el.railBridgeDot.className = "dot err";
    el.railBridgeText.textContent = "Sottle offline";
    el.railAgentDot.className = "dot";
    el.railAgentText.textContent = "Sottle offline";
    if (wasConnected) renderImportBar();
    return false;
  } finally {
    healthCheckInFlight = false;
  }
}

function startHealthPolling() {
  if (healthPollTimer || document.visibilityState !== "visible") return;
  healthPollTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      refreshBridgeHealth();
    }
  }, HEALTH_POLL_INTERVAL_MS);
}

function stopHealthPolling() {
  if (!healthPollTimer) return;
  clearInterval(healthPollTimer);
  healthPollTimer = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    refreshBridgeHealth({ force: true });
    startHealthPolling();
  } else {
    stopHealthPolling();
  }
});

window.addEventListener("focus", () => {
  if (document.visibilityState === "visible") {
    refreshBridgeHealth();
    startHealthPolling();
  }
});

// MARK: - Tab 1: Browser Bookmarks Import

async function hasBookmarksPermission() {
  return new Promise((resolve) => {
    chrome.permissions.contains({ permissions: ["bookmarks"] }, (granted) => {
      resolve(Boolean(granted));
    });
  });
}

async function initBookmarksTab() {
  const granted = await hasBookmarksPermission();
  if (!granted) {
    el.bookmarksPermGate.classList.remove("hidden");
    el.bookmarksFolderCol.classList.add("hidden");
    el.bookmarksListCol.classList.add("hidden");
    el.navBookmarksBadge.textContent = "—";
    return;
  }
  el.bookmarksPermGate.classList.add("hidden");
  el.bookmarksFolderCol.classList.remove("hidden");
  el.bookmarksListCol.classList.remove("hidden");
  await scanBrowserBookmarks();
}

async function scanBrowserBookmarks() {
  el.rescanBookmarksBtn.disabled = true;
  el.rescanBookmarksBtn.textContent = "Scanning…";
  try {
    const tree = await chrome.bookmarks.getTree();
    const rawFolders = [];
    const flatRaw = [];

    function walk(node, parentFolderId, parentPath, depth) {
      if (!node) return;
      if (node.url) {
        if (!isClippableWebUrl(node.url)) return;
        flatRaw.push({
          id: node.id,
          title: (node.title || "").trim() || node.url,
          url: node.url,
          canonicalUrl: canonicalizeUrl(node.url),
          folderId: parentFolderId || node.parentId || "root",
          folderPath: parentPath || "Bookmarks",
          dateAdded: node.dateAdded || Date.now(),
        });
        return;
      }

      const isRoot = depth === 0 && !node.title;
      const folderName = (node.title || "").trim();
      const nextPath = isRoot
        ? ""
        : parentPath
          ? `${parentPath}/${folderName}`
          : folderName;

      let currentFolderId = parentFolderId;
      if (!isRoot && folderName) {
        currentFolderId = node.id;
        rawFolders.push({
          id: node.id,
          parentId: parentFolderId,
          name: folderName,
          path: nextPath,
          depth: Math.max(0, depth - 1),
          childFolderIds: [],
          directIds: [],
          allIds: [],
        });
      }

      for (const child of node.children || []) {
        walk(child, currentFolderId, nextPath, depth + 1);
      }
    }

    for (const root of tree) {
      walk(root, null, "", 0);
    }

    // Compute canonical SHA-256 sourceIds
    const computed = await Promise.all(
      flatRaw.map(async (b) => ({
        ...b,
        sourceId: await computeBookmarkSourceId(b.canonicalUrl),
      }))
    );

    // Deduplicate identical URLs within the browser tree (keep most recently added)
    const dedupMap = new Map();
    for (const b of computed) {
      const prev = dedupMap.get(b.sourceId);
      if (!prev || b.dateAdded > prev.dateAdded) {
        dedupMap.set(b.sourceId, b);
      }
    }
    allBookmarks = Array.from(dedupMap.values()).sort((a, b) => b.dateAdded - a.dateAdded);
    el.navBookmarksBadge.textContent = String(allBookmarks.length);

    // Build folder hierarchy & exact deduplicated bookmark counts (bottom-up)
    const rawById = new Map(rawFolders.map((f) => [f.id, f]));
    for (const f of rawFolders) {
      if (f.parentId && rawById.has(f.parentId)) {
        rawById.get(f.parentId).childFolderIds.push(f.id);
      }
    }
    for (const b of allBookmarks) {
      const folder = rawById.get(b.folderId);
      if (folder) {
        folder.directIds.push(b.id);
      }
    }
    function collectSubtreeBookmarkIds(folderId) {
      const folder = rawById.get(folderId);
      if (!folder) return [];
      const ids = [...folder.directIds];
      for (const childId of folder.childFolderIds) {
        ids.push(...collectSubtreeBookmarkIds(childId));
      }
      folder.allIds = ids;
      return ids;
    }
    for (const f of rawFolders) {
      if (!f.parentId || !rawById.has(f.parentId)) {
        collectSubtreeBookmarkIds(f.id);
      }
    }

    // Keep only non-empty folders and prune empty child references
    folderNodes = rawFolders.filter((f) => f.allIds.length > 0);
    folderById = new Map(folderNodes.map((f) => [f.id, f]));
    for (const f of folderNodes) {
      f.childFolderIds = f.childFolderIds.filter((cid) => folderById.has(cid));
      if (f.parentId && !folderById.has(f.parentId)) {
        f.parentId = null;
      }
    }

    // Default-select all non-empty direct-bookmark buckets on first scan; preserve choices on re-scan
    if (!hasInitializedFolderSelection) {
      selectedFolderIds.clear();
      for (const f of folderNodes) {
        if (f.directIds.length > 0) {
          selectedFolderIds.add(f.id);
        }
      }
      hasInitializedFolderSelection = true;
    } else {
      for (const id of Array.from(selectedFolderIds)) {
        const f = folderById.get(id);
        if (!f || f.directIds.length === 0) {
          selectedFolderIds.delete(id);
        }
      }
    }

    // Check which bookmarks are already in Sottle (batched 150 IDs per request)
    existingBookmarkSourceIds = new Set();
    hasSyncedExistingBookmarks = false;
    if (bridgeConnected && currentToken && allBookmarks.length > 0) {
      let allChunksOk = true;
      const allSids = allBookmarks.map((b) => b.sourceId);
      for (let i = 0; i < allSids.length; i += 150) {
        const chunk = allSids.slice(i, i + 150);
        try {
          const resp = await fetchWithTimeout(
            `${BRIDGE_BASE}/v1/items?source=bookmark&source_ids=${encodeURIComponent(chunk.join(","))}`,
            { headers: bridgeHeaders(currentToken) },
            5000
          );
          if (resp.ok) {
            const data = await resp.json();
            for (const sid of data.existingIds || []) {
              existingBookmarkSourceIds.add(sid);
            }
          } else {
            allChunksOk = false;
          }
        } catch {
          allChunksOk = false;
        }
      }
      hasSyncedExistingBookmarks = allChunksOk;
    }

    // Pre-select all new bookmarks in selected folders
    syncBookmarkSelectionsFromFolders();
    renderFolderTree();
    renderBookmarkList();
  } finally {
    el.rescanBookmarksBtn.disabled = false;
    el.rescanBookmarksBtn.textContent = "Re-scan";
  }
}

function getSubtreeBucketFolderIds(folderId) {
  const result = [];
  const stack = [folderId];
  while (stack.length > 0) {
    const id = stack.pop();
    const node = folderById.get(id);
    if (!node) continue;
    if (node.directIds.length > 0) {
      result.push(node.id);
    }
    for (const childId of node.childFolderIds) {
      stack.push(childId);
    }
  }
  return result;
}

function getFolderCheckState(folderId) {
  const buckets = getSubtreeBucketFolderIds(folderId);
  if (buckets.length === 0) return "unchecked";
  let selectedCount = 0;
  for (const id of buckets) {
    if (selectedFolderIds.has(id)) selectedCount++;
  }
  if (selectedCount === 0) return "unchecked";
  if (selectedCount === buckets.length) return "checked";
  return "indeterminate";
}

function isFolderHiddenByCollapsedAncestor(folder) {
  let pid = folder.parentId;
  while (pid) {
    if (collapsedFolderIds.has(pid)) return true;
    pid = folderById.get(pid)?.parentId || null;
  }
  return false;
}

function toggleFolderSubtree(folderId) {
  const currentState = getFolderCheckState(folderId);
  // Standard tri-state tree behavior: checked -> uncheck subtree; unchecked/indeterminate -> check entire subtree
  const shouldSelect = currentState !== "checked";
  const buckets = getSubtreeBucketFolderIds(folderId);
  const affectedBookmarkIds = new Set();

  for (const bid of buckets) {
    const node = folderById.get(bid);
    if (!node) continue;
    if (shouldSelect) {
      selectedFolderIds.add(bid);
    } else {
      selectedFolderIds.delete(bid);
    }
    for (const bmId of node.directIds) {
      affectedBookmarkIds.add(bmId);
    }
  }

  // Update only bookmarks inside this subtree so manual picks in unrelated folders stay intact
  const skipExisting = el.skipExistingToggle.checked;
  for (const bm of allBookmarks) {
    if (!affectedBookmarkIds.has(bm.id)) continue;
    if (shouldSelect) {
      if (!skipExisting || !existingBookmarkSourceIds.has(bm.sourceId)) {
        selectedBookmarkIds.add(bm.id);
      }
    } else {
      selectedBookmarkIds.delete(bm.id);
    }
  }

  renderFolderTree();
  renderBookmarkList();
}

function getBookmarksInSelectedFolders() {
  if (selectedFolderIds.size === 0) return [];
  const allowedIds = new Set();
  for (const f of folderNodes) {
    if (selectedFolderIds.has(f.id)) {
      for (const id of f.directIds) allowedIds.add(id);
    }
  }
  return allBookmarks.filter((b) => allowedIds.has(b.id));
}

function syncBookmarkSelectionsFromFolders() {
  selectedBookmarkIds.clear();
  const skipExisting = el.skipExistingToggle.checked;
  for (const b of getBookmarksInSelectedFolders()) {
    if (skipExisting && existingBookmarkSourceIds.has(b.sourceId)) continue;
    selectedBookmarkIds.add(b.id);
  }
}

function renderFolderTree() {
  el.folderTree.innerHTML = "";
  const fragment = document.createDocumentFragment();

  for (const folder of folderNodes) {
    if (isFolderHiddenByCollapsedAncestor(folder)) continue;

    const hasChildren = folder.childFolderIds.length > 0;
    const isCollapsed = collapsedFolderIds.has(folder.id);
    const state = getFolderCheckState(folder.id);

    const row = document.createElement("div");
    row.className = `folder-row${state === "checked" ? " is-checked" : state === "indeterminate" ? " is-partial" : ""}`;
    row.style.paddingLeft = `${6 + Math.min(folder.depth, 5) * 14}px`;

    if (hasChildren) {
      const caret = document.createElement("button");
      caret.type = "button";
      caret.className = `folder-caret${isCollapsed ? " collapsed" : ""}`;
      caret.setAttribute("aria-label", isCollapsed ? "Expand folder" : "Collapse folder");
      caret.textContent = "▾";
      caret.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (collapsedFolderIds.has(folder.id)) {
          collapsedFolderIds.delete(folder.id);
        } else {
          collapsedFolderIds.add(folder.id);
        }
        renderFolderTree();
      });
      row.appendChild(caret);
    } else {
      const spacer = document.createElement("span");
      spacer.className = "folder-caret-spacer";
      row.appendChild(spacer);
    }

    const label = document.createElement("label");
    label.className = "folder-row-left";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = state === "checked";
    cb.indeterminate = state === "indeterminate";
    cb.addEventListener("change", () => {
      toggleFolderSubtree(folder.id);
    });

    const name = document.createElement("span");
    name.className = "folder-name";
    name.textContent = folder.name;
    name.title = folder.path;

    label.append(cb, name);

    const count = document.createElement("span");
    count.className = "folder-count mono";
    count.textContent = String(folder.allIds.length);

    row.append(label, count);
    fragment.appendChild(row);
  }

  el.folderTree.appendChild(fragment);
}

function getFilteredBookmarks() {
  const inFolders = getBookmarksInSelectedFolders();
  const q = bookmarkSearchQuery.trim().toLowerCase();
  const matchedQuery = q
    ? inFolders.filter(
        (b) =>
          b.title.toLowerCase().includes(q) ||
          b.canonicalUrl.toLowerCase().includes(q) ||
          b.folderPath.toLowerCase().includes(q)
      )
    : inFolders;

  const newList = matchedQuery.filter((b) => !existingBookmarkSourceIds.has(b.sourceId));
  const existingList = matchedQuery.filter((b) => existingBookmarkSourceIds.has(b.sourceId));

  el.bmCountAll.textContent = String(matchedQuery.length);
  el.bmCountNew.textContent = String(newList.length);
  el.bmCountExisting.textContent = String(existingList.length);

  if (bookmarkFilterMode === "new") return newList;
  if (bookmarkFilterMode === "existing") return existingList;
  return matchedQuery;
}

function renderImportBar() {
  const skipExisting = el.skipExistingToggle.checked;
  const chosen = allBookmarks.filter(
    (b) =>
      selectedBookmarkIds.has(b.id) &&
      (!skipExisting || !existingBookmarkSourceIds.has(b.sourceId))
  );
  const n = chosen.length;
  el.importSummaryText.textContent = `${n} bookmark${n === 1 ? "" : "s"} selected · Metadata & folder tags only (fast local import, no Agent storm)`;
  el.importBookmarksBtn.disabled = importingBookmarks || !bridgeConnected || n === 0;
  el.importBookmarksBtn.textContent = importingBookmarks
    ? "Importing…"
    : bridgeConnected
      ? `Import ${n} Bookmark${n === 1 ? "" : "s"}`
      : "Sottle Offline";
}

function renderBookmarkList() {
  const visible = getFilteredBookmarks();
  el.bookmarkList.innerHTML = "";

  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent =
      selectedFolderIds.size === 0
        ? "Select one or more folders on the left to inspect bookmarks."
        : "No bookmarks match the current filter.";
    el.bookmarkList.appendChild(empty);
    renderImportBar();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const bm of visible.slice(0, 500)) {
    const isExisting = existingBookmarkSourceIds.has(bm.sourceId);
    const row = document.createElement("div");
    row.className = `bm-row${isExisting ? " existing" : ""}`;

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selectedBookmarkIds.has(bm.id);
    cb.addEventListener("change", () => {
      if (cb.checked) selectedBookmarkIds.add(bm.id);
      else selectedBookmarkIds.delete(bm.id);
      renderImportBar();
    });

    const domain = displayDomain(bm.canonicalUrl);
    const mono = document.createElement("div");
    mono.className = "bm-monogram";
    mono.textContent = (domain[0] || bm.title[0] || "B").toUpperCase();

    const body = document.createElement("div");
    body.className = "bm-body";
    const titleEl = document.createElement("div");
    titleEl.className = "bm-title";
    titleEl.textContent = bm.title;
    const urlEl = document.createElement("div");
    urlEl.className = "bm-url mono";
    urlEl.textContent = bm.canonicalUrl.replace(/^https?:\/\//i, "");
    body.append(titleEl, urlEl);

    const meta = document.createElement("div");
    meta.className = "bm-meta";

    const folderChip = document.createElement("span");
    folderChip.className = "folder-chip";
    folderChip.textContent = `#${bm.folderPath}`;
    folderChip.title = bm.folderPath;

    const statusBadge = document.createElement("span");
    statusBadge.className = isExisting ? "badge ok" : "badge";
    statusBadge.textContent = isExisting ? "In Sottle ✓" : "New";

    meta.append(folderChip, statusBadge);
    row.append(cb, mono, body, meta);
    fragment.appendChild(row);
  }
  el.bookmarkList.appendChild(fragment);
  renderImportBar();
}

async function runBatchBookmarkImport() {
  if (importingBookmarks || !bridgeConnected) return;
  const skipExisting = el.skipExistingToggle.checked;
  const targets = allBookmarks.filter(
    (b) =>
      selectedBookmarkIds.has(b.id) &&
      (!skipExisting || !existingBookmarkSourceIds.has(b.sourceId))
  );
  if (targets.length === 0) return;

  importingBookmarks = true;
  el.importProgressWrap.classList.remove("hidden");
  renderImportBar();

  let done = 0;
  let totalAdded = 0;
  let totalUpdated = 0;
  const BATCH_SIZE = 50;

  try {
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const slice = targets.slice(i, i + BATCH_SIZE);
      const items = slice.map((bm) => {
        const domain = displayDomain(bm.canonicalUrl);
        const folderTag = bm.folderPath
          .split("/")
          .map((s) => s.trim())
          .filter(Boolean)
          .join("/");
        const fields = [{ label: "Captured via", value: "Browser Bookmarks" }];
        if (folderTag) fields.push({ label: "Folder", value: folderTag });
        if (domain) fields.push({ label: "Domain", value: domain });

        return {
          sourceId: bm.sourceId,
          identifier: buildIdentifier(bm.canonicalUrl),
          url: bm.canonicalUrl,
          title: bm.title,
          savedAt: new Date(bm.dateAdded || Date.now()).toISOString(),
          tags: folderTag ? [folderTag] : [],
          fields,
        };
      });

      const resp = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/items`,
        {
          method: "POST",
          headers: bridgeHeaders(currentToken, true),
          body: JSON.stringify({
            sourceType: "bookmark",
            pluginId: "capture.bookmarks",
            curate: false,
            items,
          }),
        },
        30000
      );
      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        throw new Error(errBody?.error?.message || `HTTP ${resp.status}`);
      }
      const data = await resp.json();
      totalAdded += data.added || 0;
      totalUpdated += data.updated || 0;
      for (const bm of slice) {
        existingBookmarkSourceIds.add(bm.sourceId);
        selectedBookmarkIds.delete(bm.id);
      }
      done += slice.length;
      const pct = Math.round((done / targets.length) * 100);
      el.importProgressFill.style.width = `${pct}%`;
      el.importProgressLabel.textContent = `${done} / ${targets.length}`;
    }

    el.importSummaryText.textContent = `Imported +${totalAdded} new${totalUpdated > 0 ? ` · ${totalUpdated} updated` : ""} into Sottle Bookmarks.`;
    await refreshBridgeHealth({ force: true });
  } catch (err) {
    el.importSummaryText.textContent = `Import interrupted: ${err.message}`;
  } finally {
    importingBookmarks = false;
    setTimeout(() => {
      el.importProgressWrap.classList.add("hidden");
      el.importProgressFill.style.width = "0%";
      renderBookmarkList();
    }, 1000);
  }
}

// MARK: - Tab 2: X Sync

let lastKnownXSyncState = null;

function formatRemainingDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins >= 60) {
    const hrs = mins / 60;
    return `${hrs % 1 === 0 ? hrs.toFixed(0) : hrs.toFixed(1)}h`;
  }
  return `${mins}m`;
}

function renderXSyncState(state, schedule) {
  if (state) lastKnownXSyncState = state;
  const effectiveState = state ?? lastKnownXSyncState;
  const running = Boolean(effectiveState?.running);
  el.xCatchUpBtn.disabled = running || !bridgeConnected;
  el.xCatchUpBtn.textContent = running ? "Syncing in background…" : "Sync Bookmarks & Likes";
  el.xStopCatchUpBtn.classList.toggle("hidden", !running);

  if (running) {
    el.xCatchUpProgress.textContent = effectiveState.message || "Syncing…";
    el.xCatchUpProgress.classList.remove("hidden");
    el.xLastSyncBadge.textContent = "Syncing";
    el.xLastSyncBadge.className = "badge warn";
    el.navXBadge.textContent = "Syncing";
  } else {
    el.xCatchUpProgress.classList.add("hidden");
    const lastRun = schedule?.lastRunAt || schedule?.lastCatchUpAt || effectiveState?.finishedAt || null;
    const rel = lastRun ? relativeTimeShort(lastRun) : "";
    if (rel) {
      el.xLastSyncBadge.textContent = `Synced ${rel}`;
      el.xLastSyncBadge.className = "badge ok";
      el.navXBadge.textContent = rel;
    } else {
      el.xLastSyncBadge.textContent = "Ready";
      el.xLastSyncBadge.className = "badge";
      el.navXBadge.textContent = "Ready";
    }
  }

  if (schedule) {
    const cooldownMs = Number.isFinite(schedule.cooldownRemainingMs)
      ? schedule.cooldownRemainingMs
      : Number.isFinite(schedule.cooldownUntil)
        ? Math.max(0, schedule.cooldownUntil - Date.now())
        : 0;

    if (cooldownMs > 0) {
      const mins = Math.max(1, Math.ceil(cooldownMs / 60000));
      el.xScheduleMeta.textContent = `Rate-limit cooldown: ~${mins}m remaining`;
    } else if (!schedule.enabled || schedule.intervalMinutes === 0) {
      el.xScheduleMeta.textContent = "Automatic background sync is off";
    } else {
      let remainingMs = Number.isFinite(schedule.remainingMs) ? schedule.remainingMs : null;
      if (remainingMs === null && schedule.nextRunAt) {
        const nextMs = typeof schedule.nextRunAt === "number" ? schedule.nextRunAt : Date.parse(schedule.nextRunAt);
        if (Number.isFinite(nextMs)) {
          remainingMs = Math.max(0, nextMs - Date.now());
        }
      }

      if (schedule.due || (remainingMs !== null && remainingMs < 60_000)) {
        el.xScheduleMeta.textContent = schedule.skipReason
          ? `Next auto-sync pending (${schedule.skipReason})`
          : "Next auto-sync due soon";
      } else if (remainingMs !== null) {
        const formatted = formatRemainingDuration(remainingMs);
        el.xScheduleMeta.textContent = formatted
          ? `Next auto-sync in ~${formatted}`
          : `Every ${schedule.intervalMinutes >= 1440 ? "24h" : `${schedule.intervalMinutes / 60}h`}`;
      } else {
        el.xScheduleMeta.textContent = `Every ${schedule.intervalMinutes >= 1440 ? "24h" : `${schedule.intervalMinutes / 60}h`}`;
      }
    }
  }
}

async function refreshXSyncPanel() {
  const stored = await chrome.storage.local.get({
    autoCatchUpIntervalMinutes: 360,
    pendingQueue: [],
    pendingWebClips: [],
  });
  el.xScheduleSelect.value = String(stored.autoCatchUpIntervalMinutes ?? 360);

  const qCount = (stored.pendingQueue || []).length + (stored.pendingWebClips || []).length;
  el.xQueueCard.classList.toggle("hidden", qCount === 0);
  el.xQueueLabel.textContent = `${qCount} item${qCount === 1 ? "" : "s"} waiting for Sottle`;

  chrome.runtime.sendMessage({ type: "SOTTLE_GET_CATCHUP_STATE" }, (res) => {
    if (res) renderXSyncState(res.state, res.schedule);
  });
}

// MARK: - Tab 3: Recent Captures

async function loadRecentCaptures({ silent = false } = {}) {
  if (!silent) {
    el.capturesList.innerHTML = `<div class="empty-state mono">Loading from Sottle…</div>`;
  }
  if (!bridgeConnected || !currentToken) {
    capturesHasPending = false;
    el.capturesList.innerHTML = `<div class="empty-state">Connect Sottle in Settings to view recent captures.</div>`;
    return;
  }
  try {
    const resp = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/items?source=${encodeURIComponent(activeCapturesSource)}&limit=50`,
      { headers: bridgeHeaders(currentToken) },
      5000
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const items = Array.isArray(data.items) ? data.items : [];
    const nowMs = Date.now();
    capturesHasPending =
      activeCapturesSource === "bookmark" &&
      items.some((item) => {
        if (item.isCurated) return false;
        const savedMs = Date.parse(item.savedAt || "");
        return Number.isFinite(savedMs) && nowMs - savedMs < 120_000;
      });

    if (items.length === 0) {
      const label =
        activeCapturesSource === "bookmark"
          ? "bookmarks"
          : activeCapturesSource === "arxiv"
            ? "papers"
            : "RedNote notes";
      el.capturesList.innerHTML = `<div class="empty-state">No ${label} saved yet.</div>`;
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "capture-row";

      const info = document.createElement("div");
      info.className = "capture-info";

      const title = document.createElement("div");
      title.className = "capture-title";
      title.textContent = item.title || item.identifier;
      info.appendChild(title);

      if (item.aiSummary || item.description) {
        const sum = document.createElement("div");
        sum.className = "capture-summary";
        sum.textContent = item.aiSummary || item.description;
        info.appendChild(sum);
      }

      const meta = document.createElement("div");
      meta.className = "capture-meta mono";
      const domain = displayDomain(item.url);
      const rel = relativeTimeShort(item.savedAt);
      meta.textContent = `${domain || item.identifier} · ${rel}${item.isCurated ? " · Curated ✓" : ""}`;
      info.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "btn-group";

      const openSottle = document.createElement("button");
      openSottle.className = "btn compact";
      openSottle.textContent = "Sottle ↗";
      openSottle.addEventListener("click", () => {
        chrome.tabs.create({ url: `sottle://item?id=${encodeURIComponent(item.id)}` });
      });

      const openUrl = document.createElement("button");
      openUrl.className = "btn ghost compact";
      openUrl.textContent = "URL ↗";
      openUrl.addEventListener("click", () => {
        if (item.url) chrome.tabs.create({ url: item.url });
      });

      const delBtn = document.createElement("button");
      delBtn.className = "btn danger compact";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        delBtn.disabled = true;
        try {
          const dResp = await fetchWithTimeout(
            `${BRIDGE_BASE}/v1/items/${encodeURIComponent(item.id)}`,
            { method: "DELETE", headers: bridgeHeaders(currentToken) },
            5000
          );
          if (dResp.ok || dResp.status === 204) {
            row.remove();
            existingBookmarkSourceIds.delete(item.sourceId);
            await refreshBridgeHealth({ force: true });
          } else {
            delBtn.disabled = false;
          }
        } catch {
          delBtn.disabled = false;
        }
      });

      actions.append(openSottle, openUrl, delBtn);
      row.append(info, actions);
      fragment.appendChild(row);
    }
    el.capturesList.innerHTML = "";
    el.capturesList.appendChild(fragment);
  } catch (err) {
    if (!silent) {
      el.capturesList.innerHTML = `<div class="empty-state">Failed to load captures: ${err.message}</div>`;
    }
  }
}

// MARK: - Tab 4: Settings

function renderThemeButtons(mode) {
  for (const btn of document.querySelectorAll("#themeSegmented .seg-btn")) {
    btn.classList.toggle("active", btn.dataset.themeOpt === mode);
  }
}

// Event Wiring
el.dashReloadExtBtn?.addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions" }));

el.grantBookmarksPermBtn.addEventListener("click", () => {
  chrome.permissions.request({ permissions: ["bookmarks"] }, (granted) => {
    if (granted) initBookmarksTab();
  });
});

el.rescanBookmarksBtn.addEventListener("click", scanBrowserBookmarks);
el.bookmarkSearchInput.addEventListener("input", () => {
  bookmarkSearchQuery = el.bookmarkSearchInput.value;
  renderBookmarkList();
});

for (const pill of document.querySelectorAll("[data-bm-filter]")) {
  pill.addEventListener("click", () => {
    bookmarkFilterMode = pill.dataset.bmFilter;
    for (const p of document.querySelectorAll("[data-bm-filter]")) {
      p.classList.toggle("active", p === pill);
    }
    renderBookmarkList();
  });
}

el.selectVisibleBtn.addEventListener("click", () => {
  for (const bm of getFilteredBookmarks()) {
    selectedBookmarkIds.add(bm.id);
  }
  renderBookmarkList();
});

el.deselectAllBtn.addEventListener("click", () => {
  selectedBookmarkIds.clear();
  renderBookmarkList();
});

el.skipExistingToggle.addEventListener("change", () => {
  renderImportBar();
});

el.importBookmarksBtn.addEventListener("click", runBatchBookmarkImport);

// X Sync controls
el.xCatchUpBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "SOTTLE_START_CATCHUP" });
  renderXSyncState({ running: true, message: "Opening X History in background…" }, null);
});

el.xStopCatchUpBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "SOTTLE_STOP_CATCHUP" });
});

el.xScheduleSelect.addEventListener("change", () => {
  const minutes = parseInt(el.xScheduleSelect.value, 10) || 0;
  chrome.runtime.sendMessage({ type: "SOTTLE_UPDATE_CATCHUP_SCHEDULE", minutes }, (res) => {
    if (res?.schedule) renderXSyncState(null, res.schedule);
  });
});

el.xFlushQueueBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" }, () => {
    refreshXSyncPanel();
    refreshBridgeHealth({ force: true });
  });
});

// MARK: - Tab 2B: Site Capture Plugins (Declarative Recipes)

function renderRecipePlugins(recipes) {
  el.navPluginsBadge.textContent = String((recipes || []).length);
  el.recipePluginsList.innerHTML = "";

  if (!recipes || recipes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = bridgeConnected
      ? "No Capture Plugins enabled yet. Install one (e.g. RedNote) in Sottle → Settings → Plugins → Marketplace, then click Refresh."
      : "Connect Sottle in Settings to load installed Site Capture Plugins.";
    el.recipePluginsList.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const env of recipes) {
    const st = env.syncState || {};
    const running = Boolean(st.running);
    const hasPerm = Boolean(env.hasPermission);
    const origins =
      Array.isArray(env.matchPatterns) && env.matchPatterns.length > 0
        ? env.matchPatterns
        : (env.domains || []).map((d) => `https://${d}/*`);
    const cooldownMs = st.cooldownUntil ? Math.max(0, Date.parse(st.cooldownUntil) - Date.now()) : 0;

    const card = document.createElement("div");
    card.className = "card";

    // Header Row
    const headRow = document.createElement("div");
    headRow.className = "card-row between";

    const titleWrap = document.createElement("div");
    const titleLine = document.createElement("div");
    titleLine.className = "recipe-title-row";
    const nameEl = document.createElement("span");
    nameEl.className = "card-title";
    nameEl.style.marginBottom = "0";
    nameEl.textContent = env.name || env.pluginId;
    const verBadge = document.createElement("span");
    verBadge.className = "badge mono";
    verBadge.textContent = `v${env.version || "1.0.0"}`;
    const srcBadge = document.createElement("span");
    srcBadge.className = "badge mono";
    srcBadge.textContent = env.shortBadge || (env.sourceType || "").toUpperCase();
    titleLine.append(nameEl, verBadge, srcBadge);

    const subEl = document.createElement("div");
    subEl.className = "muted mono";
    subEl.style.fontSize = "11px";
    subEl.style.marginTop = "3px";
    const domainStr = (env.domains || []).join(", ");
    subEl.textContent = `${domainStr}${env.author ? ` · by ${env.author}` : ""}`;
    titleWrap.append(titleLine, subEl);

    const statusBadge = document.createElement("span");
    if (running) {
      statusBadge.className = "badge warn";
      statusBadge.textContent = "Syncing";
    } else if (!hasPerm) {
      statusBadge.className = "badge warn";
      statusBadge.textContent = "Permission Needed";
    } else if (cooldownMs > 0) {
      statusBadge.className = "badge warn";
      statusBadge.textContent = `Cooldown ~${Math.max(1, Math.ceil(cooldownMs / 60000))}m`;
    } else if (st.lastSyncAt) {
      statusBadge.className = "badge ok";
      statusBadge.textContent = `Synced ${relativeTimeShort(st.lastSyncAt)}`;
    } else {
      statusBadge.className = "badge ok";
      statusBadge.textContent = "Ready";
    }

    headRow.append(titleWrap, statusBadge);
    card.appendChild(headRow);

    if (env.description) {
      const descEl = document.createElement("div");
      descEl.className = "muted";
      descEl.style.fontSize = "12px";
      descEl.textContent = env.description;
      card.appendChild(descEl);
    }

    // Actions Row
    const actionsRow = document.createElement("div");
    actionsRow.className = "card-row between";

    const btnGroup = document.createElement("div");
    btnGroup.className = "btn-group";

    if (!hasPerm) {
      const grantBtn = document.createElement("button");
      grantBtn.className = "btn primary compact";
      grantBtn.textContent = `Grant Access (${(env.domains || [])[0] || "Site"})`;
      grantBtn.addEventListener("click", () => {
        chrome.permissions.request({ origins }, (granted) => {
          if (granted) {
            chrome.runtime.sendMessage({ type: "SOTTLE_SYNC_RECIPES" }, () => {
              refreshSitePluginsPanel({ syncBridge: false });
            });
          }
        });
      });
      btnGroup.appendChild(grantBtn);
    } else {
      const syncBtn = document.createElement("button");
      syncBtn.className = "btn primary compact";
      syncBtn.disabled = running || !bridgeConnected || cooldownMs > 0;
      syncBtn.textContent = running ? "Syncing…" : "Sync Now";
      syncBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "SOTTLE_START_RECIPE_SYNC", pluginId: env.pluginId }, () => {
          refreshSitePluginsPanel({ syncBridge: false });
        });
      });
      btnGroup.appendChild(syncBtn);

      if (running) {
        const stopBtn = document.createElement("button");
        stopBtn.className = "btn compact";
        stopBtn.textContent = "Stop";
        stopBtn.addEventListener("click", () => {
          chrome.runtime.sendMessage({ type: "SOTTLE_STOP_RECIPE_SYNC", pluginId: env.pluginId });
        });
        btnGroup.appendChild(stopBtn);
      }
    }

    // Conservative Auto-Sync Schedule Selector
    const schedWrap = document.createElement("div");
    schedWrap.className = "btn-group";
    const schedLabel = document.createElement("span");
    schedLabel.className = "muted";
    schedLabel.style.fontSize = "11.5px";
    schedLabel.textContent = "Auto:";
    const schedSelect = document.createElement("select");
    schedSelect.disabled = !hasPerm;
    for (const [val, text] of [
      ["0", "Off (Manual / Live)"],
      ["360", "Every 6 hours"],
      ["720", "Every 12 hours"],
      ["1440", "Daily"],
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      schedSelect.appendChild(opt);
    }
    schedSelect.value = String(st.autoIntervalMinutes || 0);
    schedSelect.addEventListener("change", () => {
      const mins = parseInt(schedSelect.value, 10) || 0;
      chrome.runtime.sendMessage(
        { type: "SOTTLE_UPDATE_RECIPE_SCHEDULE", pluginId: env.pluginId, minutes: mins },
        () => refreshSitePluginsPanel({ syncBridge: false })
      );
    });
    schedWrap.append(schedLabel, schedSelect);

    actionsRow.append(btnGroup, schedWrap);
    card.appendChild(actionsRow);

    // Live Progress / Error Strip
    if (running || st.error || st.message) {
      const strip = document.createElement("div");
      strip.className = "info-strip mono";
      if (st.error) {
        strip.style.borderColor = "var(--amber-border)";
        strip.style.color = "var(--amber)";
        strip.textContent = st.error;
      } else {
        strip.textContent = st.message;
      }
      card.appendChild(strip);
    }

    fragment.appendChild(card);
  }
  el.recipePluginsList.appendChild(fragment);
}

async function refreshSitePluginsPanel({ syncBridge = false } = {}) {
  if (syncBridge && bridgeConnected) {
    await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "SOTTLE_SYNC_RECIPES" }, () => resolve());
    });
  }
  chrome.runtime.sendMessage({ type: "SOTTLE_GET_RECIPE_STATES" }, (res) => {
    if (res?.ok) {
      renderRecipePlugins(res.recipes || []);
    }
  });
}

el.refreshRecipesBtn?.addEventListener("click", () => {
  refreshSitePluginsPanel({ syncBridge: true });
});

// Captures controls
for (const btn of document.querySelectorAll("#capturesSourceSwitch .seg-btn")) {
  btn.addEventListener("click", () => {
    activeCapturesSource = btn.dataset.capSource;
    for (const b of document.querySelectorAll("#capturesSourceSwitch .seg-btn")) {
      b.classList.toggle("active", b === btn);
    }
    loadRecentCaptures();
  });
}
el.refreshCapturesBtn.addEventListener("click", loadRecentCaptures);

// Settings controls
el.settingsSaveTokenBtn.addEventListener("click", async () => {
  currentToken = el.settingsTokenInput.value.trim();
  await chrome.storage.local.set({ sottleToken: currentToken });
  const ok = await refreshBridgeHealth({ force: true });
  el.settingsConnMsg.textContent = ok
    ? "Connected to Sottle on 127.0.0.1:43822 ✓"
    : "Unable to reach Sottle. Make sure Sottle.app is open and the token matches.";
  if (ok) {
    chrome.runtime.sendMessage({ type: "SOTTLE_FLUSH_QUEUE" });
    if (await hasBookmarksPermission()) {
      scanBrowserBookmarks();
    }
  }
});

for (const btn of document.querySelectorAll("#themeSegmented .seg-btn")) {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.themeOpt || "system";
    applyTheme(mode);
    renderThemeButtons(mode);
    await chrome.storage.local.set({ themeMode: mode });
  });
}

el.defaultScreenshotToggle.addEventListener("change", () => {
  chrome.storage.local.set({ defaultCaptureScreenshot: el.defaultScreenshotToggle.checked });
});

el.defaultCurateToggle.addEventListener("change", () => {
  chrome.storage.local.set({ defaultAgentCurate: el.defaultCurateToggle.checked });
});

el.resetBlacklistBtn.addEventListener("click", async () => {
  el.blacklistTextarea.value = DEFAULT_SCREENSHOT_BLACKLIST.join("\n");
  await chrome.storage.local.set({ screenshotBlacklist: DEFAULT_SCREENSHOT_BLACKLIST });
  el.blacklistSavedMsg.textContent = "Restored default privacy blocklist.";
});

el.saveBlacklistBtn.addEventListener("click", async () => {
  const lines = el.blacklistTextarea.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  await chrome.storage.local.set({ screenshotBlacklist: lines });
  el.blacklistSavedMsg.textContent = `Saved ${lines.length} rule${lines.length === 1 ? "" : "s"}.`;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.catchUpState || changes.pendingQueue || changes.pendingWebClips || changes.lastCatchUpAt) {
    refreshXSyncPanel();
  }
  if (changes.recipeSyncStates || changes.installedCaptureRecipes) {
    refreshSitePluginsPanel({ syncBridge: false });
  }
});

// Bootstrap
(async () => {
  await initTheme();
  el.railVersion.textContent = `v${EXT_VERSION}`;

  const stored = await chrome.storage.local.get({
    sottleToken: "",
    themeMode: "system",
    defaultCaptureScreenshot: true,
    defaultAgentCurate: true,
    screenshotBlacklist: DEFAULT_SCREENSHOT_BLACKLIST,
  });

  currentToken = stored.sottleToken || "";
  el.settingsTokenInput.value = currentToken;
  renderThemeButtons(stored.themeMode || "system");
  el.defaultScreenshotToggle.checked = Boolean(stored.defaultCaptureScreenshot);
  el.defaultCurateToggle.checked = Boolean(stored.defaultAgentCurate);
  el.blacklistTextarea.value = (
    Array.isArray(stored.screenshotBlacklist) && stored.screenshotBlacklist.length > 0
      ? stored.screenshotBlacklist
      : DEFAULT_SCREENSHOT_BLACKLIST
  ).join("\n");

  const hashTab = location.hash.replace(/^#/, "");
  switchTab(hashTab || "bookmarks");

  await refreshBridgeHealth({ force: true });
  await Promise.all([
    initBookmarksTab(),
    refreshXSyncPanel(),
    refreshSitePluginsPanel({ syncBridge: bridgeConnected }),
  ]);
  startHealthPolling();
})();
