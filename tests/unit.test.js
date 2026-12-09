'use strict';
// Unit test logic loi (khong can MongoDB/RabbitMQ). Chay: npm run test:unit
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../common/rules');

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const NOW = new Date('2026-11-22T09:00:00').getTime(); // Chu nhat
const day = (n) => { const d = new Date(NOW); d.setDate(d.getDate() + n); return d; };
// Ca hop le mac dinh: thu 2 hang tuan, 08:00-11:00, bat dau tu ngay mai +2 de >24h
const mkShift = (over = {}) => ({ weekday: day(3).getDay(), startTime: '08:00', endTime: '11:00', startDate: ymd(day(3)), ...over });
const rule = (over = {}, ctx = {}) => R.checkShiftRules({ doctorStatus: 'active', shift: mkShift(over), sameDay: [], now: NOW, ...ctx });

// ===== 5 luat duyet ca =====
test('luat 0: ca hop le duoc duyet', () => assert.equal(rule(), null));
for (const st of ['registered', 'verifying', 'rejected', 'suspended', 'on_leave', 'deactivated', undefined]) {
  test(`DOCTOR_NOT_VERIFIED khi ho so bac si la ${st}`, () => assert.equal(rule({}, { doctorStatus: st }), 'DOCTOR_NOT_VERIFIED'));
}
test('OUT_OF_HOURS: bat dau truoc 07:00', () => assert.equal(rule({ startTime: '06:30' }), 'OUT_OF_HOURS'));
test('OUT_OF_HOURS: ket thuc sau 20:00', () => assert.equal(rule({ endTime: '20:30' }), 'OUT_OF_HOURS'));
test('OUT_OF_HOURS: gio bat dau >= gio ket thuc', () => assert.equal(rule({ startTime: '10:00', endTime: '10:00' }), 'OUT_OF_HOURS'));
test('07:00 den 20:00 nam trong gio hoat dong (nhung 13h vuot gioi han 8h)', () => assert.equal(rule({ startTime: '07:00', endTime: '20:00' }), 'OVER_LIMIT'));
test('SHIFT_OVERLAP: giao nhau voi ca cung thu', () => assert.equal(rule({ startTime: '10:00', endTime: '12:00' }, { sameDay: [{ start_time: '08:00', end_time: '11:00' }] }), 'SHIFT_OVERLAP'));
test('ca ke nhau (11:00 den 12:00) khong bi coi la trung', () => assert.equal(rule({ startTime: '11:00', endTime: '12:00' }, { sameDay: [{ start_time: '08:00', end_time: '11:00' }] }), null));
test('OVER_LIMIT: tong hon 8 gio trong ngay', () => assert.equal(rule({ startTime: '14:00', endTime: '20:00' }, { sameDay: [{ start_time: '08:00', end_time: '11:00' }] }), 'OVER_LIMIT')); // 3h + 6h = 9h
test('dung 8 gio van duoc duyet', () => assert.equal(rule({ startTime: '15:00', endTime: '20:00' }, { sameDay: [{ start_time: '08:00', end_time: '11:00' }] }), null));
test('TOO_LATE: lan dau dien ra chua toi 24 gio', () => assert.equal(rule({ weekday: day(0).getDay(), startDate: ymd(day(0)), startTime: '15:00', endTime: '17:00' }), 'TOO_LATE'));
test('dung 24 gio truoc van duoc duyet', () => assert.equal(rule({ weekday: day(1).getDay(), startDate: ymd(day(1)), startTime: '09:00', endTime: '11:00' }), null));
test('thu tu uu tien: chua xac thuc thang ca ngoai gio', () => assert.equal(rule({ startTime: '05:00' }, { doctorStatus: 'rejected' }), 'DOCTOR_NOT_VERIFIED'));
test('thu tu uu tien: ngoai gio thang trung ca', () => assert.equal(rule({ startTime: '05:00' }, { sameDay: [{ start_time: '04:00', end_time: '09:00' }] }), 'OUT_OF_HOURS'));
test('firstOccurrence tim dung thu ke tu startDate', () => {
  const s = mkShift({ startDate: ymd(day(0)), weekday: day(2).getDay() });
  assert.equal(ymd(R.firstOccurrence(s)), ymd(day(2)));
});

