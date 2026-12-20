# Sottle Capture (`v1.0.0`)

Zero-dependency Manifest V3 browser extension for [Sottle](https://sottle.app) over loopback `127.0.0.1:43822` (0 KB leaves your Mac).

## Features

- **Quick Web Clip Popup (`popup.html`)**: One-click save any webpage into Sottle's **Bookmarks** source with clean DOM Markdown extraction, highlighted selection quotes, compressed 1440px viewport screenshot (`sottle-capture://`), optional note & tags, and async local Agent curation (`HTTP 202` with live summary feedback).
- **Full-Page Dashboard (`dashboard.html`)**:
  - **Browser Bookmarks Import**: Optional read-only `bookmarks` permission with folder tree selection, Sottle deduplication (`In Sottle ✓`), and fast metadata-only batch import (`curate: false`).
  - **X Sync**: Background human-paced Likes & Bookmarks sync with automatic schedule, cooldown protection, and offline queue.
  - **Captures & Papers**: Browse and manage saved bookmarks and arXiv papers directly from your browser.
  - **Settings**: System / Dark / Light appearance, default screenshot & Agent curation toggles, and customizable screenshot privacy blocklist.
- **arXiv / Hugging Face Papers**: Automatic one-click paper archiving when viewing arXiv, ar5iv, or Hugging Face paper pages.

## Install in Chrome / Arc / Brave / Edge

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this `capture` folder (or open via **Sottle → Settings → Sources → Capture**).
3. Copy your **Pairing Token** from Sottle, paste it into the popup or Dashboard Settings, and click **Connect**.
