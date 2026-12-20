// Live delivery tracking server. Walang kailangang i-install: Node 18+ lang.
// Takbo:  node server.js     (default port 3000)
//
// Daloy:
//   1. Ang delivery app mo (backend) ay tumatawag ng POST /api/orders -> makakakuha ng
//      customerUrl at riderUrl.
//   2. Binubuksan ng rider ang riderUrl, pinipindot ang "I-share ang location" at
//      pinapayagan ang browser. Nagpapadala ito ng GPS sa server.
//   3. Binubuksan ng customer ang customerUrl. Real time na lumilipat ang rider sa mapa
//      (Server-Sent Events, walang polling).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || ''; // kung may laman, kailangan ng x-api-key sa paggawa ng order
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_TRAIL = 300;
const ORDER_TTL_MS = 24 * 60 * 60 * 1000;
const DELIVERED_TTL_MS = 60 * 60 * 1000;

/** @type {Map<string, any>} */
const orders = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10_000) {
        reject(new Error('Masyadong malaki ang request'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Hindi valid na JSON'));
      }
    });
    req.on('error', reject);
  });
}

function validCoord(lat, lng) {
  return (
    typeof lat === 'number' && typeof lng === 'number' &&
    Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
  );
}

function tokenOk(order, given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(order.token);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Ang nakikita ng customer. Walang token dito.
function publicOrder(o, withTrail) {
  return {
    id: o.id,
    item: o.item,
    customerName: o.customerName,
    dest: o.dest,
    status: o.status,
    rider: o.rider,
    trail: withTrail ? o.trail : undefined,
    createdAt: o.createdAt,
  };
}

function broadcast(order, event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of order.clients) client.write(msg);
}

function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','orders',id,...]

  // POST /api/orders  -> gumawa ng order
  if (req.method === 'POST' && parts.length === 2 && parts[1] === 'orders') {
    if (API_KEY && req.headers['x-api-key'] !== API_KEY) {
      return json(res, 401, { error: 'Mali ang API key' });
    }
    const body = await readBody(req);
    const dest = body.dest || {};
    if (!validCoord(dest.lat, dest.lng)) {
      return json(res, 400, { error: 'Kailangan ng dest.lat at dest.lng' });
    }
    const id = crypto.randomBytes(6).toString('base64url');
    const order = {
      id,
      token: crypto.randomBytes(16).toString('hex'),
      item: String(body.item || 'Order').slice(0, 120),
      customerName: String(body.customerName || '').slice(0, 80),
      dest: { lat: dest.lat, lng: dest.lng, label: String(dest.label || '').slice(0, 200) },
      status: 'preparing',
      rider: null,
      trail: [],
      createdAt: Date.now(),
      deliveredAt: null,
      clients: new Set(),
    };
    orders.set(id, order);
    const base = baseUrl(req);
    return json(res, 201, {
      id,
      customerUrl: `${base}/track.html?o=${id}`,
      riderUrl: `${base}/rider.html?o=${id}&t=${order.token}`,
    });
  }

  if (parts.length >= 3 && parts[1] === 'orders') {
    const order = orders.get(parts[2]);
    if (!order) return json(res, 404, { error: 'Hindi nahanap ang order' });
    const action = parts[3];

    // GET /api/orders/:id
    if (req.method === 'GET' && !action) {
      return json(res, 200, publicOrder(order, true));
    }

    // GET /api/orders/:id/stream  (live para sa customer)
    if (req.method === 'GET' && action === 'stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      res.write(`event: order\ndata: ${JSON.stringify(publicOrder(order, true))}\n\n`);
      order.clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      req.on('close', () => {
        clearInterval(ping);
        order.clients.delete(res);
      });
      return;
    }

    // Mula dito, kailangan ng rider token.
    if (req.method === 'POST' && (action === 'location' || action === 'status')) {
      const body = await readBody(req);
      const given = req.headers['x-rider-token'] || body.token;
      if (!tokenOk(order, given)) return json(res, 403, { error: 'Mali ang rider token' });

      if (action === 'location') {
        if (order.status === 'delivered') return json(res, 409, { error: 'Na-deliver na ang order' });
        if (!validCoord(body.lat, body.lng)) return json(res, 400, { error: 'Mali ang coordinates' });
        const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        order.rider = {
          lat: body.lat,
          lng: body.lng,
          heading: num(body.heading),
          speed: num(body.speed), // m/s
          accuracy: num(body.accuracy), // metro
          ts: Date.now(),
        };
        order.trail.push([body.lat, body.lng]);
        if (order.trail.length > MAX_TRAIL) order.trail.shift();
        broadcast(order, 'loc', order.rider);
        return json(res, 200, { ok: true });
      }

      if (action === 'status') {
        const allowed = ['preparing', 'on_the_way', 'delivered'];
        if (!allowed.includes(body.status)) return json(res, 400, { error: 'Mali ang status' });
        order.status = body.status;
        if (body.status === 'delivered') {
          // Privacy: tanggalin ang location data pagka-deliver.
          order.deliveredAt = Date.now();
          order.rider = null;
          order.trail = [];
        }
        broadcast(order, 'order', publicOrder(order, true));
        return json(res, 200, { ok: true, status: order.status });
      }
    }
  }

  return json(res, 404, { error: 'Hindi nahanap' });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Bawal');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Hindi nahanap');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, x-rider-token, x-api-key');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  try {
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    if (!res.headersSent) json(res, 400, { error: err.message });
  }
});

// Linisin ang luma at tapos nang orders.
setInterval(() => {
  const now = Date.now();
  for (const [id, o] of orders) {
    const expired = now - o.createdAt > ORDER_TTL_MS;
    const doneLong = o.deliveredAt && now - o.deliveredAt > DELIVERED_TTL_MS;
    if (expired || doneLong) {
      for (const c of o.clients) c.end();
      orders.delete(id);
    }
  }
}, 60_000).unref();

server.listen(PORT, () => {
  console.log(`Live tracker ay tumatakbo sa http://localhost:${PORT}`);
});