// ===== Ty le hoan tien =====
const H = 36e5;
test('huy truoc >= 24h hoan 100%', () => { assert.equal(R.refundPercent(NOW + 24 * H, NOW), 100); assert.equal(R.refundPercent(NOW + 72 * H, NOW), 100); });
test('huy tu 2h den duoi 24h hoan 50%', () => { assert.equal(R.refundPercent(NOW + 24 * H - 1, NOW), 50); assert.equal(R.refundPercent(NOW + 2 * H, NOW), 50); });
test('huy trong 2h cuoi khong hoan', () => { assert.equal(R.refundPercent(NOW + 2 * H - 1, NOW), 0); assert.equal(R.refundPercent(NOW + 1, NOW), 0); });
test('qua gio hen khong hoan', () => assert.equal(R.refundPercent(NOW - H, NOW), 0));
test('so tien hoan lam tron', () => { assert.equal(R.refundAmount(200000, 50), 100000); assert.equal(R.refundAmount(200001, 50), 100001); assert.equal(R.refundAmount(200000, 100), 200000); assert.equal(R.refundAmount(200000, 0), 0); });

// ===== FSM lich hen =====
test('duong di hanh phuc: pending > confirmed > in_progress > completed', () => {
  assert.ok(R.canTransition('pending', 'confirmed') && R.canTransition('confirmed', 'in_progress') && R.canTransition('in_progress', 'completed'));
});
test('Saga hoan tien: cancelled > refunding > refunded', () => {
  assert.ok(R.canTransition('confirmed', 'cancelled') && R.canTransition('cancelled', 'refunding') && R.canTransition('refunding', 'refunded'));
});
test('doi lich: confirmed > rescheduled > confirmed', () => assert.ok(R.canTransition('confirmed', 'rescheduled') && R.canTransition('rescheduled', 'confirmed')));
test('thanh toan loi roi thu lai: pending > failed > pending', () => assert.ok(R.canTransition('pending', 'failed') && R.canTransition('failed', 'pending')));
test('trang thai cuoi khong chuyen di dau duoc', () => {
  assert.deepEqual([...R.TERMINAL].sort(), ['completed', 'no_show', 'refunded']);
  for (const t of R.TERMINAL) for (const to of Object.keys(R.APPT_FSM)) assert.equal(R.canTransition(t, to), false, `${t} > ${to}`);
});
test('khong the nhay coc', () => {
  assert.equal(R.canTransition('pending', 'completed'), false);
  assert.equal(R.canTransition('pending', 'in_progress'), false);
  assert.equal(R.canTransition('completed', 'cancelled'), false);
  assert.equal(R.canTransition('refunded', 'refunding'), false);
  assert.equal(R.canTransition('in_progress', 'cancelled'), false);
});
test('moi trang thai dich deu la trang thai da khai bao', () => {
  for (const [from, tos] of Object.entries(R.APPT_FSM)) for (const to of tos) assert.ok(to in R.APPT_FSM, `${from} > ${to}`);
});

// ===== Optimistic locking: mo phong dung ngu nghia cap nhat co dieu kien nguyen tu cua MongoDB =====
function fakeSlots(initial) {
  const rows = new Map(initial.map((s) => [s.id, { ...s }]));
  return {
    rows,
    get: async (id) => ({ ...rows.get(id) }),
    update: async (f, upd) => { // doc va ghi trong cung mot buoc dong bo = nguyen tu, giong updateOne cua MongoDB tren mot document
      await Promise.resolve(); // nhuong luot de cac yeu cau dong thoi xen ke nhau
      const r = rows.get(f.id);
      if (!r || r.status !== f.status || r.version !== f.version) return 0;
      Object.assign(r, upd.$set); r.version += upd.$inc.version; return 1;
    },
  };
}
test('20 yeu cau dong thoi cung mot slot: dung 1 thanh cong', async () => {
  const slots = fakeSlots([{ id: 's1', status: 'AVAILABLE', version: 0, hold_appt: null }]);
  const snapshot = await slots.get('s1'); // ca 20 nguoi cung doc version 0
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => R.holdSlot(slots, snapshot, `a${i}`)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results.filter((x) => !x).length, 19);
  const row = slots.rows.get('s1');
  assert.equal(row.status, 'HELD'); assert.equal(row.version, 1); assert.match(row.hold_appt, /^a\d+$/);
});
test('slot da HELD thi nguoi den sau bi tu choi du doc dung version', async () => {
  const slots = fakeSlots([{ id: 's1', status: 'HELD', version: 3, hold_appt: 'x' }]);
  assert.equal(await R.holdSlot(slots, { id: 's1', version: 3 }, 'y'), false);
});
test('doc version cu (slot da qua tay nguoi khac roi duoc tra lai) thi bi tu choi', async () => {
  const slots = fakeSlots([{ id: 's1', status: 'AVAILABLE', version: 2, hold_appt: null }]);
  assert.equal(await R.holdSlot(slots, { id: 's1', version: 0 }, 'y'), false);
  assert.equal(await R.holdSlot(slots, { id: 's1', version: 2 }, 'y'), true);
});
test('nhieu slot khac nhau khong anh huong nhau', async () => {
  const slots = fakeSlots([0, 1, 2].map((i) => ({ id: `s${i}`, status: 'AVAILABLE', version: 0, hold_appt: null })));
  const r = await Promise.all([0, 1, 2].map((i) => R.holdSlot(slots, { id: `s${i}`, version: 0 }, `a${i}`)));
  assert.deepEqual(r, [true, true, true]);
});


