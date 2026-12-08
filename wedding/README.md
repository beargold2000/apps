# wedding-app

A small, no-build phone web app for working through a wedding checklist kept in a private GitHub repo.

- Reads `plan/checklist.md`, `data/tasks.csv` and `wedding.json` from the private repo through the GitHub API.
- Writes only `plan/checklist.md`, in the same Markdown you'd edit by hand (done, planned, skipped, notes, new items).
- Saves every tap on the device first, then syncs in one commit a few seconds later.
- No data lives in this repo. The repo name, a fine-grained token (Contents read/write on one repo) and the user's name are entered on the device and kept in its local storage.

Files: `index.html`, `style.css`, `app.js`, `sw.js` (offline shell), `manifest.webmanifest`, icons. Served by GitHub Pages from the repo root.
