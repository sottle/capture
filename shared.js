/* Sottle Capture v1.0 — Shared utilities for Popup & Dashboard */

const SottleShared = (() => {
  const BRIDGE_BASE = "http://127.0.0.1:43822";
  const EXT_VERSION = chrome.runtime.getManifest().version || "1.0.0";

  const DEFAULT_SCREENSHOT_BLACKLIST = [
    "localhost",
    "127.0.0.1",
    "192.168.",
    "10.0.",
    "accounts.google.com",
    "login.",
    "signin.",
    "auth.",
    "bank",
    "checkout",
    "billing",
    "paypal.com",
    "stripe.com",
    "1password.com",
    "bitwarden.com",
  ];

  const TRACKING_PARAMS = new Set([
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_id",
    "fbclid",
    "gclid",
    "dclid",
    "msclkid",
    "mc_cid",
    "mc_eid",
    "spm",
    "spm_id_from",
    "from",
    "vd_source",
    "ref",
    "ref_src",
    "ref_url",
    "igshid",
    "si",
  ]);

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

  async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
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

  function applyTheme(mode) {
    const normalized = mode === "dark" || mode === "light" ? mode : "system";
    document.documentElement.setAttribute("data-theme", normalized);
  }

  async function initTheme() {
    const stored = await chrome.storage.local.get({ themeMode: "system" });
    applyTheme(stored.themeMode);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.themeMode) {
        applyTheme(changes.themeMode.newValue);
      }
    });
  }

  function canonicalizeUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      u.hostname = u.hostname.toLowerCase();
      // Strip tracking query parameters while keeping semantic ones
      const kept = [];
      for (const [k, v] of u.searchParams.entries()) {
        const lower = k.toLowerCase();
        if (TRACKING_PARAMS.has(lower) || lower.startsWith("utm_")) continue;
        kept.push([k, v]);
      }
      u.search = "";
      for (const [k, v] of kept) {
        u.searchParams.append(k, v);
      }
      // Trim trailing slash on non-root paths
      if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
        u.pathname = u.pathname.replace(/\/+$/, "");
      }
      // Strip empty hash
      if (u.hash === "#") {
        u.hash = "";
      }
      return u.toString();
    } catch {
      return String(rawUrl || "").trim();
    }
  }

  async function computeBookmarkSourceId(rawUrl) {
    const canonical = canonicalizeUrl(rawUrl);
    const bytes = new TextEncoder().encode(canonical);
    const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return hex.slice(0, 16);
  }

  function displayDomain(rawUrl) {
    try {
      return new URL(rawUrl).hostname.replace(/^www\./i, "");
    } catch {
      return "";
    }
  }

  function buildIdentifier(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.replace(/^www\./i, "").toLowerCase();
      const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
      const combined = `${host}${path}`;
      return combined.length > 96 ? combined.slice(0, 96) : combined;
    } catch {
      return String(rawUrl || "").slice(0, 96);
    }
  }

  function isClippableWebUrl(rawUrl) {
    if (!rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  }

  function getScreenshotBlockReason(rawUrl, customBlacklist = null) {
    if (!isClippableWebUrl(rawUrl)) return "Non-web page";
    const list =
      Array.isArray(customBlacklist) && customBlacklist.length > 0
        ? customBlacklist
        : DEFAULT_SCREENSHOT_BLACKLIST;
    let host = "";
    let full = String(rawUrl || "").toLowerCase();
    try {
      const u = new URL(rawUrl);
      host = u.hostname.toLowerCase();
      full = `${host}${u.pathname.toLowerCase()}`;
    } catch {
      return "Invalid URL";
    }
    for (const rawRule of list) {
      const rule = String(rawRule || "").trim().toLowerCase();
      if (!rule) continue;
      if (host.includes(rule) || full.includes(rule)) {
        return `Privacy rule (${rule})`;
      }
    }
    return null;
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

  function resizeScreenshotDataUrl(dataUrl, maxEdge = 1440, quality = 0.78) {
    return new Promise((resolve) => {
      if (!dataUrl || !dataUrl.startsWith("data:image/")) {
        resolve(null);
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) {
            resolve(dataUrl);
            return;
          }
          const scale = Math.min(1, maxEdge / Math.max(w, h));
          const targetW = Math.max(1, Math.round(w * scale));
          const targetH = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement("canvas");
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            resolve(dataUrl);
            return;
          }
          ctx.drawImage(img, 0, 0, targetW, targetH);
          const out = canvas.toDataURL("image/jpeg", quality);
          resolve(out);
        } catch {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  function relativeTimeShort(isoOrMs) {
    if (!isoOrMs) return "";
    const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
    if (!Number.isFinite(ts)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "just now";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  /**
   * Self-contained DOM extractor executed inside the active tab via `chrome.scripting.executeScript`.
   * Must not reference any closure variables outside its function body.
   */
  function pageContentExtractorScript() {
    const MAX_CHARS = 28000;

    function getMeta(selectors) {
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        const val = el?.getAttribute("content")?.trim();
        if (val) return val;
      }
      return "";
    }

    const selectionText = (window.getSelection?.()?.toString() || "")
      .replace(/\r\n?/g, "\n")
      .trim()
      .slice(0, 2000);

    const metaDescription = getMeta([
      'meta[property="og:description"]',
      'meta[name="description"]',
      'meta[name="twitter:description"]',
    ]);
    const author = getMeta([
      'meta[name="author"]',
      'meta[property="article:author"]',
      'meta[name="twitter:creator"]',
    ]);
    const ogImage = getMeta([
      'meta[property="og:image"]',
      'meta[name="twitter:image"]',
    ]);

    const SKIP_TAGS = new Set([
      "SCRIPT",
      "STYLE",
      "NOSCRIPT",
      "SVG",
      "CANVAS",
      "IFRAME",
      "NAV",
      "FOOTER",
      "ASIDE",
      "FORM",
      "BUTTON",
      "INPUT",
      "SELECT",
      "TEXTAREA",
      "DIALOG",
    ]);

    function pickRootContainer() {
      const semantic =
        document.querySelector("article") ||
        document.querySelector('[role="main"]') ||
        document.querySelector("main") ||
        document.querySelector(".markdown-body, .post-content, .article-content, .entry-content, #js_content");
      if (semantic && (semantic.innerText || "").trim().length >= 160) {
        return semantic;
      }
      // Heuristic: find highest-density block container
      let best = document.body;
      let bestScore = 0;
      const candidates = document.querySelectorAll("section, div");
      for (const node of candidates) {
        if (node.children.length === 0) continue;
        const pCount = node.querySelectorAll(":scope > p, :scope > h2, :scope > h3, :scope > pre").length;
        if (pCount < 2) continue;
        const textLen = (node.innerText || "").trim().length;
        const score = textLen + pCount * 120;
        if (score > bestScore && textLen > 200) {
          bestScore = score;
          best = node;
        }
      }
      return best || document.body;
    }

    function inlineMd(node) {
      if (!node) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.nodeValue || "").replace(/\s+/g, " ");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return "";
      if (tag === "BR") return "\n";
      if (tag === "CODE") {
        const t = (node.textContent || "").trim();
        return t ? `\`${t}\`` : "";
      }
      const inner = Array.from(node.childNodes).map(inlineMd).join("");
      const trimmed = inner.trim();
      if (!trimmed) return "";
      if (tag === "STRONG" || tag === "B") return `**${trimmed}**`;
      if (tag === "EM" || tag === "I") return `*${trimmed}*`;
      if (tag === "A") {
        const href = node.getAttribute("href") || "";
        if (!href || href.startsWith("#") || href.startsWith("javascript:")) return trimmed;
        try {
          const abs = new URL(href, location.href).href;
          return trimmed === abs ? abs : `[${trimmed}](${abs})`;
        } catch {
          return trimmed;
        }
      }
      if (tag === "IMG") {
        const src = node.getAttribute("src") || "";
        const alt = (node.getAttribute("alt") || "").trim();
        if (!src || src.startsWith("data:")) return "";
        try {
          const abs = new URL(src, location.href).href;
          return `![${alt}](${abs})`;
        } catch {
          return "";
        }
      }
      return inner;
    }

    const blocks = [];
    function walk(node) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return;
      const style = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (style && (style.display === "none" || style.visibility === "hidden")) return;

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = inlineMd(node).trim();
        if (txt) blocks.push(`${"#".repeat(level)} ${txt}`);
        return;
      }
      if (tag === "PRE") {
        const codeEl = node.querySelector("code");
        const langMatch = (codeEl?.className || "").match(/language-([a-z0-9_-]+)/i);
        const lang = langMatch ? langMatch[1] : "";
        const codeText = (codeEl ? codeEl.textContent : node.textContent || "").replace(/\r\n?/g, "\n").trim();
        if (codeText) blocks.push(`\`\`\`${lang}\n${codeText}\n\`\`\``);
        return;
      }
      if (tag === "BLOCKQUOTE") {
        const txt = inlineMd(node).trim();
        if (txt) {
          blocks.push(
            txt
              .split("\n")
              .map((l) => `> ${l.trim()}`)
              .join("\n")
          );
        }
        return;
      }
      if (tag === "UL" || tag === "OL") {
        const items = Array.from(node.children).filter((c) => c.tagName === "LI");
        const lines = items
          .map((li, idx) => {
            const txt = inlineMd(li).replace(/\s*\n\s*/g, " ").trim();
            if (!txt) return "";
            return tag === "OL" ? `${idx + 1}. ${txt}` : `- ${txt}`;
          })
          .filter(Boolean);
        if (lines.length > 0) blocks.push(lines.join("\n"));
        return;
      }
      if (tag === "P") {
        const txt = inlineMd(node).trim();
        if (txt) blocks.push(txt);
        return;
      }

      for (const child of node.children) {
        walk(child);
      }
    }

    const root = pickRootContainer();
    if (root) walk(root);

    let markdown = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!markdown && root) {
      markdown = (root.innerText || "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    }

    if (selectionText) {
      const quoted = selectionText
        .split("\n")
        .map((l) => `> ${l.trim()}`)
        .join("\n");
      markdown = markdown ? `${quoted}\n\n---\n\n${markdown}` : quoted;
    }

    if (markdown.length > MAX_CHARS) {
      markdown = `${markdown.slice(0, MAX_CHARS)}\n\n…`;
    }

    // Rough reading time estimate (handles CJK chars + Latin words)
    const cjkCount = (markdown.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length;
    const latinWords = (markdown.replace(/[\u4e00-\u9fff\u3040-\u30ff]/g, " ").match(/\S+/g) || []).length;
    const readingMinutes = Math.max(1, Math.round(cjkCount / 380 + latinWords / 220));

    return {
      title: (document.title || "").trim(),
      url: location.href,
      description: metaDescription,
      author,
      ogImage,
      selectionText,
      markdown,
      readingMinutes,
    };
  }

  return {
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
    getScreenshotBlockReason,
    extractPaperIdFromUrl,
    cleanTabPaperTitle,
    resizeScreenshotDataUrl,
    relativeTimeShort,
    pageContentExtractorScript,
  };
})();