// ===== Transactional outbox (B6): su kien khong mat khi RabbitMQ loi =====
const { createOutbox } = require('../common/outbox');
function fakeOutbox() { // mo phong collection toi thieu cua wrapCol
  const rows = [];
  const match = (r, f) => Object.entries(f).every(([k, v]) => r[k] === v);
  return {
    rows,
    insert: async (d) => { rows.push({ ...d }); },
    all: async (f, { sort, limit } = {}) => { let l = rows.filter((r) => match(r, f)); if (sort) l = l.sort((a, b) => a.seq - b.seq); return l.slice(0, limit || l.length).map((r) => ({ ...r })); },
    set: async (f, s) => { const r = rows.find((x) => match(x, f)); if (r) Object.assign(r, s); },
    update: async (f, u) => { const r = rows.find((x) => match(x, f)); if (r && u.$inc) for (const [k, v] of Object.entries(u.$inc)) r[k] += v; },
    del: async () => 0,
  };
}
const ev = (id) => ({ id, type: 'x.' + id, data: {} });
const settle = () => new Promise((r) => setTimeout(r, 20));

test('outbox: gui thanh cong thi danh dau da gui, dung thu tu', async () => {
  const col = fakeOutbox(); const sent = [];
  const ob = createOutbox({ col, send: async (m) => { sent.push(m.id); } });
  await ob.add(ev('a')); await ob.add(ev('b')); await ob.add(ev('c')); await settle();
  assert.deepEqual(sent, ['a', 'b', 'c']);
  assert.ok(col.rows.every((r) => r.sent === true));
});
test('outbox: broker loi thi su kien van con trong outbox, khoi phuc thi gui lai, khong mat', async () => {
  const col = fakeOutbox(); const sent = []; let down = true;
  const ob = createOutbox({ col, send: async (m) => { if (down) throw new Error('rabbitmq down'); sent.push(m.id); } });
  await ob.add(ev('a')); await ob.add(ev('b')); await settle();
  assert.deepEqual(sent, []);
  assert.deepEqual(col.rows.map((r) => r.sent), [false, false]);
  assert.ok(col.rows[0].attempts >= 1);
  down = false; await ob.flush();
  assert.deepEqual(sent, ['a', 'b']);
});
test('outbox: loi giua chung giu nguyen thu tu (khong gui b truoc a)', async () => {
  const col = fakeOutbox(); const sent = []; let failA = true;
  const ob = createOutbox({ col, send: async (m) => { if (m.id === 'a' && failA) { failA = false; throw new Error('loi 1 lan'); } sent.push(m.id); } });
  await ob.add(ev('a')); await ob.add(ev('b')); await settle();
  assert.deepEqual(sent, []);       // a loi nen b khong duoc vuot len
  await ob.flush(); assert.deepEqual(sent, ['a', 'b']);
});
test('outbox: service khoi dong lai (instance moi) gui not cac su kien con ton', async () => {
  const col = fakeOutbox(); const sent = [];
  const dead = createOutbox({ col, send: async () => { throw new Error('chet'); } });
  await dead.add(ev('a')); await settle();
  const fresh = createOutbox({ col, send: async (m) => { sent.push(m.id); } });
  await fresh.flush(); assert.deepEqual(sent, ['a']);
});
test('outbox: da gui roi thi khong gui lai', async () => {
  const col = fakeOutbox(); const sent = [];
  const ob = createOutbox({ col, send: async (m) => { sent.push(m.id); } });
  await ob.add(ev('a')); await settle(); await ob.flush(); await ob.flush();
  assert.deepEqual(sent, ['a']);
});


