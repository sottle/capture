# Sottle Capture (Browser Extension)

Zero-dependency Manifest V3 browser extension that syncs your X **Likes** & **Bookmarks** and saves **arXiv / Hugging Face** papers directly into your local **Sottle** desktop app over `127.0.0.1:43822`.

## Install in Chrome / Arc / Brave / Edge (10 seconds)

1. Open `chrome://extensions` in your browser.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this `sottle-capture` folder.
4. Open **Sottle → Settings → Sources → X**, copy the **Pairing Token**, paste it into the extension popup, and click **Connect**.

## Usage

- Visit your X **Bookmarks** (`https://x.com/i/bookmarks`) or **Likes** (`https://x.com/<handle>/likes`).
- Click the **Sottle Capture** extension icon:
  - **Sync Visible** — imports all posts currently loaded on the page.
  - **Auto-Scroll Sync** — gently scrolls and imports up to your chosen limit, automatically stopping when it reaches posts already saved in Sottle.
  - **Export JSON** — saves a local JSON file you can import into Sottle anytime even if Sottle is closed.
