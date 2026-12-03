'use strict';
// Metrics theo dinh dang Prometheus (khong can thu vien ngoai). Moi tien trinh = mot service, nen dung mot registry chung.
// Prometheus keo (scrape) GET /metrics cua tung service trong mang Docker; endpoint nay KHONG di qua gateway cho nguoi ngoai.
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const state = { service: process.env.SERVICE_NAME || 'unknown', counters: new Map(), hists: new Map(), gauges: [], started: Date.now() };

const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labelStr = (l) => { const k = Object.keys(l); return k.length ? `{${k.map((n) => `${n}="${esc(l[n])}"`).join(',')}}` : ''; };
const keyOf = (name, l) => `${name}|${Object.keys(l).sort().map((n) => `${n}=${l[n]}`).join(',')}`;

function setService(name) { state.service = name; }

// Dem tang dan: inc('http_requests_total', { method: 'GET', status: 200 })
function inc(name, labels = {}, by = 1, help = '') {
  const k = keyOf(name, labels); const c = state.counters.get(k);
  if (c) c.value += by; else state.counters.set(k, { name, labels, value: by, help });
}

// Phan bo thoi gian (histogram) theo giay.
function observe(name, labels, seconds, help = '') {
  const k = keyOf(name, labels); let h = state.hists.get(k);
  if (!h) { h = { name, labels, help, counts: new Array(BUCKETS.length).fill(0), sum: 0, count: 0 }; state.hists.set(k, h); }
  h.sum += seconds; h.count += 1;
  for (let i = 0; i < BUCKETS.length; i++) if (seconds <= BUCKETS[i]) { h.counts[i] += 1; break; }
}

// Gia tri do tai thoi diem scrape (co the async), vd so ban ghi outbox chua gui: gauge('outbox_pending', 'help', async () => n)
function gauge(name, help, fn) { state.gauges.push({ name, help, fn }); }

// Do tre vong lap su kien (event loop lag): do do lech cua timer
let lag = 0;
(function tick() { const t = process.hrtime.bigint(); setTimeout(() => { lag = Number(process.hrtime.bigint() - t) / 1e9 - 0.5; if (lag < 0) lag = 0; tick(); }, 500).unref(); })();

async function render() {
  const svc = { service: state.service };
  const out = []; const seen = new Set();
  const head = (name, help, type) => { if (seen.has(name)) return; seen.add(name); out.push(`# HELP ${name} ${help || name}`, `# TYPE ${name} ${type}`); };
  for (const c of state.counters.values()) { head(c.name, c.help, 'counter'); out.push(`${c.name}${labelStr({ ...svc, ...c.labels })} ${c.value}`); }
  for (const h of state.hists.values()) {
    head(h.name, h.help, 'histogram'); let cum = 0;
    BUCKETS.forEach((b, i) => { cum += h.counts[i]; out.push(`${h.name}_bucket${labelStr({ ...svc, ...h.labels, le: b })} ${cum}`); });
    out.push(`${h.name}_bucket${labelStr({ ...svc, ...h.labels, le: '+Inf' })} ${h.count}`, `${h.name}_sum${labelStr({ ...svc, ...h.labels })} ${h.sum}`, `${h.name}_count${labelStr({ ...svc, ...h.labels })} ${h.count}`);
  }
  const mem = process.memoryUsage(); const cpu = process.cpuUsage();
  const fixed = [
    ['process_resident_memory_bytes', 'Bo nho RSS cua tien trinh', mem.rss],
    ['nodejs_heap_used_bytes', 'Bo nho heap dang dung', mem.heapUsed],
    ['process_cpu_seconds_total', 'Tong thoi gian CPU (user+system)', (cpu.user + cpu.system) / 1e6],
    ['process_uptime_seconds', 'Thoi gian tien trinh da chay', (Date.now() - state.started) / 1000],
    ['nodejs_eventloop_lag_seconds', 'Do tre vong lap su kien', lag],
  ];
  for (const [n, h, v] of fixed) { head(n, h, n.endsWith('_total') ? 'counter' : 'gauge'); out.push(`${n}${labelStr(svc)} ${v}`); }
  for (const g of state.gauges) {
    let v; try { v = await g.fn(); } catch { v = null; }
    if (typeof v === 'number' && Number.isFinite(v)) { head(g.name, g.help, 'gauge'); out.push(`${g.name}${labelStr(svc)} ${v}`); }
  }
  return `${out.join('\n')}\n`;
}

// Gan vao app Express: do moi request + mo GET /metrics. Goi dau tien (truoc cac middleware khac) de dem ca yeu cau bi chan.
function instrument(app, service) {
  setService(service);
  app.get('/metrics', async (req, res) => {
    // Yeu cau di qua proxy/tunnel (ngrok, cloudflared) luon co x-forwarded-for: khong lo metrics ra Internet.
    if (req.headers['x-forwarded-for']) return res.status(404).json({ error: 'NOT_FOUND' });
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').send(await render());
  });
  app.use((req, res, next) => {
    if (req.path === '/metrics') return next();
    const t = process.hrtime.bigint();
    res.on('finish', () => {
      const route = req.route ? `${req.baseUrl || ''}${req.route.path}` : 'khac';
      const sec = Number(process.hrtime.bigint() - t) / 1e9;
      inc('http_requests_total', { method: req.method, route, status: res.statusCode }, 1, 'So yeu cau HTTP');
      observe('http_request_duration_seconds', { method: req.method, route }, sec, 'Thoi gian xu ly yeu cau HTTP (giay)');
    });
    next();
  });
}

module.exports = { inc, observe, gauge, render, instrument, setService, BUCKETS };