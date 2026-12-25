/* Sottle Capture v1.2 — Declarative Capture Engine v2 (MV3 Isolated World, 0 eval, 0 always-on listeners)
 *
 * Injected strictly on-demand into managed sync windows during manual or scheduled sync.
 * Executes pure declarative JSON recipes (recipeVersion 1 & 2) synced from Sottle's local bridge
 * (`GET /v1/capture/recipes`).
 *
 * Security & Anti-Risk guarantees:
 * - Zero persistent content_scripts, zero click/scroll/MutationObserver hooks on browsed tabs.
 * - Runs strictly in Chrome's ISOLATED world; never touches `window.fetch`, `XMLHttpRequest`, or page globals.
 * - Executes zero remote JS; all extraction is driven by declarative CSS selectors, regexes, and built-in
 *   generic primitives (Snowflake timestamp decoding, nested quote separation, DOM-to-Markdown, canvas image capture).
 * - Immediately trips a hard circuit breaker on any captcha, login redirect, or rate-limit banner.
 */

(() => {
  if (window.__SOTTLE_RECIPE_ENGINE_V2__) return;
  window.__SOTTLE_RECIPE_ENGINE_V2__ = true;

  const HOSTNAME = (location.hostname || "").toLowerCase();
  let activeEnvelope = null;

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
    const wanMatch = s.match(/([\d.]+)\s*万/);
    if (wanMatch) return Math.round(parseFloat(wanMatch[1]) * 10000);
    const kMatch = s.match(/([\d.]+)\s*[kK]/);
    if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);
    const mMatch = s.match(/([\d.]+)\s*[mM]/);
    if (mMatch) return Math.round(parseFloat(mMatch[1]) * 1000000);
    const numMatch = s.match(/\d+/);
    const num = numMatch ? parseInt(numMatch[0], 10) : 0;
    return Number.isFinite(num) && num > 0 ? num : 0;
  }

  // Twitter/X Snowflake ID -> exact ISO-8601 UTC timestamp
  function twitterSnowflakeToISO(id) {
    try {
      if (!id || !/^\d{15,22}$/.test(String(id))) return null;
      const ms = Number((BigInt(id) >> 22n) + 1288834974657n);
      if (ms > 1288834974657 && ms < Date.now() + 86400000) {
        return new Date(ms).toISOString();
      }
    } catch {
      // Ignore invalid bigint
    }
    return null;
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

  // MARK: - Risk Signal, Login & Empty-State Detection

  function queryCards(recipe) {
    const cardCfg = recipe?.card || {};
    const sel = cardCfg.selector || (Array.isArray(cardCfg.selectors) ? cardCfg.selectors.join(", ") : "");
    if (!sel) return [];
    const seen = new Set();
    const out = [];
    for (const node of document.querySelectorAll(sel)) {
      // Skip nested article inside another matched card (e.g. inner <article role="none"> inside XDS div[role="article"])
      const parentCard = node.parentElement?.closest(sel);
      if (parentCard && parentCard !== node) continue;
      if (!seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
    }
    return out;
  }

  function closestCard(el, recipe) {
    const cardCfg = recipe?.card || {};
    const sel = cardCfg.selector || (Array.isArray(cardCfg.selectors) ? cardCfg.selectors.join(", ") : "");
    if (!sel || !el || !(el instanceof Element)) return null;
    return el.closest(sel);
  }

  function detectRiskSignals(recipe) {
    const signals = recipe?.riskSignals || {};
    const href = location.href || "";
    const pathname = location.pathname.toLowerCase();

    for (const pat of signals.blockUrlPatterns || []) {
      if (pat && (pathname.includes(pat.toLowerCase()) || href.toLowerCase().includes(pat.toLowerCase()))) {
        return { blocked: true, isLogin: false, reason: `block_url:${pat}` };
      }
    }
    for (const pat of signals.loginUrlPatterns || []) {
      if (pat && (pathname.includes(pat.toLowerCase()) || href.toLowerCase().includes(pat.toLowerCase()))) {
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

    // Check outside-card chrome buttons/spans when configured (prevents false positives from post text mentioning "rate limit")
    const main = document.querySelector("main") || document.body;
    if (main && Array.isArray(signals.chromeButtonTexts) && signals.chromeButtonTexts.length > 0) {
      const lowerSet = new Set(signals.chromeButtonTexts.map((t) => String(t).toLowerCase()));
      for (const btn of main.querySelectorAll('button, [role="button"]')) {
        if (closestCard(btn, recipe)) continue;
        const txt = (btn.textContent || "").trim().toLowerCase();
        if (lowerSet.has(txt)) {
          return { blocked: true, isLogin: false, reason: `retry_button:${txt}` };
        }
      }
    }

    const blockPhrases = signals.blockTextPatterns || [];
    if (blockPhrases.length > 0 && main) {
      if (signals.checkTextOutsideCardsOnly) {
        for (const el of main.querySelectorAll('span, div[dir="ltr"], div[dir="auto"], p')) {
          if (closestCard(el, recipe)) continue;
          if (el.children.length > 2) continue;
          const t = (el.textContent || "").trim().toLowerCase();
          if (!t || t.length > 160) continue;
          for (const phrase of blockPhrases) {
            if (phrase && t.includes(phrase.toLowerCase())) {
              return { blocked: true, isLogin: false, reason: `block_text:${phrase}` };
            }
          }
        }
      } else {
        const bodyText = (document.body?.innerText || "").slice(0, 6000);
        for (const phrase of blockPhrases) {
          if (phrase && bodyText.includes(phrase)) {
            return { blocked: true, isLogin: false, reason: `block_text:${phrase}` };
          }
        }
      }
    }

    if (signals.loginFormSelector) {
      try {
        if (document.querySelector(signals.loginFormSelector)) {
          return { blocked: false, isLogin: true, reason: "login_form" };
        }
      } catch {
        // Ignore
      }
    }

    return { blocked: false, isLogin: false, reason: "" };
  }

  function detectEmptyState(recipe, collection) {
    const patterns = [
      ...(Array.isArray(collection?.emptyStateTextPatterns) ? collection.emptyStateTextPatterns : []),
      ...(Array.isArray(recipe?.emptyStateTextPatterns) ? recipe.emptyStateTextPatterns : []),
    ];
    if (patterns.length === 0) return false;
    const text = (document.querySelector("main")?.innerText || document.body?.innerText || "").toLowerCase();
    return patterns.some((p) => p && text.includes(String(p).toLowerCase()));
  }

  // MARK: - Image Helpers (Canvas Offline Base64 & URL Normalization)

  function imgElementToDataUrl(imgEl, maxDim = 1280, quality = 0.84) {
    try {
      if (!imgEl || !imgEl.complete || !imgEl.naturalWidth || !imgEl.naturalHeight) return null;
      const nw = imgEl.naturalWidth;
      const nh = imgEl.naturalHeight;
      if (nw < 24 || nh < 24) return null;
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
      // Cross-origin tainted canvas
    }
    return null;
  }

  function normalizeImageUrl(src, cardCfg) {
    if (!src || typeof src !== "string" || !src.startsWith("http")) return null;
    for (const pat of cardCfg?.excludeImgUrlPatterns || []) {
      if (pat && src.includes(pat)) return null;
    }
    const upgradeParams = cardCfg?.upgradeImageQueryParams;
    if (upgradeParams && typeof upgradeParams === "object") {
      try {
        const u = new URL(src);
        const matchHost = cardCfg.upgradeImageHostContains;
        if (!matchHost || u.hostname.includes(matchHost)) {
          for (const [k, v] of Object.entries(upgradeParams)) {
            u.searchParams.set(k, String(v));
          }
          return u.toString();
        }
      } catch {
        return src;
      }
    }
    return src;
  }

  // MARK: - Profile & Collection Helpers

  function resolveUserId(recipe) {
    const profileCfg = recipe?.profile || {};
    const idRe = safeRegex(profileCfg.userIdRegex);

    if (idRe && !profileCfg.skipCurrentUrlUserId) {
      const mUrl = location.pathname.match(idRe) || location.href.match(idRe);
      if (mUrl && mUrl[1]) return mUrl[1];
    }

    if (profileCfg.userLinkSelector) {
      const link = document.querySelector(profileCfg.userLinkSelector);
      const href = link?.getAttribute("href") || "";
      if (href && idRe) {
        const m = href.match(idRe);
        if (m && m[1]) return m[1];
      }
    }

    if (profileCfg.userTextSelector && profileCfg.userTextRegex) {
      const el = document.querySelector(profileCfg.userTextSelector);
      const txt = el?.textContent || "";
      const re = safeRegex(profileCfg.userTextRegex);
      if (re) {
        const m = txt.match(re);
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
      if (re && re.test(href)) return col;
    }
    const activeTabs = Array.from(
      document.querySelectorAll('.reds-tab-item.active, [role="tab"][aria-selected="true"]')
    );
    for (const tabEl of activeTabs) {
      const txt = (tabEl.textContent || "").trim().toLowerCase();
      for (const col of collections) {
        if ((col.tabTextMatches || []).some((m) => txt.includes(String(m).toLowerCase()))) {
          return col;
        }
      }
    }
    return null;
  }

  function clickCollectionTab(col) {
    const matches = (col?.tabTextMatches || []).map((m) => String(m).toLowerCase());
    if (matches.length === 0) return { clicked: false };
    const tabs = Array.from(document.querySelectorAll('[role="tab"], .reds-tab-item'));
    for (const tab of tabs) {
      const txt = (tab.textContent || "").trim().toLowerCase();
      if (matches.some((m) => txt.includes(m))) {
        const isSelected = tab.getAttribute("aria-selected") === "true" || tab.classList.contains("active");
        if (isSelected) return { clicked: true, alreadySelected: true };
        const clickTarget = tab.closest("a, button, [role='tab']") || tab;
        clickTarget.click();
        return { clicked: true, alreadySelected: false };
      }
    }
    return { clicked: false };
  }

  // MARK: - Rich Text & Generic DOM -> Markdown Converter

  function extractFormattedText(root) {
    if (!root) return "";
    let out = "";
    for (const node of root.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.textContent || "";
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName.toLowerCase();
        if (tag === "br") {
          out += "\n";
        } else if (tag === "img") {
          const alt = node.getAttribute("alt");
          if (alt) out += alt;
        } else {
          out += extractFormattedText(node);
        }
      }
    }
    return out;
  }

  function inlineDomToMarkdown(node) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "br") return "\n";
    if (tag === "img") return node.getAttribute("alt") || "";
    const inner = Array.from(node.childNodes).map(inlineDomToMarkdown).join("");
    if (tag === "a") {
      const href = node.getAttribute("href") || "";
      const txt = inner.trim();
      if (href && /^https?:\/\//i.test(href) && txt && txt !== href) {
        return `[${txt}](${href})`;
      }
      return txt || href;
    }
    if (tag === "code") return inner ? `\`${inner.replace(/`/g, "\\`")}\`` : "";
    if (tag === "strong" || tag === "b") return inner.trim() ? `**${inner.trim()}**` : "";
    if (tag === "em" || tag === "i") return inner.trim() ? `*${inner.trim()}*` : "";
    return inner;
  }

  function domToMarkdown(root, cardCfg) {
    if (!root) return { markdown: "", images: [] };
    const blocks = [];
    const seenBlocks = new Set();
    const images = [];

    const pushBlock = (text) => {
      const clean = normalizeText(text);
      if (!clean) return;
      const key = clean.slice(0, 140);
      if (seenBlocks.has(key)) return;
      seenBlocks.add(key);
      blocks.push(clean);
    };

    const walk = (el) => {
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
      const tag = el.tagName.toLowerCase();

      if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4") {
        const level = Math.min(4, Math.max(1, parseInt(tag.slice(1), 10) || 2));
        const txt = normalizeText(inlineDomToMarkdown(el));
        if (txt) pushBlock(`${"#".repeat(level)} ${txt}`);
        return;
      }
      if (tag === "pre") {
        const codeText = (el.innerText || el.textContent || "").trim();
        if (codeText) pushBlock(`\`\`\`\n${codeText}\n\`\`\``);
        return;
      }
      if (tag === "blockquote") {
        const qText = normalizeText(inlineDomToMarkdown(el));
        if (qText) {
          pushBlock(
            qText
              .split("\n")
              .map((l) => `> ${l}`)
              .join("\n")
          );
        }
        return;
      }
      if (tag === "ul" || tag === "ol") {
        const isOrdered = tag === "ol";
        const items = Array.from(el.children)
          .filter((c) => c.tagName.toLowerCase() === "li")
          .map((li, idx) => {
            const t = normalizeText(inlineDomToMarkdown(li));
            return t ? `${isOrdered ? `${idx + 1}.` : "-"} ${t}` : "";
          })
          .filter(Boolean);
        if (items.length > 0) pushBlock(items.join("\n"));
        return;
      }
      if (tag === "img") {
        const url = normalizeImageUrl(el.getAttribute("src"), cardCfg);
        if (url && !images.includes(url)) {
          images.push(url);
          pushBlock(`![](${url})`);
        }
        return;
      }
      if (tag === "p" || el.getAttribute("data-block") === "true") {
        const txt = normalizeText(inlineDomToMarkdown(el));
        if (txt) pushBlock(txt);
        return;
      }
      for (const child of el.children) {
        walk(child);
      }
    };

    walk(root);
    return { markdown: blocks.join("\n\n"), images };
  }

  // MARK: - Card Extraction (Supports Generic Items + X Posts / Dual-Schema / Nested Quotes)

  function isExcludedCard(cardEl, cardCfg) {
    if (cardCfg.excludeSelector && cardEl.querySelector(cardCfg.excludeSelector)) {
      return true;
    }
    if (Array.isArray(cardCfg.excludeChromeTexts) && cardCfg.excludeChromeTexts.length > 0) {
      const excludeSet = new Set(cardCfg.excludeChromeTexts.map((t) => String(t).toLowerCase()));
      for (const span of cardEl.querySelectorAll("span")) {
        if (cardCfg.textSelector && span.closest(cardCfg.textSelector)) continue;
        const t = (span.textContent || "").trim().toLowerCase();
        if (excludeSet.has(t)) return true;
      }
    }
    return false;
  }

  function findNestedQuoteContainer(cardEl, cardCfg, primaryAuthorBox) {
    if (!cardCfg.quoteDetect) return null;
    const authorSel = cardCfg.authorBoxSelector || cardCfg.authorSelector;
    if (!authorSel) return null;
    const boxes = Array.from(cardEl.querySelectorAll(authorSel));
    if (boxes.length < 2) return null;
    const quoteScopeSel = cardCfg.quoteContainerSelector || 'div[role="link"], div[tabindex="0"]';
    for (const box of boxes) {
      if (box === primaryAuthorBox) continue;
      const container = box.closest(quoteScopeSel);
      if (container && container !== cardEl) return container;
    }
    return null;
  }

  function readMetricFromCard(cardEl, selector, quoteContainer) {
    if (!selector) return 0;
    const nodes = Array.from(cardEl.querySelectorAll(selector));
    const el = nodes.find((n) => !quoteContainer || !quoteContainer.contains(n));
    if (!el) return 0;
    const textCount = parseCompactCount(el.textContent);
    if (textCount > 0) return textCount;
    return parseCompactCount(el.getAttribute("aria-label") || "");
  }

  function extractCardRecord(cardEl, envelope, collectionOverride = null) {
    const recipe = envelope.recipe || {};
    const cardCfg = recipe.card || {};
    const detailCfg = recipe.detail || {};
    const ingestCfg = recipe.ingest || {};
    if (isExcludedCard(cardEl, cardCfg)) return null;

    const primaryAuthorBox = cardCfg.authorBoxSelector
      ? cardEl.querySelector(cardCfg.authorBoxSelector)
      : null;
    const quoteContainer = findNestedQuoteContainer(cardEl, cardCfg, primaryAuthorBox);
    const outsideQuote = (el) => !quoteContainer || !quoteContainer.contains(el);

    // 1. Resolve ID & optional author handle from attr, data-href, or anchor href
    let id = null;
    let authorHandle = null;
    const idUrlRe = safeRegex(cardCfg.idUrlRegex);

    if (cardCfg.idAttr) {
      const val = cardEl.getAttribute(cardCfg.idAttr);
      if (val && val.trim()) id = val.trim();
    }
    if ((!id || !authorHandle) && cardCfg.idHrefAttr) {
      const rawHref = cardEl.getAttribute(cardCfg.idHrefAttr) || "";
      if (rawHref && idUrlRe) {
        const m = rawHref.match(idUrlRe);
        if (m) {
          if (cardCfg.idRegexGroup && m[cardCfg.idRegexGroup]) id = m[cardCfg.idRegexGroup];
          else if (m[1]) id = m[1];
          if (cardCfg.authorRegexGroup && m[cardCfg.authorRegexGroup]) authorHandle = m[cardCfg.authorRegexGroup];
        }
      }
    }

    const timeEls = cardCfg.timeSelector
      ? Array.from(cardEl.querySelectorAll(cardCfg.timeSelector)).filter(outsideQuote)
      : [];
    const timeEl = timeEls[0] || null;

    if (!id && cardCfg.urlSelector) {
      const candidates = [
        ...(timeEl?.closest("a") ? [timeEl.closest("a")] : []),
        ...Array.from(cardEl.querySelectorAll(cardCfg.urlSelector)).filter(outsideQuote),
      ];
      for (const a of candidates) {
        const href = a?.getAttribute("href") || "";
        if (!href) continue;
        if (idUrlRe) {
          const m = href.match(idUrlRe);
          if (m) {
            id = m[cardCfg.idRegexGroup || 1] || id;
            if (cardCfg.authorRegexGroup && m[cardCfg.authorRegexGroup]) {
              authorHandle = m[cardCfg.authorRegexGroup];
            }
            if (id) break;
          }
        }
      }
    }

    if (!id && idUrlRe) {
      const mPage = location.pathname.match(idUrlRe);
      if (mPage) {
        id = mPage[cardCfg.idRegexGroup || 1] || null;
        if (cardCfg.authorRegexGroup && mPage[cardCfg.authorRegexGroup]) {
          authorHandle = mPage[cardCfg.authorRegexGroup];
        }
      }
    }
    if (!id) return null;

    // 2. Canonical URL
    let canonicalUrl = location.href;
    if (cardCfg.canonicalUrlTemplate) {
      canonicalUrl = cardCfg.canonicalUrlTemplate
        .replace("{id}", encodeURIComponent(id))
        .replace("{author}", encodeURIComponent(authorHandle || "i/web"));
    } else if (cardCfg.urlSelector) {
      const a = Array.from(cardEl.querySelectorAll(cardCfg.urlSelector)).find(outsideQuote);
      if (a?.getAttribute("href")) {
        try {
          canonicalUrl = new URL(a.getAttribute("href"), location.origin).href;
        } catch {
          canonicalUrl = a.getAttribute("href");
        }
      }
    }

    // 3. Author name & handle
    let authorName = "";
    if (cardCfg.authorSelector) {
      const el = Array.from(cardEl.querySelectorAll(cardCfg.authorSelector)).find(outsideQuote);
      const txt = normalizeText(el?.textContent);
      if (txt && !txt.startsWith("@")) authorName = txt;
    }
    if (!authorHandle && primaryAuthorBox) {
      for (const sp of primaryAuthorBox.querySelectorAll("span")) {
        const t = (sp.textContent || "").trim();
        if (/^@[A-Za-z0-9_]{1,30}$/.test(t)) {
          authorHandle = t.slice(1);
          break;
        }
      }
    }

    // 4. Timestamp
    let createdAt = timeEl?.getAttribute("datetime") || null;
    if (!createdAt && cardCfg.timestampStrategy === "twitter_snowflake") {
      createdAt = twitterSnowflakeToISO(id);
    }
    if (!createdAt) createdAt = new Date().toISOString();

    // 5. Title & Body Text
    const titleEl = cardCfg.titleSelector
      ? Array.from(cardEl.querySelectorAll(cardCfg.titleSelector)).find(outsideQuote)
      : null;
    const textEl = cardCfg.textSelector
      ? Array.from(cardEl.querySelectorAll(cardCfg.textSelector)).find(outsideQuote)
      : null;

    const rawText = textEl ? normalizeText(extractFormattedText(textEl)) : "";
    const title = normalizeText(titleEl?.textContent) || (rawText ? rawText.split("\n")[0].slice(0, 120) : `Item ${id.slice(0, 8)}`);

    // 6. Quoted Tweet (if quoteContainer detected)
    let quotedUrl = null;
    let quotedText = null;
    let quotedAuthorHandle = null;
    if (quoteContainer) {
      if (cardCfg.textSelector) {
        const qtNode = quoteContainer.querySelector(cardCfg.textSelector);
        if (qtNode) quotedText = normalizeText(extractFormattedText(qtNode)) || null;
      }
      for (const sp of quoteContainer.querySelectorAll("span")) {
        const t = (sp.textContent || "").trim();
        if (/^@[A-Za-z0-9_]{1,30}$/.test(t)) {
          quotedAuthorHandle = t.slice(1);
          break;
        }
      }
      if (idUrlRe) {
        for (const a of quoteContainer.querySelectorAll("a[href]")) {
          const m = (a.getAttribute("href") || "").match(idUrlRe);
          const qId = m?.[cardCfg.idRegexGroup || 1];
          const qAuthor = cardCfg.authorRegexGroup ? m?.[cardCfg.authorRegexGroup] : null;
          if (qId && qId !== id) {
            quotedUrl = cardCfg.canonicalUrlTemplate
              ? cardCfg.canonicalUrlTemplate.replace("{id}", qId).replace("{author}", qAuthor || "i/web")
              : new URL(a.getAttribute("href"), location.origin).href;
            if (!quotedAuthorHandle && qAuthor) quotedAuthorHandle = qAuthor;
            break;
          }
        }
      }
    }

    // 7. Media extraction (canvas_base64 vs stable URL list)
    const imageMode = cardCfg.imageMode || "canvas_base64";
    const mediaUrls = [];
    let hasAnimatedMedia = false;
    let coverImageBase64 = null;
    let coverImageUrl = null;

    if (imageMode === "url") {
      const mediaSel = cardCfg.mediaImgSelector || "img";
      const collectUrls = (root, checkQuote) => {
        for (const img of root.querySelectorAll(mediaSel)) {
          if (checkQuote && !outsideQuote(img)) continue;
          const norm = normalizeImageUrl(img.getAttribute("src"), cardCfg);
          if (norm && !mediaUrls.includes(norm)) mediaUrls.push(norm);
        }
        for (const vid of root.querySelectorAll("video[poster]")) {
          if (checkQuote && !outsideQuote(vid)) continue;
          const norm = normalizeImageUrl(vid.getAttribute("poster"), cardCfg);
          if (norm) {
            hasAnimatedMedia = true;
            if (!mediaUrls.includes(norm)) mediaUrls.push(norm);
          }
        }
      };
      collectUrls(cardEl, true);
      if (mediaUrls.length === 0 && quoteContainer) collectUrls(quoteContainer, false);
      if (mediaUrls.length > 0) coverImageUrl = mediaUrls[0];
    } else {
      const coverImgEl = cardCfg.coverImgSelector ? cardEl.querySelector(cardCfg.coverImgSelector) : null;
      coverImageBase64 = imgElementToDataUrl(coverImgEl, 960, 0.82);
      const rawSrc = coverImgEl?.getAttribute("src") || "";
      if (!coverImageBase64 && rawSrc.startsWith("http")) coverImageUrl = rawSrc;
    }

    // 8. Metrics
    const metricsCfg = cardCfg.metrics || {};
    const likeCount =
      readMetricFromCard(cardEl, metricsCfg.likes || cardCfg.likeCountSelector, quoteContainer) || 0;
    const repostCount = readMetricFromCard(cardEl, metricsCfg.reposts, quoteContainer) || 0;
    const replyCount = readMetricFromCard(cardEl, metricsCfg.replies, quoteContainer) || 0;

    // 9. Needs detail hydration? (X Articles / truncated Show More / RedNote modal)
    let isArticle = false;
    let needsHydration = false;
    if (Array.isArray(detailCfg.articleTriggerSelectors)) {
      isArticle = detailCfg.articleTriggerSelectors.some((sel) => {
        try {
          const hit = Array.from(cardEl.querySelectorAll(sel)).find(outsideQuote);
          return Boolean(hit);
        } catch {
          return false;
        }
      });
    }
    if (Array.isArray(detailCfg.triggerSelectors)) {
      needsHydration =
        isArticle ||
        detailCfg.triggerSelectors.some((sel) => {
          try {
            const hit = Array.from(cardEl.querySelectorAll(sel)).find(outsideQuote);
            return Boolean(hit);
          } catch {
            return false;
          }
        });
    }

    const activeCol = collectionOverride || detectActiveCollection(recipe);
    const collectionId = activeCol?.id || "bookmark";
    const collectionLabel = activeCol?.label || "Saved";

    // Build payload according to ingest.payloadFormat
    if (ingestCfg.payloadFormat === "x_posts") {
      return {
        _meta: { id, url: canonicalUrl, needsHydration, isArticle, textLen: rawText.length },
        payload: {
          id,
          url: canonicalUrl,
          text: rawText || title,
          authorHandle: authorHandle || "x",
          authorName: authorName || null,
          createdAt,
          collection: collectionId === "bookmark" ? "bookmark" : "like",
          likeCount,
          repostCount,
          replyCount,
          mediaUrls,
          hasAnimatedMedia,
          quotedUrl,
          quotedText,
          quotedAuthorHandle,
          isArticle,
          articleTitle: isArticle ? title : null,
          articleMarkdown: null,
        },
      };
    }

    // Generic NormalizedPluginItem payload (RedNote, future community capture plugins)
    const author = authorName || authorHandle || "";
    const authorLinkEl = cardCfg.authorUrlSelector ? cardEl.querySelector(cardCfg.authorUrlSelector) : null;
    const authorHref = authorLinkEl?.getAttribute("href") || "";
    const authorUrl = authorHref ? new URL(authorHref, location.origin).href : null;
    const identifier = author ? `${author}/${id.slice(0, 8)}` : `${envelope.sourceType}/${id.slice(0, 10)}`;

    const fields = [{ label: "Collection", value: collectionLabel }];
    if (author) {
      fields.push(authorUrl ? { label: "Author", value: author, url: authorUrl } : { label: "Author", value: author });
    }
    fields.push({ label: "Captured via", value: `${envelope.name} Capture` });

    const item = {
      sourceId: id,
      identifier,
      url: canonicalUrl,
      title,
      description: rawText || title,
      author: author || undefined,
      popularityScore: likeCount,
      savedAt: createdAt,
      rawContent: `# ${title}\n${rawText ? `\n${rawText}\n` : ""}`,
      contentFormat: "markdown",
      tags: [collectionLabel],
      fields,
      actions: [{ label: `Open on ${envelope.name}`, kind: "openURL", target: canonicalUrl }],
    };
    if (coverImageBase64) item.coverImageBase64 = coverImageBase64;
    else if (coverImageUrl) item.coverImageUrl = coverImageUrl;

    return {
      _meta: { id, url: canonicalUrl, needsHydration: detailCfg.mode === "modal" || needsHydration, isArticle },
      payload: item,
    };
  }

  function scanVisibleCards(envelope, collectionOverride = null) {
    const recipe = envelope?.recipe || {};
    const nodes = queryCards(recipe);
    const records = [];
    const seen = new Set();
    for (const node of nodes) {
      const rec = extractCardRecord(node, envelope, collectionOverride);
      if (rec && rec._meta?.id && !seen.has(rec._meta.id)) {
        seen.add(rec._meta.id);
        records.push(rec);
      }
    }
    return records;
  }

  // MARK: - Detail Extraction: Modal Mode (RedNote) & Navigate Mode (X Articles / Long Posts)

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
      const clone = descEl.cloneNode(true);
      if (detailCfg.tagSelector) {
        const localTagSelector = detailCfg.tagSelector
          .split(",")
          .map((s) => s.trim().replace(/^#detail-desc\s+/, ""))
          .filter(Boolean)
          .join(", ");
        if (localTagSelector) {
          for (const a of clone.querySelectorAll(localTagSelector)) a.remove();
        }
      }
      bodyText = normalizeText(clone.textContent || "");
    }
    return { bodyText, tags };
  }

  function extractModalDetailItem(envelope, collectionOverride = null, fallbackCard = null) {
    const recipe = envelope?.recipe || {};
    const detailCfg = recipe.detail || {};
    const cardCfg = recipe.card || {};

    const container = detailCfg.containerSelector ? document.querySelector(detailCfg.containerSelector) : null;
    if (!container) return null;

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
    if (!noteId && fallbackCard?.sourceId) noteId = fallbackCard.sourceId;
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

    const canonicalUrl = cardCfg.canonicalUrlTemplate
      ? cardCfg.canonicalUrlTemplate.replace("{id}", encodeURIComponent(noteId))
      : fallbackCard?.url || location.href;
    const activeCol = collectionOverride || detectActiveCollection(recipe);
    const collectionLabel =
      activeCol?.label || fallbackCard?.fields?.find((f) => f.label === "Collection")?.value || "Saved";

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
      const idx = slideParent
        ? parseInt(slideParent.getAttribute(detailCfg.galleryIndexAttr) || "0", 10)
        : indexedImgs.length;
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

    const allTags = Array.from(new Set([collectionLabel, ...tags].filter(Boolean)));
    const fields = [{ label: "Collection", value: collectionLabel }];
    if (author) {
      fields.push(authorUrl ? { label: "Author", value: author, url: authorUrl } : { label: "Author", value: author });
    }
    if (dateText) fields.push({ label: "Published", value: dateText });
    if (galleryImagesBase64.length > 0) fields.push({ label: "Images", value: String(galleryImagesBase64.length) });
    fields.push({ label: "Captured via", value: `${envelope.name} Capture` });

    const item = {
      sourceId: noteId,
      identifier: author ? `${author}/${noteId.slice(0, 8)}` : `${envelope.sourceType}/${noteId.slice(0, 10)}`,
      url: canonicalUrl,
      title,
      description: bodyText ? bodyText.replace(/\s+/g, " ").slice(0, 260) : title,
      author: author || undefined,
      popularityScore: fallbackCard?.popularityScore || 0,
      savedAt: new Date().toISOString(),
      rawContent: mdParts.join("\n\n"),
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

  async function hydrateCardViaInPageModal(noteId, envelope, collectionOverride) {
    const recipe = envelope?.recipe || {};
    const cardCfg = recipe.card || {};
    const detailCfg = recipe.detail || {};

    const riskBefore = detectRiskSignals(recipe);
    if (riskBefore.blocked || riskBefore.isLogin) return { ok: false, risk: riskBefore };

    const cardEl = cardCfg.idAttr
      ? document.querySelector(`${cardCfg.selector}[${cardCfg.idAttr}="${CSS.escape(noteId)}"]`)
      : null;
    if (!cardEl) return { ok: false, reason: "card_not_in_dom" };

    const fallbackRec = extractCardRecord(cardEl, envelope, collectionOverride);
    const fallbackCard = fallbackRec?.payload || null;
    cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
    await sleep(randomInt(350, 750));

    const clickTarget = (cardCfg.clickTargetSelector ? cardEl.querySelector(cardCfg.clickTargetSelector) : null) || cardEl;
    clickTarget.click();

    const deadline = Date.now() + 9000;
    let detailReady = false;
    while (Date.now() < deadline) {
      const riskDuring = detectRiskSignals(recipe);
      if (riskDuring.blocked || riskDuring.isLogin) return { ok: false, risk: riskDuring };
      const container = detailCfg.containerSelector ? document.querySelector(detailCfg.containerSelector) : null;
      const hasBody =
        container &&
        ((detailCfg.titleSelector && container.querySelector(detailCfg.titleSelector)) ||
          (detailCfg.descSelector && container.querySelector(detailCfg.descSelector)));
      if (hasBody) {
        await sleep(randomInt(900, 1500));
        detailReady = true;
        break;
      }
      await sleep(250);
    }

    const extracted = detailReady ? extractModalDetailItem(envelope, collectionOverride, fallbackCard) : null;
    const closeBtn = detailCfg.closeSelector ? document.querySelector(detailCfg.closeSelector) : null;
    if (closeBtn) closeBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    await sleep(randomInt(450, 850));

    return { ok: Boolean(extracted), item: extracted, risk: detectRiskSignals(recipe) };
  }

  async function extractNavigateDetailPage(envelope, seedRecord, collectionOverride) {
    const recipe = envelope?.recipe || {};
    const detailCfg = recipe.detail || {};
    const cardCfg = recipe.card || {};
    const ingestCfg = recipe.ingest || {};

    const deadline = Date.now() + 12000;
    let richRoot = null;
    let mainCardRec = null;

    while (Date.now() < deadline) {
      const risk = detectRiskSignals(recipe);
      if (risk.blocked || risk.isLogin) return { ok: false, risk };

      if (detailCfg.richBodySelector) {
        const candidate = document.querySelector(detailCfg.richBodySelector);
        if (candidate && (candidate.innerText || "").trim().length > 60) {
          richRoot = candidate;
          break;
        }
      }

      const cards = scanVisibleCards(envelope, collectionOverride);
      const matched = cards.find((c) => c._meta?.id === seedRecord?._meta?.id) || cards[0] || null;
      if (matched) {
        mainCardRec = matched;
        if (!seedRecord?._meta?.isArticle && matched._meta.textLen > (seedRecord?._meta?.textLen || 0)) {
          break;
        }
      }
      await sleep(400);
    }

    const riskAfter = detectRiskSignals(recipe);
    if (riskAfter.blocked || riskAfter.isLogin) return { ok: false, risk: riskAfter };

    if (ingestCfg.payloadFormat === "x_posts") {
      const base = { ...(seedRecord?.payload || {}), ...(mainCardRec?.payload || {}) };
      if (seedRecord?.payload?.id) base.id = seedRecord.payload.id;
      if (seedRecord?.payload?.url) base.url = seedRecord.payload.url;
      if (seedRecord?.payload?.collection) base.collection = seedRecord.payload.collection;

      if (richRoot) {
        const titleEl = detailCfg.titleSelector ? document.querySelector(detailCfg.titleSelector) : null;
        const artTitle = normalizeText(titleEl?.textContent) || base.articleTitle || null;
        const { markdown, images } = domToMarkdown(richRoot, cardCfg);
        if (markdown && markdown.length > 40) {
          base.isArticle = true;
          base.articleTitle = artTitle;
          base.articleMarkdown = artTitle && !markdown.startsWith("#") ? `# ${artTitle}\n\n${markdown}` : markdown;
          if (!base.text || base.text.length < 40) {
            base.text = artTitle || markdown.slice(0, 280);
          }
          base.mediaUrls = Array.from(new Set([...(images || []), ...(base.mediaUrls || [])]));
        }
      } else if (mainCardRec?.payload) {
        base.mediaUrls = Array.from(
          new Set([...(mainCardRec.payload.mediaUrls || []), ...(seedRecord?.payload?.mediaUrls || [])])
        );
      }

      const improved =
        Boolean(base.articleMarkdown) ||
        (base.text || "").length > (seedRecord?.payload?.text || "").length;
      return { ok: improved, item: base, risk: riskAfter };
    }

    // Generic navigate detail for non-X plugins
    if (richRoot) {
      const titleEl = detailCfg.titleSelector ? document.querySelector(detailCfg.titleSelector) : null;
      const artTitle = normalizeText(titleEl?.textContent) || seedRecord?.payload?.title || "";
      const { markdown } = domToMarkdown(richRoot, cardCfg);
      if (markdown) {
        return {
          ok: true,
          item: {
            ...(seedRecord?.payload || {}),
            title: artTitle || seedRecord?.payload?.title,
            rawContent: artTitle && !markdown.startsWith("#") ? `# ${artTitle}\n\n${markdown}` : markdown,
          },
          risk: riskAfter,
        };
      }
    }
    return { ok: false, risk: riskAfter };
  }

  // MARK: - On-Demand RPC Message Handlers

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
        const cards = queryCards(recipe);
        const activeCol = detectActiveCollection(recipe);
        const isEmptyState = cards.length === 0 && detectEmptyState(recipe, msg.collection || activeCol);
        sendResponse({
          ok: true,
          href: location.href,
          pathname: location.pathname,
          visibilityState: document.visibilityState,
          userId,
          cardCount: cards.length,
          activeCollection: activeCol?.id || null,
          isEmptyState,
          risk,
        });
        return;
      }

      if (msg.type === "SOTTLE_RECIPE_CLICK_TAB") {
        const res = clickCollectionTab(msg.collection);
        sendResponse({ ok: true, ...res });
        return;
      }

      if (msg.type === "SOTTLE_RECIPE_SCAN_CARDS") {
        const risk = detectRiskSignals(recipe);
        if (risk.blocked || risk.isLogin) {
          sendResponse({ ok: false, risk, records: [] });
          return;
        }
        const records = scanVisibleCards(envelope, msg.collection || null);
        const isEmptyState = records.length === 0 && detectEmptyState(recipe, msg.collection || null);
        sendResponse({
          ok: true,
          risk,
          records,
          isEmptyState,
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

      if (msg.type === "SOTTLE_RECIPE_EXTRACT_PAGE_DETAIL") {
        const res = await extractNavigateDetailPage(envelope, msg.seedRecord, msg.collection || null);
        sendResponse(res);
        return;
      }

      sendResponse({ ok: false, error: "unknown_recipe_message" });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || "recipe_engine_error" });
    });

    return true;
  });

  loadActiveRecipe();
})();