// ===== Dau vao ca lam (khong treo service, khong lot gio/ngay gia) =====
const { validWeekday, validTime, validDate, firstOccurrence: firstOcc } = require('../common/rules');
test('validWeekday: chi nhan so nguyen 0..6', () => {
  for (const w of [0, 1, 6]) assert.equal(validWeekday(w), true);
  for (const w of [1.5, -1, 7, NaN, '1', null, undefined]) assert.equal(validWeekday(w), false);
});
test('validTime: 08:75 va 09:99 bi tu choi, 00:00 den 23:59 hop le', () => {
  for (const t of ['08:00', '23:59', '00:00', '07:30']) assert.equal(validTime(t), true);
  for (const t of ['08:75', '09:99', '24:00', '8:00', '', null, 123]) assert.equal(validTime(t), false);
});
test('validDate: ngay khong co that bi tu choi', () => {
  assert.equal(validDate('2026-12-31'), true);
  for (const d of ['2026-02-31', '2026-13-01', '2026-00-10', '2026-12-32', 'abc', '', null]) assert.equal(validDate(d), false);
});
test('firstOccurrence: weekday 1.5 nem loi ngay lap tuc thay vi lap vo han', () => {
  assert.throws(() => firstOcc({ startDate: '2026-12-05', weekday: 1.5, startTime: '08:00' }), RangeError);
  assert.throws(() => firstOcc({ startDate: '2026-02-31', weekday: 1, startTime: '08:00' }), RangeError);
});

// ===== Outbox khong de lai OTP sau khi gui =====
test('outbox: scrub xoa OTP trong ban ghi sau khi da gui', async () => {
  const col = fakeOutbox(); const sent = [];
  const ob = createOutbox({ col, send: async (m) => { sent.push(m.data.otp); }, scrub: (m) => (m.data.otp ? { ...m, data: { ...m.data, otp: '[da xoa]' } } : m) });
  await ob.add({ id: 'x', type: 'user.otp_issued', data: { otp: '123456' } }); await settle();
  assert.deepEqual(sent, ['123456']);              // email van nhan duoc ma that
  assert.equal(col.rows[0].msg.data.otp, '[da xoa]'); // nhung outbox khong con giu ma
  assert.equal(col.rows[0].sent, true);
});

// ---------- Metrics Prometheus (giam sat) ----------
const M = require('../common/metrics');
const metricsApp = () => { // app Express gia: chi ghi lai handler/middleware da dang ky
  const routes = {}; const mws = [];
  return { routes, mws, get: (p, fn) => { routes[p] = fn; }, use: (fn) => mws.push(fn) };
};
const fakeRes = () => { const r = { code: 200, headers: {}, body: null, handlers: {} }; r.set = (k, v) => { r.headers[k] = v; return r; }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.send = (b) => { r.body = b; return r; }; r.on = (e, fn) => { r.handlers[e] = fn; }; r.statusCode = 200; return r; };

