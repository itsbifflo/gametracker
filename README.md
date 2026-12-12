# GameTracker by Bifflo

**Track your games. Ditch the noise.**

A lightweight, private, local-first, and 100% free game tracker.

No ads, no subscriptions, no AI, no cookies, no accounts, and no social feeds.

**[Open GameTracker](https://gametracker.bifflo.com)** | **[Website & FAQ](https://bifflo.com/gametracker)**

![GameTracker interface preview](https://bifflo.com/assets/gametracker001.webp)

## Features

- **Library & Playthroughs:** Keep track of what you're playing, your backlog, and finished titles. Every time you beat a game, log the details to build a playthrough history.
- **Organize with #Tags:** Add notes to any game and use custom #tags within them to search and filter your library however you like.
- **Wishlist & Discover:** Save games you want to play to your wishlist, whether they're coming soon or already out. Browse discovery feeds whenever you're looking for something new.
- **Works Everywhere:** The app runs right in the browser, but can also be installed to the home screen. Your existing library remains accessible even offline.

**[Learn more](https://bifflo.com/gametracker)**

## Self-hosting

GameTracker runs in a single Docker container that serves both the app and its IGDB gateway. Because your library lives in the browser, no database or persistent volume is needed. Recreating the container won't affect your data, though you should save a backup before changing domains. Self-hosted instances never connect to Bifflo's servers.

**Requirements:** Docker with Compose and free Twitch Developer credentials for IGDB game data.

### Docker setup

#### 1. Get Twitch credentials

1. Enable two-factor authentication on your Twitch account and register an app in the [Twitch Developer Console](https://dev.twitch.tv/console/apps).
2. Set the OAuth redirect URL to `http://localhost` and the client type to **Confidential**.
3. Open **Manage**, copy the **Client ID**, and generate a **Client Secret**.

#### 2. Configure

```sh
mkdir gametracker && cd gametracker
curl -fsSLO https://raw.githubusercontent.com/itsbifflo/gametracker/main/compose.yaml
curl -fsSL https://raw.githubusercontent.com/itsbifflo/gametracker/main/.env.example -o .env
```

Edit `.env`:

| Variable | Description |
| --- | --- |
| `TWITCH_CLIENT_ID` | Your Twitch Client ID |
| `TWITCH_CLIENT_SECRET` | Your Twitch Client Secret (keep `.env` private) |
| `PUBLIC_URL` | Exact public origin, e.g. `https://games.example.com`. Leave blank for localhost. Subpaths are not supported. |
| `GAMETRACKER_HTTP_PORT` | Host port (default: `8080`) |
| `TRUST_PROXY` | Set to `true` only behind a trusted reverse proxy (default: `false`) |
| `GAMETRACKER_IMAGE_TAG` | Prebuilt image tag (`v1.0.0` in `.env.example`, or `latest`) |

#### 3. Pull and run

```sh
docker compose pull
docker compose up -d
```

Open `http://localhost:8080`. Prebuilt images support `linux/amd64` and `linux/arm64`.

Prefer building from source instead? Clone the repository, copy `.env.example` to `.env`, and run:

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build --pull never
```

### HTTPS & reverse proxy

For access beyond `localhost`, put GameTracker behind an HTTPS reverse proxy and set `PUBLIC_URL` to your exact origin. HTTPS is required for PWA installation and offline support outside `localhost`.

Example with [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) on the same host:

```caddyfile
games.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

- Set `TRUST_PROXY=true` only when your proxy overwrites `X-Forwarded-For` and `X-Forwarded-Proto`.
- Compose publishes the port on all host interfaces by default. Firewall it or bind it to `127.0.0.1` when using a proxy.
- The app has no login. For a private instance, put it behind proxy auth or a VPN.

### Updating

Save a backup first. Update `GAMETRACKER_IMAGE_TAG` in `.env` to the new release tag (or leave it on `latest`), then run:

```sh
docker compose pull
docker compose up -d
```

If you built from source, run `git pull --ff-only` and repeat the build command above.

After the browser downloads an update, close all GameTracker tabs and installed-app windows, then reopen.

Health check endpoint: `GET /healthz` (confirms the server is up and Twitch credentials are set, without validating them against Twitch).

### Running without Docker

Requires **Node.js 24.x** (zero runtime dependencies). Clone the repository, copy `.env.example` to `.env` with your [Twitch credentials](#1-get-twitch-credentials) (leave `PUBLIC_URL` blank for localhost), and run:

```sh
npm start
```

Open `http://localhost:8080`. Run `npm test` to run the test suite.

## Project notes

GameTracker is a personal open-source project. I'm not accepting pull requests, so feel free to fork it for your own needs. Found a bug or have feedback? Open an issue or email [hey@bifflo.com](mailto:hey@bifflo.com).

## License

[GNU AGPL v3.0 only](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for fonts, icons, and third-party game imagery.

Copyright © 2026 Bifflo.
