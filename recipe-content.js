/* Sottle Capture v1.1 — Declarative Capture Engine (MV3 Isolated World, 0 eval, 0 window hooks)
 *
 * Reads pure JSON recipes from chrome.storage.local (`installedCaptureRecipes`) synced from
 * Sottle's local bridge (`GET /v1/capture/recipes`).
 *
 * Security & Anti-Risk guarantees:
 * - Runs strictly in Chrome's default ISOLATED world; NEVER touches `window.fetch`, `XMLHttpRequest`,
 *   or any property on the page's MAIN world `window` object.
 * - Executes ZERO remote JS (pure declarative CSS selectors, regexes, and pacing parameters).
 * - Immediately trips a hard circuit breaker on any captcha, login redirect, or rate-limit banner.
 * - Captures already-loaded cover/gallery `<img>` pixels via offscreen canvas so expiring CDN URLs
 *   are persisted offline in Sottle (`sottle-capture://`) with zero extra HTTP requests.
 */

(() => {
  if (window.__SOTTLE_RECIPE_ENGINE_INSTALLED__) return;
  window.__SOTTLE_RECIPE_ENGINE_INSTALLED__ = true;

  const HOSTNAME = (location.hostname || "").toLowerCase();
  let activeEnvelope = null; // { pluginId, name, sourceType, domains, matchPatterns, recipe }
  let isManagedBackgroundTab = false;
  let passiveScrollTimer = null;
  let lastHydratedDetailId = "";
  let modalObserver = null;
  let modalSettleTimer = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomInt(min, max) {
    return min + Math.floor(Math.random() * (Math.max(min, max) - min + 1));
  }

  function safeRegex(pattern, flags = "") {
    if (!pattern || typeof pattern !== "string") return null;
    try {
      return new RegExp(pattern, flags);
    } catch {
      return null;
    }
  }

  function normalizeText(str) {
    return String(str || "")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function parseCompactCount(raw) {
    const s = String(raw || "").trim().replace(/,/g, "");
    if (!s) return 0;
    const wanMatch = s.match(/^([\d.]+)\s*万/);
    if (wanMatch) return Math.round(parseFloat(wanMatch[1]) * 10000);
    const kMatch = s.match(/^([\d.]+)\s*[kK]/);
    if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);
    const mMatch = s.match(/^([\d.]+)\s*[mM]/);
    if (mMatch) return Math.round(parseFloat(mMatch[1]) * 1000000);
    const num = parseInt(s, 10);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }

  function matchesDomain(envelope, hostname) {
    const domains = [
      ...(Array.isArray(envelope?.domains) ? envelope.domains : []),
      ...(Array.isArray(envelope?.recipe?.domains) ? envelope.recipe.domains : []),
    ]
      .map((d) => String(d || "").toLowerCase().trim())
      .filter(Boolean);
    return domains.some((d) => hostname === d || hostname.endsWith("." + d));
  }

  async function loadActiveRecipe() {
    try {
      const stored = await chrome.storage.local.get({ installedCaptureRecipes: [] });
      const list = Array.isArray(stored.installedCaptureRecipes) ? stored.installedCaptureRecipes : [];
      activeEnvelope = list.find((env) => matchesDomain(env, HOSTNAME)) || null;
      return activeEnvelope;
    } catch {
      return null;
    }
  }

  function checkManagedTabFlag() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "SOTTLE_IS_MANAGED_TAB" }, (res) => {
          if (chrome.runtime.lastError) {
            resolve(false);
            return;
          }
          isManagedBackgroundTab = Boolean(res?.managed);
          resolve(isManagedBackgroundTab);
        });
      } catch {
        resolve(false);
      }
    });
  }

  // MARK: - Risk Signal & Login Detector (Hard Circuit Breaker)

  function detectRiskSignals(recipe) {
    const signals = recipe?.riskSignals || {};
    const href = location.href || "";
    const pathname = location.pathname || "";

    for (const pat of signals.blockUrlPatterns || []) {
      if (pat && (pathname.includes(pat) || href.includes(pat))) {
        return { blocked: true, isLogin: false, reason: `block_url:${pat}` };
      }
    }
    for (const pat of signals.loginUrlPatterns || []) {
      if (pat && (pathname.includes(pat) || href.includes(pat))) {
        return { blocked: false, isLogin: true, reason: `login_url:${pat}` };
      }
    }
    for (const sel of signals.captchaSelectors || []) {
      if (!sel) continue;
      try {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) {
          return { blocked: true, isLogin: false, reason: `captcha:${sel}` };
        }
      } catch {
        // Ignore invalid selector
      }
    }

    const bodyText = (document.body?.innerText || "").slice(0, 6000);
    for (const phrase of signals.blockTextPatterns || []) {
      if (phrase && bodyText.includes(phrase)) {
        return { blocked: true, isLogin: false, reason: `block_text:${phrase}` };
      }
    }

    // Check login modal / missing profile link only when caller asks
    return { blocked: false, isLogin: false, reason: "" };
  }

  // MARK: - Zero-Network Browser-Cached Image Extraction

  function imgElementToDataUrl(imgEl, maxDim = 1280, quality = 0.84) {
    try {
      if (!imgEl || !imgEl.complete || !imgEl.naturalWidth || !imgEl.naturalHeight) return null;
      const nw = imgEl.naturalWidth;
      const nh = imgEl.naturalHeight;
      if (nw < 24 || nh < 24) return null; // Skip tiny icons / emojis
      const scale = Math.min(1, maxDim / Math.max(nw, nh));
      const w = Math.max(1, Math.round(nw * scale));
      const h = Math.max(1, Math.round(nh * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(imgEl, 0, 0, w, h);
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl && dataUrl.startsWith("data:image/") && dataUrl.length > 100 && dataUrl.length < 2_500_000) {
        return dataUrl;
      }
    } catch {
      // Cross-origin tainted canvas — fall back cleanly without throwing
    }
    return null;
  }

  // MARK: - Profile & Collection Detection

  function resolveUserId(recipe) {
    const profileCfg = recipe?.profile || {};
    const idRe = safeRegex(profileCfg.userIdRegex);

    // 1. Check current URL first if already on a profile page
    if (idRe) {
      const mUrl = location.pathname.match(idRe) || location.href.match(idRe);
      if (mUrl && mUrl[1]) return mUrl[1];
    }

    // 2. Check configured user profile link selector (e.g. sidebar "我")
    if (profileCfg.userLinkSelector) {
      const link = document.querySelector(profileCfg.userLinkSelector);
      const href = link?.getAttribute("href") || "";
      if (href && idRe) {
        const m = href.match(idRe);
        if (m && m[1]) return m[1];
      }
    }
    return null;
  }

  function detectActiveCollection(recipe) {
    const collections = Array.isArray(recipe?.collections) ? recipe.collections : [];
    const href = location.href || "";
    for (const col of collections) {
      const re = safeRegex(col.urlMatchRegex);
      if (re && re.test(href)) {
        return col;
      }
    }
    // Check active tab text if URL didn't match
    const activeTabs = Array.from(document.querySelectorAll(".reds-tab-item.active, [role='tab'][aria-selected='true']"));
    for (const tabEl of activeTabs) {
      const txt = (tabEl.textContent || "").trim();
      for (const col of collections) {
        if ((col.tabTextMatches || []).some((m) => txt.includes(m))) {
          return col;
        }
      }
    }
    return null;
  }

  // MARK: - Feed Card Extraction

  function extractNoteIdFromCard(cardEl, cardCfg) {
    if (cardCfg.idAttr) {
      const val = cardEl.getAttribute(cardCfg.idAttr);
      if (val && val.trim()) return val.trim();
    }
    if (cardCfg.urlSelector) {
      const a = cardEl.querySelector(cardCfg.urlSelector);
      const href = a?.getAttribute("href") || "";
      const re = safeRegex(cardCfg.idUrlRegex || "/(?:explore|user/profile/[^/]+)/([a-fA-F0-9]{16,32})");
      if (re) {
        const m = href.match(re);
        if (m && m[1]) return m[1];
      }
    }
    return null;
  }

  function buildCanonicalUrl(template, id, fallbackHref) {
    if (template && id) {
      return template.replace("{id}", encodeURIComponent(id));
    }
    if (fallbackHref) {
      try {
        return new URL(fallbackHref, location.origin).href;
      } catch {
        return fallbackHref;
      }
    }
    return location.href;
  }

  function extractCardItem(cardEl, envelope, collectionOverride = null) {
    const recipe = envelope.recipe || {};
    const cardCfg = recipe.card || {};
    const noteId = extractNoteIdFromCard(cardEl, cardCfg);
    if (!noteId) return null;

    const titleEl = cardCfg.titleSelector ? cardEl.querySelector(cardCfg.titleSelector) : null;
    const authorEl = cardCfg.authorSelector ? cardEl.querySelector(cardCfg.authorSelector) : null;
    const authorLinkEl = cardCfg.authorUrlSelector ? cardEl.querySelector(cardCfg.authorUrlSelector) : null;
    const urlEl = cardCfg.urlSelector ? cardEl.querySelector(cardCfg.urlSelector) : null;
    const coverImgEl = cardCfg.coverImgSelector ? cardEl.querySelector(cardCfg.coverImgSelector) : null;
    const likeCountEl = cardCfg.likeCountSelector ? cardEl.querySelector(cardCfg.likeCountSelector) : null;

    const title = normalizeText(titleEl?.textContent) || `Note ${noteId.slice(0, 8)}`;
    const author = normalizeText(authorEl?.textContent);
    const authorHref = authorLinkEl?.getAttribute("href") || "";
    const authorUrl = authorHref ? new URL(authorHref, location.origin).href : null;
    const rawHref = urlEl?.getAttribute("href") || "";
    const canonicalUrl = buildCanonicalUrl(cardCfg.canonicalUrlTemplate, noteId, rawHref);
    const likes = parseCompactCount(likeCountEl?.textContent);

    const activeCol = collectionOverride || detectActiveCollection(recipe);
    const collectionLabel = activeCol?.label || "Saved";
    const coverBase64 = imgElementToDataUrl(coverImgEl, 960, 0.82);
    const coverUrl = coverImgEl?.getAttribute("src") || "";

    const identifier = author ? `${author}/${noteId.slice(0, 8)}` : `${envelope.sourceType}/${noteId.slice(0, 10)}`;
    const fields = [{ label: "Collection", value: collectionLabel }];
    if (author) {
      fields.push(authorUrl ? { label: "Author", value: author, url: authorUrl } : { label: "Author", value: author });
    }
    fields.push({ label: "Captured via", value: `${envelope.name} Capture` });

    const item = {
      sourceId: noteId,
      identifier,
      url: canonicalUrl,
      title,
      description: title,
      author: author || undefined,
      popularityScore: likes,
      savedAt: new Date().toISOString(),
      rawContent: `# ${title}\n`,
      contentFormat: "markdown",
      tags: [collectionLabel],
      fields,
      actions: [{ label: `Open on ${envelope.name}`, kind: "openURL", target: canonicalUrl }],
    };

    if (coverBase64) {
      item.coverImageBase64 = coverBase64;
    } else if (coverUrl && coverUrl.startsWith("http")) {
      item.coverImageUrl = coverUrl;
    }

    return item;
  }

  function scanVisibleCards(envelope, collectionOverride = null) {
    const recipe = envelope?.recipe || {};
    const cardSel = recipe?.card?.selector;
    if (!cardSel) return [];
    const nodes = Array.from(document.querySelectorAll(cardSel));
    const items = [];
    const seen = new Set();
    for (const node of nodes) {
      const item = extractCardItem(node, envelope, collectionOverride);
      if (item && !seen.has(item.sourceId)) {
        seen.add(item.sourceId);
        items.push(item);
      }
    }
    return items;
  }

  // MARK: - Detail Modal / Full Page Extraction

  function extractDetailTextAndTags(detailEl, detailCfg) {
    const descEl = detailCfg.descSelector ? detailEl.querySelector(detailCfg.descSelector) : null;
    const tagEls = detailCfg.tagSelector ? Array.from(detailEl.querySelectorAll(detailCfg.tagSelector)) : [];
    const tags = [];
    const seenTags = new Set();
    for (const tEl of tagEls) {
      const raw = (tEl.textContent || "").trim().replace(/^#+/, "").trim();
      if (raw && !seenTags.has(raw.toLowerCase())) {
        seenTags.add(raw.toLowerCase());
        tags.push(raw);
      }
    }

    let bodyText = "";
    if (descEl) {
      // Clone cleanly in memory without touching the live page DOM
      const clone = descEl.cloneNode(true);
      if (detailCfg.tagSelector) {
        const localTagSelector = detailCfg.tagSelector
          .split(",")
          .map((s) => s.trim().replace(/^#detail-desc\s+/, ""))
          .filter(Boolean)
          .join(", ");
        if (localTagSelector) {
          for (const a of clone.querySelectorAll(localTagSelector)) {
            a.remove();
          }
        }
      }
      bodyText = normalizeText(clone.textContent || "");
    }

    return { bodyText, tags };
  }

  function extractDetailItem(envelope, collectionOverride = null, fallbackCard = null) {
    const recipe = envelope?.recipe || {};
    const detailCfg = recipe.detail || {};
    const cardCfg = recipe.card || {};

    const container = detailCfg.containerSelector ? document.querySelector(detailCfg.containerSelector) : null;
    if (!container) return null;

    // Resolve note ID from mask attribute, container attribute, or URL
    let noteId = null;
    if (detailCfg.idAttr) {
      noteId =
        container.getAttribute(detailCfg.idAttr) ||
        container.closest(`[${detailCfg.idAttr}]`)?.getAttribute(detailCfg.idAttr) ||
        document.querySelector(`[${detailCfg.idAttr}]`)?.getAttribute(detailCfg.idAttr) ||
        null;
    }
    if (!noteId) {
      const idRe = safeRegex(detailCfg.idUrlRegex || "/(?:explore|user/profile/[^/]+)/([a-fA-F0-9]{16,32})");
      if (idRe) {
        const m = location.pathname.match(idRe) || location.href.match(idRe);
        if (m && m[1]) noteId = m[1];
      }
    }
    if (!noteId && fallbackCard?.sourceId) {
      noteId = fallbackCard.sourceId;
    }
    if (!noteId) return null;

    const titleEl = detailCfg.titleSelector ? container.querySelector(detailCfg.titleSelector) : null;
    const authorEl = detailCfg.authorSelector ? container.querySelector(detailCfg.authorSelector) : null;
    const authorLinkEl = detailCfg.authorUrlSelector ? container.querySelector(detailCfg.authorUrlSelector) : null;
    const dateEl = detailCfg.dateSelector ? container.querySelector(detailCfg.dateSelector) : null;

    const { bodyText, tags } = extractDetailTextAndTags(container, detailCfg);
    const title =
      normalizeText(titleEl?.textContent) ||
      fallbackCard?.title ||
      (bodyText ? bodyText.split("\n")[0].slice(0, 80) : `Note ${noteId.slice(0, 8)}`);
    const author = normalizeText(authorEl?.textContent) || fallbackCard?.author || "";
    const authorHref = authorLinkEl?.getAttribute("href") || "";
    const authorUrl = authorHref ? new URL(authorHref, location.origin).href : null;
    const dateText = normalizeText(dateEl?.textContent);

    const canonicalUrl = buildCanonicalUrl(cardCfg.canonicalUrlTemplate, noteId, fallbackCard?.url || location.href);
    const activeCol = collectionOverride || detectActiveCollection(recipe);
    const collectionLabel = activeCol?.label || fallbackCard?.fields?.find((f) => f.label === "Collection")?.value || "Saved";

    // Extract deduplicated gallery images sorted by slide index (excluding Swiper loop clones)
    const galleryImgs = detailCfg.galleryImgSelector
      ? Array.from(container.querySelectorAll(detailCfg.galleryImgSelector))
      : [];
    const excludeClass = detailCfg.excludeImgClass || "";
    const indexedImgs = [];
    const seenSrc = new Set();

    for (const img of galleryImgs) {
      if (excludeClass && img.classList.contains(excludeClass)) continue;
      const src = img.getAttribute("src") || "";
      if (!src || seenSrc.has(src)) continue;
      seenSrc.add(src);
      const slideParent = detailCfg.galleryIndexAttr ? img.closest(`[${detailCfg.galleryIndexAttr}]`) : null;
      const idx = slideParent ? parseInt(slideParent.getAttribute(detailCfg.galleryIndexAttr) || "0", 10) : indexedImgs.length;
      indexedImgs.push({ idx: Number.isFinite(idx) ? idx : indexedImgs.length, img });
    }
    indexedImgs.sort((a, b) => a.idx - b.idx);

    const galleryImagesBase64 = [];
    for (const entry of indexedImgs.slice(0, 10)) {
      const b64 = imgElementToDataUrl(entry.img, 1280, 0.84);
      if (b64) galleryImagesBase64.push(b64);
    }

    const mdParts = [`# ${title}`];
    if (bodyText) mdParts.push(bodyText);
    if (tags.length > 0) mdParts.push(tags.map((t) => `#${t}`).join(" "));
    if (galleryImagesBase64.length > 0) mdParts.push("{{GALLERY_IMAGES}}");
    const rawContent = mdParts.join("\n\n");

    const description = bodyText ? bodyText.replace(/\s+/g, " ").slice(0, 260) : title;
    const identifier = author ? `${author}/${noteId.slice(0, 8)}` : `${envelope.sourceType}/${noteId.slice(0, 10)}`;

    const allTags = Array.from(new Set([collectionLabel, ...tags].filter(Boolean)));
    const fields = [{ label: "Collection", value: collectionLabel }];
    if (author) {
      fields.push(authorUrl ? { label: "Author", value: author, url: authorUrl } : { label: "Author", value: author });
    }
    if (dateText) {
      fields.push({ label: "Published", value: dateText });
    }
    if (galleryImagesBase64.length > 0) {
      fields.push({ label: "Images", value: String(galleryImagesBase64.length) });
    }
    fields.push({ label: "Captured via", value: `${envelope.name} Capture` });

    const item = {
      sourceId: noteId,
      identifier,
      url: canonicalUrl,
      title,
      description,
      author: author || undefined,
      popularityScore: fallbackCard?.popularityScore || 0,
      savedAt: new Date().toISOString(),
      rawContent,
      contentFormat: "markdown",
      tags: allTags,
      fields,
      actions: [{ label: `Open on ${envelope.name}`, kind: "openURL", target: canonicalUrl }],
    };

    if (galleryImagesBase64.length > 0) {
      item.coverImageBase64 = galleryImagesBase64[0];
      item.galleryImagesBase64 = galleryImagesBase64;
    } else if (fallbackCard?.coverImageBase64) {
      item.coverImageBase64 = fallbackCard.coverImageBase64;
    } else if (fallbackCard?.coverImageUrl) {
      item.coverImageUrl = fallbackCard.coverImageUrl;
    }

    return item;
  }

  // MARK: - In-Page Modal Hydration (Uses Card's Signed xsec_token, Zero Cold Navigations)

  async function hydrateCardViaInPageModal(noteId, envelope, collectionOverride) {
    const recipe = envelope?.recipe || {};
    const cardCfg = recipe.card || {};
    const detailCfg = recipe.detail || {};

    const riskBefore = detectRiskSignals(recipe);
    if (riskBefore.blocked || riskBefore.isLogin) {
      return { ok: false, risk: riskBefore };
    }

    // Find the card in the current DOM
    const cardEl = cardCfg.idAttr
      ? document.querySelector(`${cardCfg.selector}[${cardCfg.idAttr}="${CSS.escape(noteId)}"]`)
      : null;
    if (!cardEl) {
      return { ok: false, reason: "card_not_in_dom" };
    }

    const fallbackCard = extractCardItem(cardEl, envelope, collectionOverride);
    cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
    await sleep(randomInt(350, 750));

    const clickTarget = (cardCfg.clickTargetSelector ? cardEl.querySelector(cardCfg.clickTargetSelector) : null) || cardEl;
    clickTarget.click();

    // Wait for detail modal container + images to finish decoding
    const deadline = Date.now() + 9000;
    let detailReady = false;
    while (Date.now() < deadline) {
      const riskDuring = detectRiskSignals(recipe);
      if (riskDuring.blocked || riskDuring.isLogin) {
        return { ok: false, risk: riskDuring };
      }
      const container = detailCfg.containerSelector ? document.querySelector(detailCfg.containerSelector) : null;
      const hasDescOrTitle =
        container &&
        ((detailCfg.titleSelector && container.querySelector(detailCfg.titleSelector)) ||
          (detailCfg.descSelector && container.querySelector(detailCfg.descSelector)));
      if (hasDescOrTitle) {
        // Give images a short window to finish loading into the browser cache
        await sleep(randomInt(900, 1500));
        detailReady = true;
        break;
      }
      await sleep(250);
    }

    let extracted = null;
    if (detailReady) {
      extracted = extractDetailItem(envelope, collectionOverride, fallbackCard);
    }

    // Close the modal cleanly
    const closeBtn = detailCfg.closeSelector ? document.querySelector(detailCfg.closeSelector) : null;
    if (closeBtn) {
      closeBtn.click();
    } else {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    }
    await sleep(randomInt(450, 850));

    return { ok: Boolean(extracted), item: extracted, risk: detectRiskSignals(recipe) };
  }

  // MARK: - Mode 1 & Mode 2: Live Interactive Click Capture + Passive Browse & Detail Upgrade

  function sendItemsToBackground(envelope, items, { skipIfExisting = false, upgradeOnlyIfExisting = false } = {}) {
    if (!envelope || !items || items.length === 0) return;
    try {
      chrome.runtime.sendMessage({
        type: "SOTTLE_RECIPE_CAPTURE_ITEMS",
        pluginId: envelope.pluginId,
        sourceType: envelope.sourceType,
        items,
        skipIfExisting,
        upgradeOnlyIfExisting,
      });
    } catch {
      // Ignore if extension reloaded
    }
  }

  function setupLiveAndPassiveHooks() {
    if (!activeEnvelope || isManagedBackgroundTab) return;
    const recipe = activeEnvelope.recipe || {};
    const live = recipe.liveActions || {};

    // Mode 1: Live Like / Collect click capture
    document.addEventListener(
      "click",
      (ev) => {
        if (!activeEnvelope || isManagedBackgroundTab) return;
        const target = ev.target;
        if (!(target instanceof Element)) return;

        const likeBtn = live.likeTriggerSelector ? target.closest(live.likeTriggerSelector) : null;
        const collectBtn = live.collectTriggerSelector ? target.closest(live.collectTriggerSelector) : null;
        if (!likeBtn && !collectBtn) return;

        const btn = collectBtn || likeBtn;
        const isCollect = Boolean(collectBtn);
        const colOverride = isCollect
          ? { id: "bookmark", label: "Bookmark" }
          : { id: "like", label: "Like" };

        // Wait briefly for the site's Vue/React state to toggle active class
        setTimeout(() => {
          if (!activeEnvelope) return;
          const risk = detectRiskSignals(activeEnvelope.recipe);
          if (risk.blocked || risk.isLogin) return;

          const activeCls = isCollect ? live.collectActiveClass : live.activeClass;
          if (activeCls && btn.classList && !btn.classList.contains(activeCls)) {
            // Looks like an unlike/uncollect; skip unless no class check applies
            const hasAnyActive =
              btn.classList.contains("active") ||
              btn.classList.contains("like-active") ||
              btn.classList.contains("collected") ||
              btn.getAttribute("aria-pressed") === "true";
            if (!hasAnyActive) return;
          }

          // Prefer detail modal if open; otherwise extract parent card
          const detailItem = extractDetailItem(activeEnvelope, colOverride, null);
          if (detailItem) {
            sendItemsToBackground(activeEnvelope, [detailItem], { skipIfExisting: false });
            return;
          }
          const cardSel = activeEnvelope.recipe?.card?.selector;
          const cardEl = cardSel ? btn.closest(cardSel) : null;
          if (cardEl) {
            const cardItem = extractCardItem(cardEl, activeEnvelope, colOverride);
            if (cardItem) {
              sendItemsToBackground(activeEnvelope, [cardItem], { skipIfExisting: false });
            }
          }
        }, 550);
      },
      true
    );

    // Mode 2a: Passive browse sync when user naturally visits their own Favorites / Likes tab
    window.addEventListener(
      "scroll",
      () => {
        if (!activeEnvelope || isManagedBackgroundTab) return;
        clearTimeout(passiveScrollTimer);
        passiveScrollTimer = setTimeout(() => {
          if (!activeEnvelope || isManagedBackgroundTab) return;
          const activeCol = detectActiveCollection(activeEnvelope.recipe);
          if (!activeCol) return;
          const risk = detectRiskSignals(activeEnvelope.recipe);
          if (risk.blocked || risk.isLogin) return;
          const cards = scanVisibleCards(activeEnvelope, activeCol);
          if (cards.length > 0) {
            sendItemsToBackground(activeEnvelope, cards, { skipIfExisting: true });
          }
        }, 1200);
      },
      { passive: true }
    );

    // Mode 2b: Automatic lossless detail upgrade whenever user opens a note modal for an already-saved note
    if (recipe.detail?.containerSelector) {
      modalObserver = new MutationObserver(() => {
        if (!activeEnvelope || isManagedBackgroundTab) return;
        clearTimeout(modalSettleTimer);
        modalSettleTimer = setTimeout(() => {
          if (!activeEnvelope || isManagedBackgroundTab) return;
          const risk = detectRiskSignals(activeEnvelope.recipe);
          if (risk.blocked || risk.isLogin) return;
          const detailItem = extractDetailItem(activeEnvelope, null, null);
          if (detailItem && detailItem.sourceId !== lastHydratedDetailId) {
            lastHydratedDetailId = detailItem.sourceId;
            // Only silently upgrade notes that already exist in Sottle (or if currently on fav/liked page)
            const onCollectionPage = Boolean(detectActiveCollection(activeEnvelope.recipe));
            sendItemsToBackground(activeEnvelope, [detailItem], {
              skipIfExisting: false,
              upgradeOnlyIfExisting: !onCollectionPage,
            });
          }
        }, 1400);
      });
      modalObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
  }

  // MARK: - Background Catch-Up RPC Handlers (Mode 3)

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("SOTTLE_RECIPE_")) {
      return false;
    }

    (async () => {
      const envelope = msg.envelope || activeEnvelope || (await loadActiveRecipe());
      if (!envelope) {
        sendResponse({ ok: false, error: "no_recipe_for_host" });
        return;
      }
      const recipe = envelope.recipe || {};

      if (msg.type === "SOTTLE_RECIPE_PING") {
        const risk = detectRiskSignals(recipe);
        const userId = resolveUserId(recipe);
        const cardSel = recipe?.card?.selector;
        const cardCount = cardSel ? document.querySelectorAll(cardSel).length : 0;
        const activeCol = detectActiveCollection(recipe);
        sendResponse({
          ok: true,
          href: location.href,
          pathname: location.pathname,
          visibilityState: document.visibilityState,
          userId,
          cardCount,
          activeCollection: activeCol?.id || null,
          risk,
        });
        return;
      }

      if (msg.type === "SOTTLE_RECIPE_SCAN_CARDS") {
        const risk = detectRiskSignals(recipe);
        if (risk.blocked || risk.isLogin) {
          sendResponse({ ok: false, risk, items: [] });
          return;
        }
        const items = scanVisibleCards(envelope, msg.collection || null);
        sendResponse({
          ok: true,
          risk,
          items,
          scrollY: window.scrollY,
          scrollHeight: document.documentElement.scrollHeight,
          innerHeight: window.innerHeight,
        });
        return;
      }

      if (msg.type === "SOTTLE_RECIPE_SCROLL_STEP") {
        const risk = detectRiskSignals(recipe);
        if (risk.blocked || risk.isLogin) {
          sendResponse({ ok: false, risk });
          return;
        }
        const prevY = window.scrollY;
        const step = Number(msg.stepPx) || randomInt(520, 920);
        window.scrollBy({ top: step, behavior: "smooth" });
        await sleep(randomInt(450, 800));
        sendResponse({
          ok: true,
          prevY,
          scrollY: window.scrollY,
          scrollHeight: document.documentElement.scrollHeight,
          innerHeight: window.innerHeight,
          atBottom: window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 80,
          risk: detectRiskSignals(recipe),
        });
        return;
      }

      if (msg.type === "SOTTLE_RECIPE_HYDRATE_MODAL") {
        const res = await hydrateCardViaInPageModal(msg.noteId, envelope, msg.collection || null);
        sendResponse(res);
        return;
      }

      sendResponse({ ok: false, error: "unknown_recipe_message" });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || "recipe_engine_error" });
    });

    return true;
  });

  // Bootstrap
  (async () => {
    await Promise.all([loadActiveRecipe(), checkManagedTabFlag()]);
    if (activeEnvelope && !isManagedBackgroundTab) {
      setupLiveAndPassiveHooks();
    }
  })();
})();
