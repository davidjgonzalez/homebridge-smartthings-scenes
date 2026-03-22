# OAuth helper (`oauth-tools`)

Small HTTP server used **once** while registering a SmartThings **OAuth-In App** and completing authorization. SmartThings calls `POST /smartthings`; your browser returns to `GET /callback`.

- **Default port:** `38400` (override with `SMARTTHINGS_OAUTH_PORT`).
- **Web UI:** the server tries to **open** `http://127.0.0.1:38400/` in your browser on startup; set `OPEN_OAUTH_BROWSER=0` to skip. Wizard: Target URL, Redirect URI, authorize URL, Exchange code, curl, Homebridge JSON.
- **From repository root:** `npm run oauth-server` (after `npm install` in the repo).
- **SmartThings CLI via npx:** `npx --yes @smartthings/cli apps:create` (from repo root you can use `npm run smartthings:apps:create`).

Full instructions: see the main [README.md](../README.md).

If you only have this folder, run `npm install` here, then `npm start`.