test('metrics: dem va histogram duoc xuat dung dinh dang Prometheus', async () => {
  M.setService('demo');
  M.inc('ut_total', { type: 'a"b' }, 2, 'thu'); M.inc('ut_total', { type: 'a"b' });
  M.observe('ut_seconds', { route: '/x' }, 0.03); M.observe('ut_seconds', { route: '/x' }, 2);
  M.gauge('ut_gauge', 'thu gauge', async () => 7);
  const t = await M.render();
  assert.match(t, /# TYPE ut_total counter/);
  assert.match(t, /ut_total\{service="demo",type="a\\"b"\} 3/);            // gop dung, thoat dau nhay kep
  assert.match(t, /ut_seconds_bucket\{service="demo",route="\/x",le="0\.05"\} 1/);   // 0.03 nam trong bucket 0.05
  assert.match(t, /ut_seconds_bucket\{service="demo",route="\/x",le="2\.5"\} 2/);    // tich luy
  assert.match(t, /ut_seconds_bucket\{service="demo",route="\/x",le="\+Inf"\} 2/);
  assert.match(t, /ut_seconds_count\{service="demo",route="\/x"\} 2/);
  assert.match(t, /ut_gauge\{service="demo"\} 7/);
  assert.match(t, /process_resident_memory_bytes\{service="demo"\} \d+/);
});

test('metrics: /metrics an khi yeu cau di qua proxy (x-forwarded-for); middleware dem theo route va ma trang thai', async () => {
  const app = metricsApp(); M.instrument(app, 'demo2');
  const a = fakeRes(); await app.routes['/metrics']({ headers: {} }, a);
  assert.equal(a.code, 200); assert.match(a.headers['Content-Type'], /text\/plain/);
  const b = fakeRes(); await app.routes['/metrics']({ headers: { 'x-forwarded-for': '1.2.3.4' } }, b);
  assert.equal(b.code, 404);                       // qua ngrok/cloudflared: khong lo metrics
  const res = fakeRes(); res.statusCode = 429;
  app.mws[0]({ path: '/api/x', method: 'GET', route: { path: '/api/:service/*' }, baseUrl: '' }, res, () => {});
  res.handlers.finish();
  const t = await M.render();
  assert.match(t, /http_requests_total\{service="demo2",method="GET",route="\/api\/:service\/\*",status="429"\} 1/);
  assert.match(t, /http_request_duration_seconds_count\{service="demo2",method="GET",route="\/api\/:service\/\*"\} 1/);
});

// ----- He thong tu xep ca theo tuan, chon bac si, bao ban dot xuat -----
const sh = (doctor_id, start_time, end_time, status = 'APPROVED') => ({ doctor_id, start_time, end_time, status });
test('weeklyMinutes: chi cong ca APPROVED', () => {
  assert.equal(R.weeklyMinutes([sh('a', '08:00', '12:00'), sh('a', '13:00', '17:00'), sh('a', '18:00', '19:00', 'REJECTED'), sh('a', '09:00', '10:00', 'CANCELLED')]), 480);
});
const WEEK = '2030-01-07'; // thu Hai
const NOW0 = new Date('2030-01-01T00:00:00').getTime(); // truoc tuan xep ca hon 24 gio
const asExisting = (list) => list.map((x) => ({ doctor_id: x.doctorId, specialty: x.specialty, date: x.date, template: x.template, status: 'APPROVED' }));
const minutesOf = (list, id) => list.filter((x) => x.doctorId === id).reduce((m, x) => m + (R.SHIFT_TEMPLATES.find((t) => t.key === x.template) ? 240 : 0), 0);
test('khung ca co dinh 4 gio, 8 ca = 32 gio >= 30 gio toi thieu', () => {
  assert.equal(R.TARGET_BLOCKS, 8);
  assert.ok(R.TARGET_BLOCKS * 240 >= R.MIN_WEEKLY_MIN);
});
test('buildRoster: moi bac si duoc xep du 8 ca (32 gio), khong trung ca, toi da 8 gio moi ngay, trong gio hoat dong', () => {
  const r = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }, { id: 'b', specialty: 'X' }, { id: 'c', specialty: 'Y' }], now: NOW0 });
  for (const id of ['a', 'b', 'c']) {
    const mine = r.filter((x) => x.doctorId === id);
    assert.equal(mine.length, 8); assert.ok(minutesOf(r, id) >= R.MIN_WEEKLY_MIN);
    assert.equal(new Set(mine.map((x) => `${x.date}|${x.template}`)).size, 8);
    const perDay = {}; mine.forEach((x) => { perDay[x.date] = (perDay[x.date] || 0) + 240; });
    assert.ok(Object.values(perDay).every((m) => m <= 480));
    assert.ok(mine.every((x) => x.startTime >= '07:00' && x.endTime <= '20:00' && x.weekday >= 1 && x.weekday <= 6));
  }
});
test('buildRoster: hai bac si cung chuyen khoa phu deu ca, moi khung deu co it nhat mot nguoi', () => {
  const r = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }, { id: 'b', specialty: 'X' }], now: NOW0 });
  const cover = {}; r.forEach((x) => { const k = `${x.date}|${x.template}`; cover[k] = (cover[k] || 0) + 1; });
  assert.equal(Object.keys(cover).length, 12);              // 6 ngay x 2 khung deu co nguoi truc
  assert.ok(Object.values(cover).every((n) => n >= 1 && n <= 2));
});
test('buildRoster: chay lai tren ket qua da co thi khong xep them (on dinh)', () => {
  const docs = [{ id: 'a', specialty: 'X' }, { id: 'b', specialty: 'X' }];
  const r = R.buildRoster({ weekStart: WEEK, doctors: docs, now: NOW0 });
  assert.equal(R.buildRoster({ weekStart: WEEK, doctors: docs, existing: asExisting(r), now: NOW0 }).length, 0);
});
test('buildRoster: bac si moi vao giua tuan chi duoc bo sung phan con thieu', () => {
  const first = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }], now: NOW0 });
  const more = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }, { id: 'b', specialty: 'X' }], existing: asExisting(first), now: NOW0 });
  assert.equal(more.filter((x) => x.doctorId === 'a').length, 0);
  assert.equal(more.filter((x) => x.doctorId === 'b').length, 8);
});
test('buildRoster: khong xep vao ngay nghi phep', () => {
  const r = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }], leaves: [{ doctor_id: 'a', from_date: '2030-01-07', to_date: '2030-01-09' }], now: NOW0 });
  assert.ok(r.every((x) => x.date > '2030-01-09'));
  assert.equal(r.length, 6);                                 // chi con Thu Nam den Thu Bay: 3 ngay x 2 ca
});
test('buildRoster: nghi ca tuan thi khong xep, ca bat dau trong vong 24 gio cung khong xep', () => {
  assert.equal(R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }], leaves: [{ doctor_id: 'a', from_date: '2030-01-07', to_date: '2030-01-12' }], now: NOW0 }).length, 0);
  const now = new Date('2030-01-07T07:00:00').getTime();    // Thu Hai 07:00: ca sang Thu Hai (08:00) con chua toi 24 gio, ca chieu Thu Hai cung vay
  const r = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }], now });
  assert.ok(!r.some((x) => x.date === '2030-01-07'));
  assert.equal(r.length, 8);                                 // van du 8 ca tu cac ngay con lai
});
test('buildRoster: dem ca da co, chi bo sung cho du muc tieu', () => {
  const ex = [{ doctor_id: 'a', specialty: 'X', date: '2030-01-07', template: 'SANG', status: 'APPROVED' }, { doctor_id: 'a', specialty: 'X', date: '2030-01-08', template: 'SANG', status: 'CANCELLED' }];
  const r = R.buildRoster({ weekStart: WEEK, doctors: [{ id: 'a', specialty: 'X' }], existing: ex, now: NOW0 });
  assert.equal(r.length, 7);                                 // ca CANCELLED khong tinh
});
test('feeFor: phi theo chuyen khoa, chuyen khoa la dung muc mac dinh', () => {
  assert.equal(R.feeFor('Tim mạch'), 300000); assert.equal(R.feeFor('Khoa la'), R.DEFAULT_FEE);
});
test('rosterWeeks / mondayOf: tuan bat dau vao thu Hai', () => {
  assert.equal(R.mondayOf(new Date('2026-12-06T10:00:00')), '2026-11-30');      // Chu nhat thuoc tuan truoc
  assert.equal(R.mondayOf(new Date('2026-12-07T00:00:00')), '2026-12-07');
  assert.deepEqual(R.rosterWeeks(new Date('2026-12-09T10:00:00'), 3), ['2026-12-07', '2026-12-14', '2026-12-21']);
});
test('rankDoctors: bac si it lich nhat trong ngay duoc chon truoc, hoa thi theo id', () => {
  const c = [{ id: '1', doctor_id: 'b' }, { id: '2', doctor_id: 'a' }, { id: '3', doctor_id: 'c' }];
  assert.deepEqual(R.rankDoctors(c, new Map([['a', 3], ['b', 1], ['c', 1]])).map((s) => s.doctor_id), ['b', 'c', 'a']);
  assert.deepEqual(R.rankDoctors(c).map((s) => s.doctor_id), ['a', 'b', 'c']);
});
test('excuseDecision: 2 lan dau duoc mien, tu lan 3 tinh la vang', () => {
  assert.equal(R.excuseDecision(0), 'EXCUSED'); assert.equal(R.excuseDecision(1), 'EXCUSED');
  assert.equal(R.excuseDecision(2), 'COUNTED'); assert.equal(R.excuseDecision(5), 'COUNTED');
});
test('ly do bao ban hop le', () => { assert.deepEqual(R.EXCUSE_REASONS, ['EMERGENCY', 'SICK', 'FAMILY', 'OTHER']); });