'use strict';
// API Gateway: diem vao duy nhat. Phuc vu giao dien, kiem tra JWT, dinh tuyen toi tung service, gioi han tan suat.
const path = require('node:path');
const C = require('../../common');
const { CONFIG, auth, wrap } = C;

const ROUTES = { identity: CONFIG.urls.identity, scheduling: CONFIG.urls.scheduling, billing: CONFIG.urls.billing, records: CONFIG.urls.records, tele: CONFIG.urls.tele, notify: CONFIG.urls.notify };
const PUBLIC = [['POST', '/api/identity/register'], ['POST', '/api/identity/login'], ['GET', '/api/identity/specialties'], ['POST', '/api/identity/verify-email'], ['POST', '/api/identity/resend-otp'], ['POST', '/api/identity/refresh'], ['POST', '/api/identity/logout']];
const hits = new Map();      // dem chung: 300 yeu cau/phut/IP
const authHits = new Map();  // dem rieng cho dang nhap/dang ky: 20 lan/phut/IP
const AUTH_LIMIT = Number(process.env.AUTH_RATE_LIMIT || 20);  // tăng khi demo chung IP, ví dụ 100
const AUTH_PATHS = ['/api/identity/login', '/api/identity/register', '/api/identity/verify-email', '/api/identity/resend-otp'];
// Don bo nho dem moi 60 giay: bo cac dia chi khong con yeu cau trong 1 phut gan day.
setInterval(() => { const now = Date.now(); for (const m of [hits, authHits]) for (const [k, v] of m) if (!v.length || now - v[v.length - 1] > 60000) m.delete(k); }, 60000).unref();

// Duong dan noi bo chi cac service goi nhau, khong bao gio duoc lo ra ngoai (khong phan biet hoa thuong).
const BLOCKED = /(^|\/)(internal|webhooks)(\/|$)/i;
// He thong ben ngoai gia lap: chi mo dung cac trang ma trinh duyet can.
const EXT_OK = [/^\/vnpay\/(pay|otp|complete)\/[\w-]+$/];
if (process.env.NODE_ENV !== 'production') EXT_OK.push(/^\/vnpay\/_test\/otp\/[\w-]+$/);
if (process.env.ALLOW_MOCK_ADMIN === 'true') EXT_OK.push(/^\/verify\/revoke\/[\w-]+$/);

const app = C.express();
C.metrics.instrument(app, 'gateway'); // /metrics cho Prometheus (chan neu di qua tunnel) + do moi yeu cau
// Dat sau reverse proxy/tunnel (ngrok, cloudflared): TRUST_PROXY=1 de req.ip la IP that cua nguoi dung (neu khong, moi nguoi dung chung mot IP va bi gioi han tan suat chung).
// Mac dinh tat vi neu mo cong 8080 truc tiep thi client co the gia mao x-forwarded-for.
if (process.env.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY === 'true');
app.use((req, res, next) => { // gioi han 300 yeu cau moi phut moi dia chi
  const k = req.ip; const now = Date.now(); const h = (hits.get(k) || []).filter((t) => now - t < 60000);
  h.push(now); hits.set(k, h);
  if (h.length > 300) return res.status(429).json({ error: 'RATE_LIMITED', message: 'Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.' });
  next();
});
app.use((req, res, next) => { // request-id xuyen suot: gateway sinh, moi service ghi vao log
  req.id = (typeof req.headers['x-request-id'] === 'string' && /^[\w-]{8,64}$/.test(req.headers['x-request-id'])) ? req.headers['x-request-id'] : C.uid();
  res.setHeader('x-request-id', req.id); next();
});
app.use((req, res, next) => { // gioi han rieng dang nhap/dang ky chong do mat khau
  if (req.method !== 'POST' || !AUTH_PATHS.includes(req.path)) return next();
  const key = `${req.ip}|${req.path}`; const now = Date.now(); const h = (authHits.get(key) || []).filter((t) => now - t < 60000); h.push(now); authHits.set(key, h);
  if (h.length > AUTH_LIMIT) return res.status(429).json({ error: 'RATE_LIMITED', message: 'Bạn thử đăng nhập/đăng ký quá nhiều lần, vui lòng đợi 1 phút.' });
  next();
});
app.use(C.express.json({ limit: '100kb' }));

async function forward(req, res, base, rest) {
  const url = `${base}${rest}`;
  const headers = { 'content-type': 'application/json', 'x-request-id': req.id };
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  try {
    const r = await fetch(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body || {}), signal: AbortSignal.timeout(10000) });
    for (const h of ['x-total-count', 'x-page', 'x-total-pages']) { const v = r.headers.get(h); if (v) res.set(h, v); }
    res.status(r.status).type(r.headers.get('content-type') || 'application/json').send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(502).json({ error: 'SERVICE_UNAVAILABLE', message: 'Dịch vụ đang tạm thời không phản hồi, vui lòng thử lại sau.' });
  }
}

app.get('/api/health', wrap(async (req, res) => {
  const out = {};
  await Promise.all(Object.entries({ ...ROUTES, mock: CONFIG.urls.mock }).map(async ([k, u]) => { try { const r = await fetch(`${u}/health`, { signal: AbortSignal.timeout(2000) }); out[k] = r.ok ? 'up' : 'down'; } catch { out[k] = 'down'; } }));
  res.json({ gateway: 'up', services: out });
}));

app.all('/ext/*', (req, res) => {
  const rest = req.originalUrl.replace('/ext', '');
  if (!EXT_OK.some((re) => re.test(rest.split('?')[0]))) return res.status(404).json({ error: 'NOT_FOUND' });
  forward(req, res, CONFIG.urls.mock, rest);
});

app.all('/api/:service/*', (req, res, next) => {
  const base = ROUTES[req.params.service];
  if (!base) return res.status(404).json({ error: 'UNKNOWN_SERVICE' });
  const rest = req.originalUrl.replace(`/api/${req.params.service}`, '');
  let decoded; try { decoded = decodeURIComponent(rest.split('?')[0]).replace(/\/+/g, '/'); } catch { return res.status(400).json({ error: 'BAD_PATH' }); }
  if (BLOCKED.test(decoded)) return res.status(404).json({ error: 'NOT_FOUND' }); // khong lo ra ngoai 
  const isPublic = PUBLIC.some(([m, p]) => m === req.method && req.path === p);
  if (isPublic) return forward(req, res, base, rest);
  auth()(req, res, () => forward(req, res, base, rest)); // kiem tra JWT o gateway, moi service kiem tra lai
});

// Tai lieu API (B2): Swagger UI tai /docs, dac ta OpenAPI 3 cua tung service tai /docs/openapi/<service>.json (sinh bang: node scripts/build-openapi.js)
app.use('/docs/openapi', C.express.static(path.join(__dirname, '..', '..', 'docs', 'openapi')));
app.get('/docs', (req, res) => res.type('html').send(`<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>SINA Clinic API</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.17.14/swagger-ui.min.css"></head>
<body><div id="ui"></div><script src="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.17.14/swagger-ui-bundle.min.js"></script>
<script>fetch('/docs/openapi/index.json').then((r) => r.json()).then((urls) => SwaggerUIBundle({ urls, dom_id: '#ui', persistAuthorization: true, tryItOutEnabled: true }));</script></body></html>`));
app.use(C.express.static(path.join(__dirname, '..', '..', 'frontend')));
C.finish(app, 'gateway', Number(process.env.PORT || 8080));