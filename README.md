# Live Delivery Tracker

Real-time na tracking ng rider sa mapa, parang Shopee at TikTok Shop. Walang kailangang i-install maliban sa Node 18+.

## Patakbuhin

```bash
node server.js          # http://localhost:3000
```

Buksan ang `http://localhost:3000`, gumawa ng test order, at sundan ang dalawang link:

- **Customer link** (`/track.html?o=ID`): live na mapa, ETA, distansya, status.
- **Rider link** (`/rider.html?o=ID&t=TOKEN`): pipindutin ng rider ang "I-share ang location ko" at papayagan ang browser.
  May "Simulation" button para ma-test kahit walang GPS.

## Gamitin sa totoong delivery app

Ang backend mo ang gumagawa ng order kapag may bagong order:

```bash
curl -X POST https://your-domain/api/orders \
  -H 'content-type: application/json' -H 'x-api-key: YOUR_KEY' \
  -d '{"item":"Order #1234","customerName":"Juan","dest":{"lat":14.5995,"lng":120.9842,"label":"Makati"}}'
# -> { id, customerUrl, riderUrl }
```

Ibigay ang `customerUrl` sa customer (button na "Subaybayan" sa app) at ang `riderUrl` sa rider.
Sa mobile app, i-open ang mga link sa WebView o sa browser.

## Mahalaga bago i-deploy

- **HTTPS ay kailangan.** Hindi gumagana ang browser GPS sa plain HTTP (localhost lang ang exception). Gumamit ng Render, Railway, Fly.io, o VPS na may Nginx/Caddy.
- I-set ang `API_KEY=sikreto` para ang backend mo lang ang makakagawa ng order, at `PUBLIC_URL=https://your-domain` para tama ang mga link.
- Naka-memory lang ang orders; nawawala kapag nag-restart ang server. Para sa production, ilagay sa Redis o database ang `orders`, at gumamit ng Redis pub/sub kung higit sa isang server instance.
- Sa web page, humihinto ang GPS kapag naka-lock ang phone o naka-background ang browser. Para sa tuloy-tuloy na tracking ng rider, gumamit ng native rider app (Android foreground service / iOS background location) na nagpapadala sa parehong `POST /api/orders/:id/location`.
- Privacy: binubura ang location ng rider pagka-deliver, at tinatanggal ang order 1 oras pagkatapos nito.

## API

| Method | Path | Sino |
|---|---|---|
| POST | `/api/orders` | backend mo (x-api-key kung naka-set) |
| GET | `/api/orders/:id` | customer |
| GET | `/api/orders/:id/stream` | customer (live, SSE) |
| POST | `/api/orders/:id/location` | rider (`x-rider-token`) body: `lat, lng, heading, speed, accuracy` |
| POST | `/api/orders/:id/status` | rider (`x-rider-token`) body: `status` = `preparing`, `on_the_way`, `delivered` |
