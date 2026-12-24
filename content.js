(() => {
  const EXT_VERSION = (() => {
    try {
      return chrome?.runtime?.getManifest?.().version || "0.8.0";
    } catch {
      return "0.8.0";
    }
  })();

  function isContextAlive() {
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  // Allow seamless hot re-injection if extension was reloaded on an already-open X tab
  if (
    window.__sottleXSyncLoaded === EXT_VERSION &&
    typeof window.__sottleXSyncAlive === "function" &&
    window.__sottleXSyncAlive()
  ) {
    return;
  }
  if (typeof window.__sottleXSyncCleanup === "function") {
    try {
      window.__sottleXSyncCleanup();
    } catch {
      // Ignore cleanup errors from dead contexts
    }
  }

  window.__sottleXSyncLoaded = EXT_VERSION;
  window.__sottleXSyncAlive = isContextAlive;

  let settings = {
    autoCaptureEnabled: true,
    autoSyncPagesEnabled: true,
    showPageToast: true,
  };

  function safeSendMessage(payload, callback) {
    if (!isContextAlive()) {
      teardown();
      if (callback) callback(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(payload, (res) => {
        if (!isContextAlive() || chrome.runtime.lastError) {
          if (callback) callback(null);
          return;
        }
        if (callback) callback(res);
      });
    } catch {
      teardown();
      if (callback) callback(null);
    }
  }

  function loadSettings() {
    if (!isContextAlive()) return;
    try {
      chrome.storage.local.get(
        { autoCaptureEnabled: true, autoSyncPagesEnabled: true, showPageToast: true },
        (res) => {
          if (isContextAlive() && res) settings = res;
        }
      );
    } catch {
      // Context invalidated
    }
  }

  loadSettings();

  function onStorageChanged(changes, area) {
    if (area !== "local") return;
    if (changes.autoCaptureEnabled) settings.autoCaptureEnabled = changes.autoCaptureEnabled.newValue;
    if (changes.autoSyncPagesEnabled) settings.autoSyncPagesEnabled = changes.autoSyncPagesEnabled.newValue;
    if (changes.showPageToast) settings.showPageToast = changes.showPageToast.newValue;
    if (changes.sottleToken && changes.sottleToken.newValue && detectPageCollection()) {
      // Token was just pasted/updated -> immediately retry passive sync on /bookmarks or /likes
      syncedPassiveKeys.clear();
      authWarningShownOnKey = "";
      triggerPassiveScanNow();
    }
  }

  try {
    chrome.storage.onChanged.addListener(onStorageChanged);
  } catch {
    // Ignore
  }

  const TWEET_CARD_SELECTOR = 'article[data-testid="tweet"], [role="article"][data-href*="/status/"]';

  function queryTweetCards(root = document) {
    const raw = Array.from(root.querySelectorAll(TWEET_CARD_SELECTOR));
    if (raw.length <= 1) return raw;
    // Exclude nested quoted-tweet cards so each top-level feed entry is parsed once
    return raw.filter((el) => {
      const parentCard = el.parentElement?.closest(TWEET_CARD_SELECTOR);
      return !parentCard;
    });
  }

  function firstTweetCard(root = document) {
    return queryTweetCards(root)[0] || null;
  }

  function closestTweetCard(el) {
    return el?.closest ? el.closest(TWEET_CARD_SELECTOR) : null;
  }

  function snowflakeToISO(idStr) {
    try {
      if (!/^\d{15,22}$/.test(String(idStr || ""))) return null;
      const ms = Number((BigInt(idStr) >> 22n) + 1288834974657n);
      if (Number.isFinite(ms) && ms > 1288834974657 && ms < 4102444800000) {
        return new Date(ms).toISOString();
      }
    } catch {
      // Ignore invalid snowflake
    }
    return null;
  }

  function classifyTabLabel(rawText, href = "") {
    const text = String(rawText || "").trim().toLowerCase();
    const link = String(href || "").toLowerCase();
    if (
      link.includes("/bookmarks") ||
      text.includes("bookmark") ||
      text.includes("书签") ||
      text.includes("書籤") ||
      text.includes("ブックマーク") ||
      text.includes("북마크")
    ) {
      return "bookmark";
    }
    if (
      link.includes("/likes") ||
      text === "likes" ||
      text.includes("like") ||
      text.includes("喜欢") ||
      text.includes("喜歡") ||
      text.includes("点赞") ||
      text.includes("いいね") ||
      text.includes("마음에 들어요")
    ) {
      return "like";
    }
    if (
      link.includes("/videos") ||
      link.includes("/articles") ||
      text.includes("video") ||
      text.includes("视频") ||
      text.includes("影片") ||
      text.includes("動画") ||
      text.includes("article") ||
      text.includes("文章") ||
      text.includes("記事")
    ) {
      return "history_other";
    }
    return null;
  }

  function detectActiveHistoryTab() {
    const candidates = [
      ...document.querySelectorAll('main [role="tab"][aria-selected="true"]'),
      ...document.querySelectorAll('[role="tab"][aria-selected="true"]'),
      ...document.querySelectorAll('main [aria-current="page"]'),
      ...document.querySelectorAll('main button[aria-pressed="true"]'),
    ];
    for (const el of candidates) {
      const href = el.getAttribute("href") || el.closest("a")?.getAttribute("href") || "";
      const kind = classifyTabLabel(el.textContent, href);
      if (kind) return kind;
    }

    // Fallback: inspect visible tweet action buttons on /i/history
    const articles = queryTweetCards().slice(0, 8);
    if (articles.length > 0) {
      let bookmarked = 0;
      let liked = 0;
      for (const art of articles) {
        if (art.querySelector('[data-testid="removeBookmark"]')) bookmarked += 1;
        if (art.querySelector('[data-testid="unlike"]')) liked += 1;
      }
      if (bookmarked >= Math.ceil(articles.length * 0.5) && bookmarked >= liked) return "bookmark";
      if (liked >= Math.ceil(articles.length * 0.5)) return "like";
    }
    return null;
  }

  function isHistoryPage() {
    return window.location.pathname.toLowerCase().startsWith("/i/history");
  }

  function detectPageCollection() {
    const p = window.location.pathname.toLowerCase();
    if (p.includes("/bookmarks")) return "bookmark";
    if (p.includes("/likes")) return "like";
    if (p.startsWith("/i/history")) {
      const tabKind = detectActiveHistoryTab();
      if (tabKind === "bookmark" || tabKind === "like") return tabKind;
    }
    return null;
  }

  function parseCompactCount(raw) {
    if (!raw) return 0;
    const s = raw.trim().replace(/,/g, "").toUpperCase();
    const match = s.match(/^([\d.]+)\s*([KMB])?$/);
    if (!match) return 0;
    const num = parseFloat(match[1]);
    if (Number.isNaN(num)) return 0;
    const unit = match[2];
    if (unit === "K") return Math.round(num * 1000);
    if (unit === "M") return Math.round(num * 1_000_000);
    if (unit === "B") return Math.round(num * 1_000_000_000);
    return Math.round(num);
  }

  function readMetric(article, testId) {
    const btn = article.querySelector(`[data-testid="${testId}"]`);
    if (!btn) return 0;
    const label = btn.getAttribute("aria-label") || btn.textContent || "";
    const numMatch = label.match(/([\d.,]+\s*[KMBkmb]?)/);
    return numMatch ? parseCompactCount(numMatch[1]) : 0;
  }

  function isTranslationWrapper(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.hasAttribute("data-immersive-translate-translation-element-mark")) return true;
    if (el.hasAttribute("data-translation-wrapper")) return true;
    const cls = typeof el.className === "string" ? el.className : "";
    if (
      cls.includes("immersive-translate-target") ||
      cls.includes("kiss-translator-wrapper")
    ) {
      return true;
    }
    return false;
  }

  function extractInlineMarkdown(node) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || "";
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node;
    if (isTranslationWrapper(el)) return "";
    const tag = el.tagName;
    if (tag === "BR") return "\n";
    if (tag === "IMG") {
      const alt = el.getAttribute("alt");
      if (alt && el.getAttribute("src")?.includes("/emoji/")) return alt;
      return "";
    }
    if (tag === "CODE") {
      const inner = (el.textContent || "").replace(/`/g, "\\`");
      return inner ? `\`${inner}\`` : "";
    }
    if (tag === "A") {
      const href = el.getAttribute("href") || "";
      let inner = "";
      for (const child of el.childNodes) inner += extractInlineMarkdown(child);
      const label = inner.trim();
      if (!label) return "";
      if (href && (href.startsWith("http://") || href.startsWith("https://"))) {
        if (label === href) return href;
        return `[${label}](${href})`;
      }
      if (href && href.startsWith("/")) {
        return `[${label}](https://x.com${href})`;
      }
      return label;
    }

    let inner = "";
    for (const child of el.childNodes) inner += extractInlineMarkdown(child);
    if (!inner) return "";

    const fw = el.style?.fontWeight || "";
    const fs = el.style?.fontStyle || "";
    if (tag === "STRONG" || tag === "B" || fw === "bold" || Number(fw) >= 600) {
      const trimmed = inner.trim();
      return trimmed ? `**${trimmed}**` : inner;
    }
    if (tag === "EM" || tag === "I" || fs === "italic") {
      const trimmed = inner.trim();
      return trimmed ? `*${trimmed}*` : inner;
    }
    return inner;
  }

  function extractCodeBlockMarkdown(el) {
    // X Article markdown code blocks often include a header bar with language + "Copy" button
    const pre = el.tagName === "PRE" ? el : el.querySelector("pre, code");
    const codeText = (pre ? pre.textContent : el.textContent || "").replace(/\r\n/g, "\n").trimEnd();
    if (!codeText.trim()) return "";
    let lang = "";
    if (el.tagName !== "PRE") {
      for (const span of el.querySelectorAll("span")) {
        if (pre && pre.contains(span)) continue;
        const t = (span.textContent || "").trim().toLowerCase();
        if (t && t !== "copy" && t !== "copied" && /^[a-z0-9_+#.-]{1,18}$/.test(t)) {
          lang = t;
          break;
        }
      }
    }
    return `\`\`\`${lang}\n${codeText}\n\`\`\``;
  }

  function extractArticleMarkdown(richRoot, collectedMediaUrls = []) {
    if (!richRoot) return "";
    const blocks = [];
    const seenImages = new Set();

    const pushMedia = (src) => {
      if (!isValidMediaUrl(src)) return null;
      const upgraded = upgradeImageUrl(src);
      if (!collectedMediaUrls.includes(upgraded)) {
        collectedMediaUrls.push(upgraded);
      }
      return upgraded;
    };

    const classStr = (el) => (typeof el.className === "string" ? el.className : "");

    const isBlockElement = (el) => {
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
      const tag = el.tagName;
      if (["H1", "H2", "H3", "H4", "H5", "H6", "P", "PRE", "BLOCKQUOTE", "UL", "OL", "LI", "HR", "FIGURE"].includes(tag)) {
        return true;
      }
      if (el.getAttribute("data-testid") === "markdown-code-block") return true;
      if (el.getAttribute("data-block") === "true") return true;
      const cls = classStr(el);
      if (
        cls.includes("longform-") ||
        cls.includes("public-DraftStyleDefault-block") ||
        cls.includes("DraftEditor-")
      ) {
        return true;
      }
      return false;
    };

    const walk = (node, listContext = null) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const t = (node.textContent || "").trim();
        if (t) blocks.push(t);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (isTranslationWrapper(el)) return;

      const tag = el.tagName;
      const cls = classStr(el);
      const testId = el.getAttribute("data-testid") || "";

      if (tag === "HR") {
        blocks.push("---");
        return;
      }

      if (tag === "PRE" || testId === "markdown-code-block") {
        const fenced = extractCodeBlockMarkdown(el);
        if (fenced) blocks.push(fenced);
        return;
      }

      if (tag === "IMG") {
        const src = pushMedia(el.getAttribute("src"));
        if (src && !seenImages.has(src)) {
          seenImages.add(src);
          const alt = (el.getAttribute("alt") || "Image").replace(/[\[\]]/g, "").trim() || "Image";
          blocks.push(`![${alt}](${src})`);
        }
        return;
      }

      if (tag === "H1" || cls.includes("header-one")) {
        const t = extractInlineMarkdown(el).replace(/\s+/g, " ").trim();
        if (t) blocks.push(`# ${t}`);
        return;
      }
      if (tag === "H2" || cls.includes("header-two")) {
        const t = extractInlineMarkdown(el).replace(/\s+/g, " ").trim();
        if (t) blocks.push(`## ${t}`);
        return;
      }
      if (tag === "H3" || tag === "H4" || cls.includes("header-three")) {
        const t = extractInlineMarkdown(el).replace(/\s+/g, " ").trim();
        if (t) blocks.push(`### ${t}`);
        return;
      }

      if (tag === "BLOCKQUOTE" || cls.includes("longform-blockquote")) {
        const t = extractInlineMarkdown(el).trim();
        if (t) {
          blocks.push(
            t
              .split("\n")
              .map((line) => `> ${line}`)
              .join("\n")
          );
        }
        return;
      }

      if (tag === "UL" || tag === "OL") {
        const items = [];
        let idx = 1;
        for (const child of el.children) {
          if (child.tagName === "LI") {
            const t = extractInlineMarkdown(child).replace(/\s+/g, " ").trim();
            if (t) {
              items.push(tag === "OL" ? `${idx}. ${t}` : `- ${t}`);
              idx += 1;
            }
          }
        }
        if (items.length > 0) blocks.push(items.join("\n"));
        return;
      }

      if (tag === "LI" || cls.includes("unordered-list-item")) {
        const t = extractInlineMarkdown(el).replace(/\s+/g, " ").trim();
        if (t) blocks.push(`- ${t}`);
        return;
      }
      if (cls.includes("ordered-list-item")) {
        const t = extractInlineMarkdown(el).replace(/\s+/g, " ").trim();
        if (t) blocks.push(`1. ${t}`);
        return;
      }

      if (tag === "FIGURE") {
        const imgs = el.querySelectorAll("img");
        for (const img of imgs) walk(img);
        const cap = el.querySelector("figcaption");
        if (cap) {
          const capText = extractInlineMarkdown(cap).trim();
          if (capText) blocks.push(`_${capText}_`);
        }
        return;
      }

      // Check if this container holds nested block elements or images; if so recurse, else extract as leaf paragraph
      const hasNestedStructure = Array.from(el.children).some(
        (c) =>
          isBlockElement(c) ||
          c.tagName === "IMG" ||
          Boolean(
            c.querySelector(
              'h1, h2, h3, h4, pre, blockquote, ul, ol, hr, figure, img, [data-block="true"], [data-testid="markdown-code-block"]'
            )
          )
      );

      if (hasNestedStructure) {
        for (const child of el.childNodes) {
          walk(child, listContext);
        }
        return;
      }

      const paragraph = extractInlineMarkdown(el)
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (paragraph) {
        blocks.push(paragraph);
      }
    };

    walk(richRoot);

    // Deduplicate consecutive identical blocks (Draft.js wrapper spans can occasionally echo)
    const deduped = [];
    for (const b of blocks) {
      const clean = b.trim();
      if (!clean) continue;
      if (deduped.length > 0 && deduped[deduped.length - 1] === clean) continue;
      deduped.push(clean);
    }
    return deduped.join("\n\n").trim();
  }

  function extractArticleInfo(article, quoteContainer, mainTextNode, mediaUrls) {
    const insideQuote = (node) => Boolean(quoteContainer && node && quoteContainer.contains(node));
    const queryOutsideQuote = (root, selector) => {
      for (const node of root.querySelectorAll(selector)) {
        if (!insideQuote(node)) return node;
      }
      return null;
    };

    const isPrimaryDetailArticle =
      /^\/[^/]+\/(?:status|article)\/\d+/.test(window.location.pathname) &&
      (!article || article === firstTweetCard());

    const scopeRoot = article || document.querySelector("main") || document.body;
    const readView =
      queryOutsideQuote(scopeRoot, '[data-testid="twitterArticleReadView"]') ||
      (isPrimaryDetailArticle ? document.querySelector('main [data-testid="twitterArticleReadView"]') : null);

    const richView =
      queryOutsideQuote(scopeRoot, '[data-testid="twitterArticleRichTextView"]') ||
      queryOutsideQuote(scopeRoot, '[data-testid="longformRichTextComponent"]') ||
      (isPrimaryDetailArticle
        ? document.querySelector(
            'main [data-testid="twitterArticleRichTextView"], main [data-testid="longformRichTextComponent"]'
          )
        : null);

    const titleEl =
      queryOutsideQuote(scopeRoot, '[data-testid="twitter-article-title"]') ||
      (readView ? readView.querySelector("h1") : null) ||
      (isPrimaryDetailArticle ? document.querySelector('main [data-testid="twitter-article-title"]') : null);

    const coverImg =
      queryOutsideQuote(scopeRoot, '[data-testid="article-cover-image"] img') ||
      (isPrimaryDetailArticle ? document.querySelector('main [data-testid="article-cover-image"] img') : null);

    const articleLink =
      queryOutsideQuote(scopeRoot, 'a[href*="/article/"], a[href*="/i/articles/"]');

    const anyArticleTestId =
      queryOutsideQuote(scopeRoot, '[data-testid*="Article"], [data-testid*="article"]');

    const explicitArticle = Boolean(
      readView || richView || titleEl || coverImg || articleLink || anyArticleTestId
    );

    // Heuristic for X timeline Article preview cards when data-testid changes:
    // No tweetText, no quoted tweet, no regular tweetPhoto/video, yet card/link block holds title text.
    const cardWrapper = !explicitArticle && article ? queryOutsideQuote(article, '[data-testid="card.wrapper"]') : null;
    const hasTweetPhotoOrVideo = Boolean(
      article &&
        (queryOutsideQuote(article, '[data-testid="tweetPhoto"]') || queryOutsideQuote(article, "video"))
    );

    let articleTitle = titleEl ? extractTweetText(titleEl).replace(/\s+/g, " ").trim() : "";
    let articlePreviewText = "";
    let isArticle = explicitArticle;

    if (coverImg) {
      const src = coverImg.getAttribute("src");
      if (isValidMediaUrl(src)) {
        const upgraded = upgradeImageUrl(src);
        if (!mediaUrls.includes(upgraded)) mediaUrls.unshift(upgraded);
      }
    }

    // Extract full rich-text Markdown if currently rendered (detail page)
    let articleMarkdown = "";
    if (richView) {
      articleMarkdown = extractArticleMarkdown(richView, mediaUrls);
    } else if (readView && isPrimaryDetailArticle) {
      // Fallback if X changed richView testid on detail page: clone readView minus title/cover
      const clone = readView.cloneNode(true);
      clone.querySelectorAll('[data-testid="twitter-article-title"], [data-testid="article-cover-image"]').forEach((n) => n.remove());
      const fallbackMd = extractArticleMarkdown(clone, mediaUrls);
      if (fallbackMd.length >= 160) {
        articleMarkdown = fallbackMd;
      }
    }

    // On timeline/bookmark preview cards, extract title + snippet + cover image cleanly
    if (!articleMarkdown && (explicitArticle || (!mainTextNode && !quoteContainer && !hasTweetPhotoOrVideo))) {
      const previewContainer = readView || anyArticleTestId || cardWrapper || article;
      if (previewContainer) {
        // Also collect any non-avatar image inside the article card
        for (const img of previewContainer.querySelectorAll("img")) {
          if (insideQuote(img)) continue;
          const src = img.getAttribute("src");
          if (isValidMediaUrl(src)) {
            const upgraded = upgradeImageUrl(src);
            if (!mediaUrls.includes(upgraded)) mediaUrls.push(upgraded);
          }
        }

        // Gather meaningful text segments from the preview card (skip User-Name, timestamps, metrics, "Article" badge)
        const skipBadges = new Set(["article", "文章", "記事", "read", "show more", "显示更多"]);
        const textCandidates = [];
        for (const el of previewContainer.querySelectorAll("h1, h2, h3, span, div[dir='auto']")) {
          if (insideQuote(el)) continue;
          if (el.closest('[data-testid="User-Name"], [role="group"], [data-testid="caret"]')) continue;
          if (el.querySelector("span, div[dir='auto'], h1, h2, h3")) continue;
          const raw = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (!raw || raw.length < 3) continue;
          const lower = raw.toLowerCase();
          if (skipBadges.has(lower)) {
            if (lower === "article" || lower === "文章" || lower === "記事") {
              isArticle = true;
            }
            continue;
          }
          if (/^@[\w.]+$/.test(raw) || /^[\d.,]+[KMBkmb]?$/.test(raw)) continue;
          if (!textCandidates.includes(raw)) textCandidates.push(raw);
        }

        // If a tweet with empty tweetText & no photo/video has card text without an external domain link, treat as X Article
        if (!isArticle && !mainTextNode && !quoteContainer && !hasTweetPhotoOrVideo && textCandidates.length > 0) {
          const hasExternalLink = Array.from(previewContainer.querySelectorAll("a[href]")).some((a) => {
            const h = a.getAttribute("href") || "";
            return h.startsWith("https://t.co/") || (h.startsWith("http") && !h.includes("x.com/") && !h.includes("twitter.com/"));
          });
          if (!hasExternalLink) {
            isArticle = true;
          }
        }

        if (isArticle) {
          if (!articleTitle && textCandidates.length > 0) {
            articleTitle = textCandidates[0];
          }
          const rest = textCandidates.filter((t) => t !== articleTitle);
          if (rest.length > 0) {
            articlePreviewText = rest.join("\n\n");
          }
        }
      }
    }

    if (!isArticle && article) {
      const xdsArticleCard = article.querySelector('[class*="group/article-card"]');
      if (xdsArticleCard && (!quoteContainer || !quoteContainer.contains(xdsArticleCard))) {
        isArticle = true;
        xdsArticleCard.querySelectorAll("img").forEach((img) => {
          const src = img.getAttribute("src");
          if (isValidMediaUrl(src)) {
            const upgraded = upgradeImageUrl(src);
            if (!mediaUrls.includes(upgraded)) mediaUrls.push(upgraded);
          }
        });
        const lines = (xdsArticleCard.innerText || "")
          .split(/\n+/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 2 && s.toLowerCase() !== "article" && s.toLowerCase() !== "x article");
        if (lines.length > 0) {
          articleTitle = lines[0];
          if (lines.length > 1) {
            articlePreviewText = lines.slice(1).join("\n\n");
          }
        }
      }
    }

    return {
      isArticle,
      articleTitle: articleTitle || null,
      articleMarkdown: articleMarkdown || null,
      articlePreviewText,
    };
  }

  function extractTweetText(node) {
    if (!node) return "";
    let out = "";
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.textContent || "";
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child;
        if (isTranslationWrapper(el)) continue;
        if (el.tagName === "IMG" && el.getAttribute("alt")) {
          out += el.getAttribute("alt");
        } else if (el.tagName === "BR") {
          out += "\n";
        } else {
          out += extractTweetText(el);
        }
      }
    }
    return out;
  }

  function isValidMediaUrl(src) {
    if (!src) return false;
    if (src.startsWith("blob:") || src.startsWith("data:")) return false;
    if (!src.startsWith("http://") && !src.startsWith("https://")) return false;
    if (src.includes("profile_images") || src.includes("/emoji/")) return false;
    return true;
  }

  function upgradeImageUrl(src) {
    try {
      const u = new URL(src);
      if (u.hostname === "pbs.twimg.com" && u.pathname.startsWith("/media/")) {
        u.searchParams.set("name", "large");
        return u.toString();
      }
    } catch {
      // Keep original
    }
    return src;
  }

  function isPromotedArticle(article) {
    // Organic posts in feeds always have a <time datetime> (legacy) or [id$="-time"] (XDS) permalink; never filter those as ads.
    // Note: [data-testid="placementTracking"] wraps organic videos & follow buttons on X, so DO NOT reject by it.
    const hasTime = Boolean(article.querySelector('time[datetime], [id$="-time"]'));
    if (hasTime) return false;
    const onDetailPage = /^\/[^/]+\/status\/\d+/.test(window.location.pathname);
    if (onDetailPage) return false;

    const spans = article.querySelectorAll("span");
    for (const s of spans) {
      if (s.closest('[data-testid="tweetText"], [id$="-text"]')) continue;
      const t = (s.textContent || "").trim();
      if (t === "Ad" || t === "Promoted" || t === "推广" || t === "广告") {
        return true;
      }
    }
    return false;
  }

  function findQuoteContainer(article, primaryUserNameBox) {
    // XDS nested quoted tweet card
    const nestedXds = article.querySelector('[role="article"][data-href*="/status/"]');
    if (nestedXds && nestedXds !== article) {
      return nestedXds;
    }
    const userBoxes = Array.from(article.querySelectorAll('[data-testid="User-Name"]'));
    for (const box of userBoxes) {
      if (box === primaryUserNameBox) continue;
      const container = box.closest('div[role="link"], div[tabindex="0"]');
      if (container && container !== article) {
        return container;
      }
    }
    return null;
  }

  function extractHandleFromUserBox(userNameBox) {
    if (!userNameBox) return null;
    for (const span of userNameBox.querySelectorAll("span")) {
      const t = (span.textContent || "").trim();
      if (/^@[A-Za-z0-9_]{1,30}$/.test(t)) {
        return t.slice(1);
      }
    }
    return null;
  }

  function parseArticle(article, collection) {
    if (isPromotedArticle(article)) return null;

    const primaryUserNameBox =
      article.querySelector('[data-testid="User-Name"]') ||
      article.querySelector('[id$="-author"]');
    const quoteContainer = findQuoteContainer(article, primaryUserNameBox);

    // Prefer <time datetime> outside the quoted tweet container
    const timeEls = Array.from(article.querySelectorAll("time[datetime]"));
    const timeEl = timeEls.find((t) => !quoteContainer || !quoteContainer.contains(t)) || timeEls[0];

    let authorHandle = null;
    let id = null;

    // 1. XDS direct data-href on the card container (`data-href="/author/status/12345"`)
    const cardDataHref = article.getAttribute("data-href") || "";
    if (cardDataHref) {
      const cardMatch = cardDataHref.match(/^\/([^/]+)\/status\/(\d+)/);
      if (cardMatch) {
        authorHandle = cardMatch[1];
        id = cardMatch[2];
      }
    }

    // 2. Legacy or anchor fallback
    if (!id || !authorHandle) {
      let statusAnchor =
        timeEl?.closest("a[href*='/status/']") ||
        article.querySelector('a[id$="-time"][href*="/status/"]');
      if (!statusAnchor) {
        statusAnchor = Array.from(article.querySelectorAll("a[href*='/status/']")).find((a) => {
          if (quoteContainer && quoteContainer.contains(a)) return false;
          try {
            return /^\/[^/]+\/status\/\d+$/.test(new URL(a.href, window.location.origin).pathname);
          } catch {
            return false;
          }
        });
      }

      if (statusAnchor) {
        try {
          const urlObj = new URL(statusAnchor.href, window.location.origin);
          const match = urlObj.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
          if (match) {
            authorHandle = match[1];
            id = match[2];
          }
        } catch {
          // Ignore malformed href
        }
      }
    }

    // Fallback on focused tweet detail pages where the primary tweet may omit a link around <time>
    if (!id) {
      const pageMatch = window.location.pathname.match(/^\/([^/]+)\/(?:status|article)\/(\d+)/);
      if (pageMatch && article === firstTweetCard()) {
        authorHandle = pageMatch[1];
        id = pageMatch[2];
      }
    }

    if (!id || !authorHandle) return null;

    const url = `https://x.com/${authorHandle}/status/${id}`;
    const createdAt =
      timeEl?.getAttribute("datetime") ||
      snowflakeToISO(id) ||
      new Date().toISOString();

    let authorName = null;
    if (primaryUserNameBox) {
      const nameCandidate = primaryUserNameBox.querySelector("a span span, a div, a span");
      if (nameCandidate && nameCandidate.textContent) {
        const cleaned = nameCandidate.textContent.trim();
        if (cleaned && !cleaned.startsWith("@")) {
          authorName = cleaned;
        }
      }
    }

    // Separate main tweet text from quoted tweet text (supports both legacy [data-testid="tweetText"] and XDS [id$="-text"])
    const allTextNodes = Array.from(article.querySelectorAll('[data-testid="tweetText"], [id$="-text"]'));
    const mainTextNode = allTextNodes.find((n) => !quoteContainer || !quoteContainer.contains(n));
    const quotedTextNode = quoteContainer
      ? quoteContainer.querySelector('[data-testid="tweetText"], [id$="-text"]')
      : null;

    const text = mainTextNode ? extractTweetText(mainTextNode).trim() : "";
    const quotedText = quotedTextNode ? extractTweetText(quotedTextNode).trim() : null;

    let quotedUrl = null;
    let quotedAuthorHandle = null;
    if (quoteContainer) {
      const qUserBox = quoteContainer.querySelector('[data-testid="User-Name"]');
      quotedAuthorHandle = extractHandleFromUserBox(qUserBox);
      for (const a of quoteContainer.querySelectorAll("a[href*='/status/']")) {
        try {
          const qMatch = new URL(a.href, window.location.origin).pathname.match(/^\/([^/]+)\/status\/(\d+)/);
          if (qMatch && qMatch[2] !== id) {
            quotedUrl = `https://x.com/${qMatch[1]}/status/${qMatch[2]}`;
            if (!quotedAuthorHandle) quotedAuthorHandle = qMatch[1];
            break;
          }
        } catch {
          // Ignore
        }
      }
    }
    if (!quotedUrl) {
      for (const a of article.querySelectorAll("a[href*='/status/']")) {
        try {
          const qMatch = new URL(a.href, window.location.origin).pathname.match(/^\/([^/]+)\/status\/(\d+)/);
          if (qMatch && qMatch[2] !== id) {
            quotedUrl = `https://x.com/${qMatch[1]}/status/${qMatch[2]}`;
            if (!quotedAuthorHandle) quotedAuthorHandle = qMatch[1];
            break;
          }
        } catch {
          // Ignore
        }
      }
    }

    const mediaUrls = [];
    let hasAnimatedMedia = false;

    const collectMedia = (root) => {
      root.querySelectorAll(
        '[data-testid="tweetPhoto"] img, img[src*="pbs.twimg.com/media/"], img[src*="pbs.twimg.com/ext_tw_video_thumb/"], img[src*="pbs.twimg.com/amplify_video_thumb/"], img[src*="pbs.twimg.com/card_img/"]'
      ).forEach((img) => {
        if (quoteContainer && root === article && quoteContainer.contains(img)) return;
        const src = img.getAttribute("src");
        if (isValidMediaUrl(src)) {
          const upgraded = upgradeImageUrl(src);
          if (!mediaUrls.includes(upgraded)) mediaUrls.push(upgraded);
        }
      });

      root.querySelectorAll("video[poster]").forEach((video) => {
        if (quoteContainer && root === article && quoteContainer.contains(video)) return;
        const poster = video.getAttribute("poster");
        if (isValidMediaUrl(poster)) {
          hasAnimatedMedia = true;
          if (!mediaUrls.includes(poster)) mediaUrls.push(poster);
        }
      });
    };

    collectMedia(article);

    // If own tweet has no media, fall back to quoted media or link card preview
    if (mediaUrls.length === 0 && quoteContainer) {
      collectMedia(quoteContainer);
    }
    if (mediaUrls.length === 0) {
      const cardImg = article.querySelector('[data-testid="card.wrapper"] img');
      const src = cardImg?.getAttribute("src");
      if (isValidMediaUrl(src)) {
        mediaUrls.push(src);
      }
    }

    const likeCount = readMetric(article, "like") || readMetric(article, "unlike");
    const repostCount = readMetric(article, "retweet") || readMetric(article, "unretweet");
    const replyCount = readMetric(article, "reply");

    const inferredCollection =
      collection ||
      (article.querySelector('[data-testid="removeBookmark"]') ? "bookmark" : "like");

    const articleInfo = extractArticleInfo(article, quoteContainer, mainTextNode, mediaUrls);
    const showMoreEl = Array.from(
      article.querySelectorAll('[data-testid="tweet-text-show-more-link"]')
    ).find((el) => !quoteContainer || !quoteContainer.contains(el));
    const isTruncated = Boolean(showMoreEl);
    const resolvedText =
      text ||
      (articleInfo.articlePreviewText || "") ||
      (articleInfo.articleTitle || "");

    return {
      id,
      url,
      text: resolvedText,
      authorHandle,
      authorName,
      createdAt,
      collection: inferredCollection,
      likeCount,
      repostCount,
      replyCount,
      mediaUrls,
      hasAnimatedMedia,
      quotedUrl,
      quotedText: quotedText || null,
      quotedAuthorHandle: quotedAuthorHandle || null,
      isArticle: articleInfo.isArticle || false,
      articleTitle: articleInfo.articleTitle,
      articleMarkdown: articleInfo.articleMarkdown,
      isTruncated,
      needsFullFetch: Boolean((articleInfo.isArticle && !articleInfo.articleMarkdown) || isTruncated),
    };
  }

  function parseCurrentArticlePage(collection = null) {
    const pageMatch = window.location.pathname.match(/^\/([^/]+)\/(?:status|article)\/(\d+)/);
    if (!pageMatch) return null;
    const authorHandle = pageMatch[1];
    const id = pageMatch[2];

    const allArticles = queryTweetCards();
    let matchedIndex = -1;
    let parsedPrimary = null;

    // 1. Exact ID match across all rendered tweet articles (handles threads/replies where focused tweet isn't index 0)
    for (let i = 0; i < allArticles.length; i += 1) {
      const p = parseArticle(allArticles[i], collection);
      if (p && p.id === id) {
        matchedIndex = i;
        parsedPrimary = p;
        break;
      }
    }
    // 2. Fallback: first article on a detail page if permalink wasn't wrapped in <a>
    if (!parsedPrimary && allArticles.length > 0) {
      const fallback = parseArticle(allArticles[0], collection);
      if (fallback) {
        matchedIndex = 0;
        parsedPrimary = { ...fallback, id, authorHandle, url: `https://x.com/${authorHandle}/status/${id}` };
      }
    }

    if (parsedPrimary) {
      // Collect consecutive self-replies by the exact same author directly below the focused tweet (X Threads)
      if (!parsedPrimary.isArticle && matchedIndex >= 0 && allArticles.length > matchedIndex + 1) {
        const threadParts = [];
        const threadMedia = [...(parsedPrimary.mediaUrls || [])];
        const lowerAuthor = authorHandle.toLowerCase();
        for (let i = matchedIndex + 1; i < Math.min(allArticles.length, matchedIndex + 16); i += 1) {
          const nextParsed = parseArticle(allArticles[i], collection);
          if (!nextParsed || (nextParsed.authorHandle || "").toLowerCase() !== lowerAuthor) {
            break;
          }
          if (nextParsed.text && nextParsed.text.trim()) {
            threadParts.push(nextParsed.text.trim());
          }
          for (const m of nextParsed.mediaUrls || []) {
            if (!threadMedia.includes(m)) threadMedia.push(m);
          }
        }
        if (threadParts.length > 0) {
          const baseText = (parsedPrimary.text || "").trim();
          parsedPrimary = {
            ...parsedPrimary,
            text: [baseText, ...threadParts].filter(Boolean).join("\n\n---\n\n"),
            mediaUrls: threadMedia,
          };
        }
      }
      return parsedPrimary;
    }

    const main = document.querySelector("main") || document.body;
    const mediaUrls = [];
    const articleInfo = extractArticleInfo(null, null, null, mediaUrls);
    if (!articleInfo.isArticle && !articleInfo.articleMarkdown && !articleInfo.articleTitle) {
      return null;
    }

    const userBox = main.querySelector('[data-testid="User-Name"]');
    let authorName = null;
    if (userBox) {
      const firstSpan = userBox.querySelector("a span span, a span");
      const cleaned = firstSpan?.textContent?.trim() || "";
      if (cleaned && !cleaned.startsWith("@")) authorName = cleaned;
    }
    const timeEl = main.querySelector("time[datetime]");
    const createdAt = timeEl?.getAttribute("datetime") || new Date().toISOString();
    const inferredCollection =
      collection || (main.querySelector('[data-testid="removeBookmark"]') ? "bookmark" : "like");

    return {
      id,
      url: `https://x.com/${authorHandle}/status/${id}`,
      text: articleInfo.articlePreviewText || articleInfo.articleTitle || "",
      authorHandle,
      authorName,
      createdAt,
      collection: inferredCollection,
      likeCount: 0,
      repostCount: 0,
      replyCount: 0,
      mediaUrls,
      hasAnimatedMedia: false,
      quotedUrl: null,
      quotedText: null,
      quotedAuthorHandle: null,
      isArticle: true,
      articleTitle: articleInfo.articleTitle,
      articleMarkdown: articleInfo.articleMarkdown,
      isTruncated: false,
      needsFullFetch: false,
    };
  }

  // Subtle Sottle-style monochrome toast pill on X (auto-fades in 2.2s)
  let toastEl = null;
  let toastTimer = null;

  function showPageToast(message, isWarning = false) {
    if (!settings.showPageToast || !document.body) return;
    if (!toastEl || !document.body.contains(toastEl)) {
      toastEl = document.createElement("div");
      Object.assign(toastEl.style, {
        position: "fixed",
        right: "20px",
        bottom: "20px",
        zIndex: "2147483647",
        padding: "7px 12px",
        borderRadius: "8px",
        background: "#15171c",
        color: "#eceef2",
        border: "1px solid rgba(255,255,255,0.16)",
        boxShadow: "0 8px 24px rgba(0,0,0,0.4)",
        fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
        fontSize: "12px",
        fontWeight: "500",
        letterSpacing: "0.01em",
        pointerEvents: "none",
        opacity: "0",
        transform: "translateY(6px)",
        transition: "opacity 160ms ease, transform 160ms ease",
      });
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.style.borderColor = isWarning ? "rgba(242,194,31,0.45)" : "rgba(255,255,255,0.16)";
    requestAnimationFrame(() => {
      if (toastEl) {
        toastEl.style.opacity = "1";
        toastEl.style.transform = "translateY(0)";
      }
    });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) {
        toastEl.style.opacity = "0";
        toastEl.style.transform = "translateY(6px)";
      }
    }, 2200);
  }

  // 1. REAL-TIME AUTO-CAPTURE: fires immediately when clicking Like (♥) or Bookmark anywhere on x.com
  function onDocumentClick(event) {
    if (!isContextAlive()) return;
    const target = event.target;
    if (!(target instanceof Element)) return;

    // Switching tabs inside /i/history (Bookmarks <-> Likes) keeps URL at /i/history
    if (isHistoryPage() && target.closest('[role="tab"], button, a')) {
      setTimeout(() => handleRouteChange(), 250);
      setTimeout(() => handleRouteChange(), 800);
    }

    if (!settings.autoCaptureEnabled) return;

    const likeBtn =
      target.closest('[data-testid="like"]') ||
      target.closest('button[aria-label*="Like"], button[aria-label*="喜欢"]');
    const bookmarkBtn =
      target.closest('[data-testid="bookmark"]') ||
      target.closest('button[aria-label*="Bookmark"], button[aria-label*="书签"]');
    if (!likeBtn && !bookmarkBtn) return;

    const article = closestTweetCard(likeBtn || bookmarkBtn);
    const collection = bookmarkBtn ? "bookmark" : "like";
    const tweet = article ? parseArticle(article, collection) : parseCurrentArticlePage(collection);
    if (!tweet) return;

    safeSendMessage(
      { type: "SOTTLE_ENQUEUE_TWEETS", tweets: [tweet], skipIfExisting: false },
      (res) => {
        if (!res) return;
        if (res.status === "synced") {
          syncedPassiveKeys.add(`${collection}:${tweet.id}`);
          showPageToast(collection === "bookmark" ? "Sottle · Bookmark synced" : "Sottle · Like synced");
        } else if (res.status === "queued") {
          showPageToast(`Sottle offline · queued (${res.pending})`, true);
        } else if (res.status === "no_token" || res.status === "auth_invalid") {
          showPageToast("Sottle · paste pairing token in extension", true);
        }
      }
    );
  }
  document.addEventListener("click", onDocumentClick, true);

  // 2. PASSIVE INCREMENTAL CAPTURE on /likes and /bookmarks
  // Tracked by `${collection}:${id}` and marked ONLY after confirmed sync/already_saved.
  const syncedPassiveKeys = new Set();
  const inFlightPassiveKeys = new Set();
  let passiveScanSuppressed = false;
  let managedTabCheckResolved = false;
  let throttleTimer = null;
  let scrollSettleTimer = null;
  let routeRetryTimer = null;
  let lastPageKey = `${window.location.pathname}|${detectPageCollection() || ""}`;
  let authWarningShownOnKey = "";

  // Ask background if this tab was opened for automated catch-up / article hydration
  // (avoids polluting X URLs with custom query params like ?sottle_sync=...)
  safeSendMessage({ type: "SOTTLE_IS_MANAGED_TAB" }, (res) => {
    managedTabCheckResolved = true;
    if (res?.managed) {
      passiveScanSuppressed = true;
    }
  });

  function detectRateLimitOrError() {
    const pathname = window.location.pathname.toLowerCase();
    if (
      pathname.includes("/account/access") ||
      pathname.includes("/i/flow/consent") ||
      pathname.includes("/account/suspended")
    ) {
      return { blocked: true, reason: "account_check" };
    }

    const main = document.querySelector("main") || document.body;
    if (!main) return { blocked: false, reason: "" };

    // Only inspect UI chrome outside tweet articles so posts mentioning "rate limit" never trigger false positives
    for (const btn of main.querySelectorAll('button, [role="button"]')) {
      if (closestTweetCard(btn)) continue;
      const t = (btn.textContent || "").trim().toLowerCase();
      if (t === "retry" || t === "try again" || t === "重试" || t === "再试一次") {
        return { blocked: true, reason: "retry_prompt" };
      }
    }

    for (const el of main.querySelectorAll('span, div[dir="ltr"], div[dir="auto"]')) {
      if (closestTweetCard(el)) continue;
      if (el.children.length > 2) continue;
      const t = (el.textContent || "").trim().toLowerCase();
      if (!t || t.length > 140) continue;
      if (
        t.includes("rate limit exceeded") ||
        t.includes("something went wrong") ||
        t.includes("try reloading") ||
        t.includes("temporarily limited") ||
        t.includes("出错了") ||
        t.includes("达到限制")
      ) {
        return { blocked: true, reason: "error_banner" };
      }
    }

    return { blocked: false, reason: "" };
  }

  function currentPageKey() {
    return `${window.location.pathname}|${detectPageCollection() || ""}`;
  }

  function runPassiveScan(callback) {
    if (!isContextAlive()) {
      teardown();
      if (callback) callback({ ok: false, status: "dead" });
      return;
    }
    if (!settings.autoSyncPagesEnabled || passiveScanSuppressed) {
      if (callback) callback({ ok: true, status: "disabled", added: 0 });
      return;
    }
    const col = detectPageCollection();
    if (!col) {
      if (callback) callback({ ok: true, status: "not_collection_page", added: 0 });
      return;
    }

    const fresh = [];
    const sentKeys = [];
    for (const article of queryTweetCards()) {
      const parsed = parseArticle(article, col);
      if (!parsed) continue;
      const key = `${col}:${parsed.id}`;
      if (syncedPassiveKeys.has(key) || inFlightPassiveKeys.has(key)) continue;
      inFlightPassiveKeys.add(key);
      sentKeys.push(key);
      fresh.push(parsed);
    }

    if (fresh.length === 0) {
      if (callback) callback({ ok: true, status: "no_new_visible", added: 0 });
      return;
    }

    safeSendMessage(
      {
        type: "SOTTLE_ENQUEUE_TWEETS",
        tweets: fresh,
        skipIfExisting: true,
      },
      (res) => {
        for (const key of sentKeys) {
          inFlightPassiveKeys.delete(key);
        }

        if (!res) {
          if (callback) callback({ ok: false, status: "no_response" });
          return;
        }

        if (res.status === "synced" || res.status === "already_saved") {
          for (const key of sentKeys) syncedPassiveKeys.add(key);
          if (res.status === "synced" && res.added > 0) {
            const noun = col === "bookmark" ? "bookmark" : "like";
            showPageToast(`Sottle · Synced +${res.added} ${noun}${res.added === 1 ? "" : "s"}`);
          }
        } else if (res.status === "queued") {
          for (const key of sentKeys) syncedPassiveKeys.add(key);
          const pageKey = currentPageKey();
          if (authWarningShownOnKey !== pageKey) {
            authWarningShownOnKey = pageKey;
            showPageToast(`Sottle offline · queued (${res.pending})`, true);
          }
        } else if (res.status === "no_token" || res.status === "auth_invalid") {
          // Keep keys unmarked so they sync immediately once connected
          const pageKey = currentPageKey();
          if (authWarningShownOnKey !== pageKey) {
            authWarningShownOnKey = pageKey;
            showPageToast("Sottle · connect pairing token in extension", true);
          }
        }

        if (callback) callback({ ok: true, ...res });
      }
    );
  }

  // Max-wait throttle: never starved by X's continuous DOM chatter
  function scheduleThrottledPassiveScan(delayMs = 900) {
    if (!settings.autoSyncPagesEnabled || !detectPageCollection()) return;
    if (throttleTimer) return;
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      runPassiveScan();
    }, delayMs);
  }

  function triggerPassiveScanNow() {
    if (!settings.autoSyncPagesEnabled || !detectPageCollection()) return;
    clearTimeout(throttleTimer);
    throttleTimer = null;
    runPassiveScan();
    // Follow-up sweep after React hydrates remaining articles
    clearTimeout(routeRetryTimer);
    routeRetryTimer = setTimeout(() => runPassiveScan(), 1500);
  }

  function handleRouteChange() {
    const key = currentPageKey();
    if (key === lastPageKey) return;
    lastPageKey = key;
    authWarningShownOnKey = "";
    if (detectPageCollection()) {
      clearTimeout(routeRetryTimer);
      routeRetryTimer = setTimeout(() => triggerPassiveScanNow(), 450);
    }
  }

  function onScroll() {
    if (!detectPageCollection()) return;
    scheduleThrottledPassiveScan(1100);
    clearTimeout(scrollSettleTimer);
    scrollSettleTimer = setTimeout(() => runPassiveScan(), 450);
  }

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("popstate", handleRouteChange);
  window.addEventListener("hashchange", handleRouteChange);

  const routeInterval = setInterval(() => {
    if (!isContextAlive()) {
      teardown();
      return;
    }
    handleRouteChange();
  }, 500);

  const observer = new MutationObserver(() => {
    if (!isContextAlive()) {
      teardown();
      return;
    }
    handleRouteChange();
    if (detectPageCollection()) {
      scheduleThrottledPassiveScan(900);
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // Initial sweeps if landed directly on /bookmarks or /likes
  if (detectPageCollection()) {
    setTimeout(() => {
      if (managedTabCheckResolved && !passiveScanSuppressed) runPassiveScan();
    }, 550);
    setTimeout(() => {
      if (!passiveScanSuppressed) runPassiveScan();
    }, 1800);
  }

  // 3. Manual popup helpers & rescan trigger
  function collectVisibleMap(targetMap) {
    const collection = detectPageCollection();
    for (const article of queryTweetCards()) {
      const parsed = parseArticle(article, collection);
      if (parsed && !targetMap.has(parsed.id)) {
        targetMap.set(parsed.id, parsed);
      }
    }
  }

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!isContextAlive()) return false;

    if (msg.type === "SOTTLE_PAGE_INFO") {
      const map = new Map();
      collectVisibleMap(map);
      const col = detectPageCollection();
      sendResponse({
        ok: true,
        version: EXT_VERSION,
        url: window.location.href,
        pathname: window.location.pathname,
        collection: col || (isHistoryPage() ? "history" : "timeline"),
        isHistoryPage: isHistoryPage(),
        visibleCount: map.size,
      });
      return true;
    }

    if (msg.type === "SOTTLE_RESCAN_PAGE") {
      const col = detectPageCollection();
      if (col) {
        for (const k of Array.from(syncedPassiveKeys)) {
          if (k.startsWith(`${col}:`)) syncedPassiveKeys.delete(k);
        }
        authWarningShownOnKey = "";
      }
      runPassiveScan((res) => sendResponse(res || { ok: true, status: "done", added: 0 }));
      return true;
    }

    if (msg.type === "SOTTLE_COLLECT_VISIBLE") {
      passiveScanSuppressed = true;
      const map = new Map();
      const col = msg.collection || detectPageCollection();
      for (const article of queryTweetCards()) {
        const parsed = parseArticle(article, col);
        if (parsed && !map.has(parsed.id)) {
          map.set(parsed.id, parsed);
        }
      }
      sendResponse({
        ok: true,
        collection: col || "like",
        tweets: Array.from(map.values()),
      });
      return true;
    }

    if (msg.type === "SOTTLE_SCROLL_STEP") {
      passiveScanSuppressed = true;
      const beforeY = window.scrollY;
      const beforeHeight = document.documentElement.scrollHeight;
      const delayMs = typeof msg.delayMs === "number" ? Math.max(800, Math.min(12000, msg.delayMs)) : 2600;
      const ratio = typeof msg.ratio === "number" ? Math.max(0.55, Math.min(1.15, msg.ratio)) : 0.85;
      const explicitCol = msg.collection || null;
      const nudge = Boolean(msg.nudge);

      // Abort immediately if X displays a rate-limit / retry error banner — never hammer Retry
      const preCheck = detectRateLimitOrError();
      if (preCheck.blocked) {
        sendResponse({
          ok: true,
          moved: false,
          atBottom: false,
          isLoading: false,
          rateLimited: true,
          rateLimitReason: preCheck.reason,
          scrollY: window.scrollY,
          scrollHeight: beforeHeight,
          collection: explicitCol || detectPageCollection() || "like",
          tweets: [],
        });
        return true;
      }

      const snapshotIds = () => {
        const ids = [];
        for (const card of queryTweetCards()) {
          const h = card.getAttribute("data-href") || card.querySelector('a[href*="/status/"]')?.getAttribute("href") || "";
          if (h) ids.push(h);
        }
        return ids.join("|");
      };
      const beforeSnapshot = snapshotIds();

      const jitterPx = Math.floor((Math.random() - 0.5) * 110);
      const stepPx = Math.max(480, Math.round((window.innerHeight || 900) * ratio) + jitterPx);

      // Perform scroll with slight natural variance; instant scroll works reliably in background tabs
      if (nudge) {
        const backPx = 180 + Math.floor(Math.random() * 200);
        window.scrollTo({ top: Math.max(0, beforeY - backPx), behavior: "instant" });
        setTimeout(() => {
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        }, 280 + Math.floor(Math.random() * 260));
      } else {
        window.scrollTo({ top: beforeY + stepPx, behavior: "instant" });
      }

      const collectAndRespond = () => {
        const postCheck = detectRateLimitOrError();
        if (postCheck.blocked) {
          sendResponse({
            ok: true,
            moved: false,
            atBottom: false,
            isLoading: false,
            rateLimited: true,
            rateLimitReason: postCheck.reason,
            scrollY: window.scrollY,
            scrollHeight: document.documentElement.scrollHeight,
            collection: explicitCol || detectPageCollection() || "like",
            tweets: [],
          });
          return;
        }

        const map = new Map();
        const col = explicitCol || detectPageCollection();
        for (const article of queryTweetCards()) {
          const parsed = parseArticle(article, col);
          if (parsed && !map.has(parsed.id)) {
            map.set(parsed.id, parsed);
          }
        }
        const scrollHeight = document.documentElement.scrollHeight;
        const viewHeight = window.innerHeight || 900;
        const moved = Math.abs(window.scrollY - beforeY) > 10 || scrollHeight > beforeHeight + 20;
        const atBottom = window.scrollY + viewHeight >= scrollHeight - 160;
        const isLoading = Boolean(document.querySelector('main [role="progressbar"]'));
        sendResponse({
          ok: true,
          moved,
          atBottom,
          isLoading,
          rateLimited: false,
          rateLimitReason: "",
          scrollY: window.scrollY,
          scrollHeight,
          collection: col || "like",
          tweets: Array.from(map.values()),
        });
      };

      // Wait at least delayMs, then if X is still loading or DOM hasn't changed yet, wait up to +3500ms
      setTimeout(() => {
        const extraDeadline = Date.now() + 3500;
        const waitForRender = () => {
          const errNow = detectRateLimitOrError();
          if (errNow.blocked) {
            collectAndRespond();
            return;
          }
          const changed = snapshotIds() !== beforeSnapshot || document.documentElement.scrollHeight > beforeHeight + 20;
          const isLoading = Boolean(document.querySelector('main [role="progressbar"]'));
          if ((changed && !isLoading) || Date.now() >= extraDeadline) {
            collectAndRespond();
            return;
          }
          setTimeout(waitForRender, 350);
        };
        waitForRender();
      }, delayMs);
      return true;
    }

    if (msg.type === "SOTTLE_SWITCH_HISTORY_TAB") {
      passiveScanSuppressed = true;
      const target = msg.target === "like" ? "like" : "bookmark";
      // Always scroll back to top BEFORE locating/clicking tabs (after long Bookmarks scroll)
      window.scrollTo({ top: 0, behavior: "instant" });
      window.dispatchEvent(new Event("scroll"));

      const finish = (payload) => {
        window.scrollTo({ top: 0, behavior: "instant" });
        window.dispatchEvent(new Event("scroll"));
        sendResponse(payload);
      };

      const current = detectPageCollection();
      if (current === target) {
        finish({ ok: true, switched: true, alreadyOnTab: true, collection: target });
        return true;
      }

      // Only look at real navigation tabs outside tweet articles (never match buttons inside tweets!)
      const candidates = [
        ...document.querySelectorAll('main [role="tab"]'),
        ...document.querySelectorAll('[role="tablist"] [role="tab"]'),
        ...document.querySelectorAll('[role="tablist"] a, [role="tablist"] button'),
      ];

      let matchedEl = null;
      for (const el of candidates) {
        if (closestTweetCard(el)) continue;
        const text = (el.textContent || "").trim();
        if (text.length > 28) continue;
        const href = el.getAttribute("href") || el.closest("a")?.getAttribute("href") || "";
        if (classifyTabLabel(text, href) === target) {
          matchedEl = el;
          break;
        }
      }

      if (!matchedEl) {
        sendResponse({
          ok: true,
          switched: false,
          collection: current || "timeline",
          fallbackUrl: target === "bookmark" ? "https://x.com/i/bookmarks" : null,
        });
        return true;
      }

      const firstStatusHref = () => {
        const c = firstTweetCard();
        return c ? (c.getAttribute("data-href") || c.querySelector('a[href*="/status/"]')?.getAttribute("href") || "") : "";
      };
      const prevFirstHref = firstStatusHref();

      matchedEl.click();
      const startedAt = Date.now();
      const poll = () => {
        const nowCol = detectPageCollection();
        const firstHref = firstStatusHref();
        const isLoading = Boolean(document.querySelector('main [role="progressbar"]'));
        const contentSwapped = Boolean(firstHref && firstHref !== prevFirstHref);
        if (nowCol === target && !isLoading && (contentSwapped || Date.now() - startedAt > 2500)) {
          finish({ ok: true, switched: true, alreadyOnTab: false, collection: target });
          return;
        }
        if (Date.now() - startedAt >= 6500) {
          finish({ ok: true, switched: nowCol === target, collection: nowCol || target });
          return;
        }
        setTimeout(poll, 350);
      };
      setTimeout(poll, 450);
      return true;
    }

    if (msg.type === "SOTTLE_EXTRACT_ARTICLE") {
      passiveScanSuppressed = true;
      const timeoutMs = typeof msg.timeoutMs === "number" ? Math.max(2000, Math.min(20000, msg.timeoutMs)) : 12000;
      const explicitCollection = msg.collection || null;
      const previewLength = typeof msg.previewLength === "number" ? msg.previewLength : 0;
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;

      const tryExtract = () => {
        const errCheck = detectRateLimitOrError();
        if (errCheck.blocked) {
          sendResponse({
            ok: false,
            tweet: null,
            rateLimited: true,
            rateLimitReason: errCheck.reason,
          });
          return;
        }

        const parsed = parseCurrentArticlePage(explicitCollection);
        const hasFullArticle = Boolean(parsed?.articleMarkdown && parsed.articleMarkdown.length >= 40);
        const hasExpandedNoteTweet = Boolean(
          parsed &&
            !parsed.isArticle &&
            !parsed.isTruncated &&
            parsed.text &&
            (parsed.text.length > previewLength + 20 || Date.now() - startedAt > 2400)
        );
        const hasRichText = Boolean(
          document.querySelector(
            '[data-testid="twitterArticleRichTextView"], [data-testid="longformRichTextComponent"]'
          )
        );
        const isLoading = Boolean(document.querySelector('main [role="progressbar"]'));

        if ((hasFullArticle && !isLoading) || (hasExpandedNoteTweet && !isLoading)) {
          // Brief settle for lazy images/blocks/thread replies
          setTimeout(() => {
            const finalPayload = parseCurrentArticlePage(explicitCollection) || parsed;
            sendResponse({ ok: Boolean(finalPayload), tweet: finalPayload });
          }, 500);
          return;
        }

        if (Date.now() >= deadline) {
          const fallback = parseCurrentArticlePage(explicitCollection) || parsed;
          sendResponse({ ok: Boolean(fallback), tweet: fallback, timedOut: !hasRichText && !hasExpandedNoteTweet });
          return;
        }

        setTimeout(tryExtract, 450);
      };

      tryExtract();
      return true;
    }

    if (msg.type === "SOTTLE_CATCHUP_READY_CHECK") {
      passiveScanSuppressed = true;
      const pathname = window.location.pathname.toLowerCase();
      const isLogin =
        pathname.includes("/login") ||
        pathname.includes("/flow/login") ||
        Boolean(document.querySelector('input[autocomplete="username"]'));
      const articleCount = queryTweetCards().length;
      const tabEls = Array.from(document.querySelectorAll('[role="tab"]'));
      const tabCount = tabEls.length;
      const tabLabels = tabEls.slice(0, 8).map((el) => ({
        text: (el.textContent || "").trim().slice(0, 40),
        href: el.getAttribute("href") || el.closest("a")?.getAttribute("href") || "",
        selected: el.getAttribute("aria-selected") === "true",
      }));
      const isEmptyState = Boolean(document.querySelector('[data-testid="emptyState"]'));
      const isLoading = Boolean(document.querySelector('main [role="progressbar"]'));

      let profileHref =
        document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')?.getAttribute("href") || "";
      if (!profileHref || !/^\/[A-Za-z0-9_]{1,30}$/.test(profileHref)) {
        const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
        const switcherText = switcher?.textContent || "";
        const handleMatch = switcherText.match(/@([A-Za-z0-9_]{1,30})/);
        if (handleMatch) {
          profileHref = `/${handleMatch[1]}`;
        }
      }
      const profileLikesUrl =
        profileHref && /^\/[A-Za-z0-9_]{1,30}$/.test(profileHref)
          ? `https://x.com${profileHref}/likes`
          : null;
      const errCheck = detectRateLimitOrError();
      sendResponse({
        ok: true,
        isLogin,
        rateLimited: errCheck.blocked,
        rateLimitReason: errCheck.reason,
        pathname,
        profileLikesUrl,
        collection: detectPageCollection() || (isHistoryPage() ? "history" : "timeline"),
        articleCount,
        tabCount,
        tabLabels,
        isEmptyState,
        isLoading,
      });
      return true;
    }

    return false;
  }

  try {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
  } catch {
    // Ignore
  }

  function teardown() {
    observer.disconnect();
    clearInterval(routeInterval);
    clearTimeout(throttleTimer);
    clearTimeout(scrollSettleTimer);
    clearTimeout(routeRetryTimer);
    clearTimeout(toastTimer);
    document.removeEventListener("click", onDocumentClick, true);
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("popstate", handleRouteChange);
    window.removeEventListener("hashchange", handleRouteChange);
    try {
      chrome.storage.onChanged.removeListener(onStorageChanged);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // Ignore if context already dead
    }
  }

  window.__sottleXSyncCleanup = teardown;
})();
