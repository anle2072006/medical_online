'use strict';
// Kiem thu end-to-end qua API Gateway. Chay he thong truoc (npm run dev hoac docker compose up) roi: npm test
const BASE = process.env.BASE || 'http://localhost:8080';
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;

async function api(path, { method = 'GET', body, token } = {}) {
  const r = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
}
function check(name, cond, extra) { if (cond) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}`, extra !== undefined ? JSON.stringify(extra) : ''); } }
async function until(fn, ms = 15000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(300); } return null; }
// Thanh toan VNPay gia lap thanh cong. Neu cong yeu cau OTP: bam gui OTP roi lay ma qua endpoint kiem thu (chi co khi khong chay production);
// neu chay Docker thi dat VNPAY_REQUIRE_OTP=false cho mock-externals (xem README, muc Kiem thu).
async function payOk(txn) {
  const sent = await api(`/ext/vnpay/otp/${txn}`, { method: 'POST' });
  const o = sent.status === 200 ? await api(`/ext/vnpay/_test/otp/${txn}`) : null;
  return api(`/ext/vnpay/complete/${txn}?result=ok`, { method: 'POST', body: o && o.body && o.body.otp ? { otp: o.body.otp } : {} });
}
const run = Date.now().toString(36);
// Dang ky + xac minh email bang OTP (can chay he thong voi EXPOSE_DEV_OTP=true de dang ky tra ma OTP cho kiem thu).
// Dung token tra ve tu verify-email (khong goi login) de tiet kiem luot trong gioi han 20 lan/phut cua gateway.
const mk = async (role, name, extra = {}) => {
  const email = `${name.replace(/\s+/g, '')}.${run}@test.vn`;
  const reg = await api('/api/identity/register', { method: 'POST', body: { role, email, password: 'secret123', fullName: name, ...extra } });
  if (!reg.body.devOtp) { console.error('Dang ky khong tra devOtp. Hay chay he thong voi EXPOSE_DEV_OTP=true (xem README, muc Kiem thu).'); process.exit(2); }
  const v = await api('/api/identity/verify-email', { method: 'POST', body: { email, otp: reg.body.devOtp } });
  return { token: v.body.token, id: v.body.user.id, email };
};

(async () => {
  console.log('1. Dang ky va xac thuc bac si');
  const docA = await mk('doctor', 'BS An', { specialty: 'Răng hàm mặt', licenseNo: 'BS12345' }); // chuyen khoa rieng de dat theo chuyen khoa khong lan voi bac si mau
  const docBad = await mk('doctor', 'BS Gia', { specialty: 'Da liễu', licenseNo: 'XX99999' });
  const docRev = await mk('doctor', 'BS Thu Hoi', { specialty: 'Mắt', licenseNo: 'BS55555' });
  const p1 = await mk('patient', 'Nguyen Van A'); const p2 = await mk('patient', 'Tran Thi B'); const p3 = await mk('patient', 'Le Van C');
  const st = async (d) => (await api('/api/identity/doctors/me/status', { token: d.token })).body;
  check('bac si hop le chuyen sang active', await until(async () => (await st(docA)).status === 'active'));
  check('bac si sai giay phep bi rejected', await until(async () => (await st(docBad)).status === 'rejected'));
  check('bac si thu hoi: active truoc', await until(async () => (await st(docRev)).status === 'active'));
  check('bac si chua xac thuc khong duoc xep ca', (await api('/api/scheduling/shifts/mine', { token: docBad.token })).body.length === 0);
  const resub = await api('/api/identity/doctors/me/resubmit', { method: 'POST', token: docBad.token, body: { licenseNo: 'BS77777' } });
  check('nop lai ho so duoc chap nhan', resub.status === 200);
  check('nop lai hop le -> active', await until(async () => (await st(docBad)).status === 'active'));

  console.log('2. He thong tu xep ca va sinh slot');
  const mine = await until(async () => { const r = await api('/api/scheduling/shifts/mine', { token: docA.token }); return r.body.length >= 4 ? r.body : null; });
  check('he thong tu xep ca cho bac si vua active (khong can dang ky)', !!mine && mine.every((s) => s.status === 'APPROVED'), mine && mine.length);
  const sum = (await api('/api/scheduling/shifts/summary', { token: docA.token })).body;
  const nextWk = sum.weeks[1];
  check('tuan ke tiep duoc xep du toi thieu 30 gio (8 ca x 4 gio)', nextWk && nextWk.hours >= sum.minHours && nextWk.ok, sum);
  check('ca nam trong khung co dinh va moi ngay khong qua 8 gio', mine.every((s) => ['08:00', '13:00'].includes(s.startTime) && ['12:00', '17:00'].includes(s.endTime)) && Object.values(mine.reduce((m, s) => { m[s.date] = (m[s.date] || 0) + 1; return m; }, {})).every((n) => n <= 2));
  check('bac si khong con dang ky ca duoc (404)', (await api('/api/scheduling/shifts', { method: 'POST', token: docA.token, body: { weekday: 1, startTime: '08:00', endTime: '11:00' } })).status === 404);
  const slots = await until(async () => { const r = await api(`/api/scheduling/doctors/${docA.id}/slots`, { token: p1.token }); return r.body.length >= 6 ? r.body : null; });
  check('he thong tu sinh slot 30 phut tu ca da xep', !!slots && slots.length >= 6, slots && slots.length);
  const list = await api('/api/scheduling/doctors', { token: p1.token });
  check('benh nhan thay danh sach bac si co slot', list.body.some((d) => d.id === docA.id && d.availableCount >= 6));
  const av = await api(`/api/scheduling/availability?specialty=${encodeURIComponent('Răng hàm mặt')}`, { token: p1.token });
  check('khung gio theo chuyen khoa gop cac bac si lai', av.status === 200 && av.body.length >= 6 && av.body.every((t) => t.fee === 250000), av.body.slice(0, 2));
  const viaSpec = await api('/api/scheduling/appointments', { method: 'POST', token: p1.token, body: { specialty: 'Răng hàm mặt', date: av.body[av.body.length - 1].date, start: av.body[av.body.length - 1].start } });
  check('dat theo chuyen khoa + gio: he thong tu chon bac si', viaSpec.status === 201 && !!viaSpec.body.doctorId && viaSpec.body.specialty === 'Răng hàm mặt' && viaSpec.body.fee === 250000, viaSpec.body);
  await api(`/api/scheduling/appointments/${viaSpec.body.id}/cancel`, { method: 'POST', token: p1.token });
  check('chuyen khoa khong co bac si -> SLOT_TAKEN', (await api('/api/scheduling/appointments', { method: 'POST', token: p1.token, body: { specialty: 'Chuyên khoa không tồn tại', date: av.body[0].date, start: av.body[0].start } })).body.error === 'SLOT_TAKEN');

  console.log('3. Dat lich + thanh toan (webhook idempotent)');
  const slotA = slots[0], slotB = slots[1], slotC = slots[2], slotD = slots[3], slotE = slots[4];
  const a1 = await api('/api/scheduling/appointments', { method: 'POST', token: p1.token, body: { slotId: slotA.id } });
  check('dat lich -> pending', a1.status === 201 && a1.body.status === 'pending', a1.body);
  const clash = await api('/api/scheduling/appointments', { method: 'POST', token: p2.token, body: { slotId: slotA.id } });
  check('nguoi thu hai bi SLOT_TAKEN', clash.status === 409 && clash.body.error === 'SLOT_TAKEN', clash.body);
  const inv = await until(async () => { const r = await api(`/api/billing/invoices?appointmentId=${a1.body.id}`, { token: p1.token }); return r.body[0] && r.body[0].payUrl ? r.body[0] : null; });
  check('billing tao hoa don + duong dan VNPay qua su kien', !!inv && inv.amount === a1.body.fee && inv.amount > 0, inv);
  const txn = inv.payUrl.split('/').pop();
  await payOk(txn);
  check('thanh toan xong -> confirmed', await until(async () => (await api(`/api/scheduling/appointments/${a1.body.id}`, { token: p1.token })).body.status === 'confirmed'));
  const full = (await api(`/api/scheduling/appointments/${a1.body.id}`, { token: p1.token })).body;
  check('nhat ky FSM: pending -> confirmed', full.log.map((l) => l.to_status).join('>') === 'pending>confirmed', full.log);

  console.log('4. Thanh toan loi va thu lai');
  const a2 = (await api('/api/scheduling/appointments', { method: 'POST', token: p2.token, body: { slotId: slotB.id } })).body;
  const inv2 = await until(async () => { const r = await api(`/api/billing/invoices?appointmentId=${a2.id}`, { token: p2.token }); return r.body[0] && r.body[0].payUrl ? r.body[0] : null; });
  await api(`/ext/vnpay/complete/${inv2.payUrl.split('/').pop()}?result=fail`, { method: 'POST' });
  check('thanh toan loi -> failed', await until(async () => (await api(`/api/scheduling/appointments/${a2.id}`, { token: p2.token })).body.status === 'failed'));
  check('thu lai thanh toan -> pending', (await api(`/api/scheduling/appointments/${a2.id}/retry-payment`, { method: 'POST', token: p2.token })).status === 200);
  const inv2b = await until(async () => { const r = await api(`/api/billing/invoices?appointmentId=${a2.id}`, { token: p2.token }); return r.body[0] && r.body[0].payUrl && r.body[0].attempts === 2 ? r.body[0] : null; });
  check('billing tao lan thanh toan thu 2', !!inv2b);
  await payOk(inv2b.payUrl.split('/').pop());
  check('thu lai thanh cong -> confirmed', await until(async () => (await api(`/api/scheduling/appointments/${a2.id}`, { token: p2.token })).body.status === 'confirmed'));

  console.log('5. Kham tu xa, benh an, don thuoc dien tu');
  const early = await api(`/api/records/consultations/${a1.body.id}/complete`, { method: 'POST', token: docA.token, body: { symptoms: 'ho', diagnosis: 'cam' } });
  check('chua vao phong thi khong ghi duoc benh an', early.status === 409 && early.body.error === 'NOT_IN_PROGRESS', early.body);
  const stranger = await api(`/api/tele/sessions/${a1.body.id}/join`, { method: 'POST', token: p3.token });
  check('nguoi la khong vao duoc phong', stranger.status === 403, stranger.body);
  const j1 = await until(async () => { const r = await api(`/api/tele/sessions/${a1.body.id}/join`, { method: 'POST', token: docA.token }); return r.status === 200 ? r.body : null; });
  check('bac si vao phong Jitsi', !!j1 && j1.roomUrl.includes('/sina-clinic-'), j1);
  const j2 = await api(`/api/tele/sessions/${a1.body.id}/join`, { method: 'POST', token: p1.token });
  check('benh nhan vao cung phong', j2.status === 200 && j2.body.roomUrl === j1.roomUrl, j2.body);
  check('hai ben vao phong -> in_progress', await until(async () => (await api(`/api/scheduling/appointments/${a1.body.id}`, { token: p1.token })).body.status === 'in_progress'));
  const drugs = (await api('/api/records/drugs', { token: docA.token })).body;
  const done = await until(async () => { const r = await api(`/api/records/consultations/${a1.body.id}/complete`, { method: 'POST', token: docA.token, body: { symptoms: 'Ho, sốt nhẹ', diagnosis: 'Viêm họng', notes: 'Uống nhiều nước', items: [{ drugId: drugs[0].id, dosage: '1 viên x 3 lần/ngày', quantity: 15 }] } }); return r.status === 201 ? r : null; });
  check('ghi benh an + ke don', !!done && !!done.body.prescription, done && done.body);
  check('lich -> completed', await until(async () => (await api(`/api/scheduling/appointments/${a1.body.id}`, { token: p1.token })).body.status === 'completed'));
  const rx0 = (await api('/api/records/prescriptions/mine', { token: p1.token })).body[0];
  check('don thuoc dien tu co ma va danh sach thuoc (ISSUED)', !!rx0 && rx0.status === 'ISSUED' && rx0.items.length === 1 && rx0.code.startsWith('RX-'), rx0);
  check('nguoi khac khong danh dau nhan thuoc duoc', (await api(`/api/records/prescriptions/${rx0.id}/collect`, { method: 'POST', token: p2.token })).status === 409);
  check('benh nhan tu nhan thuoc o co so gan nhat -> COLLECTED', (await api(`/api/records/prescriptions/${rx0.id}/collect`, { method: 'POST', token: p1.token })).status === 200 && (await api('/api/records/prescriptions/mine', { token: p1.token })).body[0].status === 'COLLECTED');
  check('khong danh dau nhan thuoc lan hai', (await api(`/api/records/prescriptions/${rx0.id}/collect`, { method: 'POST', token: p1.token })).status === 409);
  const recs = (await api('/api/records/records/mine', { token: p1.token })).body;
  check('benh an theo FHIR Encounter + MedicationRequest', recs[0] && recs[0].fhir.encounter.resourceType === 'Encounter' && recs[0].fhir.medicationRequests[0].resourceType === 'MedicationRequest', recs[0]);
  check('bac si khac khong xem duoc ho so', (await api(`/api/records/records/patient/${p1.id}`, { token: docBad.token })).status === 403);
  check('bac si co lich hen xem duoc ho so', (await api(`/api/records/records/patient/${p1.id}`, { token: docA.token })).status === 200);
  const logs = (await api('/api/records/access-logs/mine', { token: p1.token })).body;
  check('benh nhan thay ai da truy cap ho so', logs.some((l) => l.action === 'VIEW_RECORDS'), logs);

  console.log('6. Huy lich, hoan tien (Saga), doi lich');
  const a3 = (await api('/api/scheduling/appointments', { method: 'POST', token: p3.token, body: { slotId: slotC.id } })).body;
  const inv3 = await until(async () => { const r = await api(`/api/billing/invoices?appointmentId=${a3.id}`, { token: p3.token }); return r.body[0] && r.body[0].payUrl ? r.body[0] : null; });
  await payOk(inv3.payUrl.split('/').pop());
  await until(async () => (await api(`/api/scheduling/appointments/${a3.id}`, { token: p3.token })).body.status === 'confirmed');
  const rs = await api(`/api/scheduling/appointments/${a3.id}/reschedule`, { method: 'POST', token: p3.token, body: { slotId: slotD.id } });
  check('doi lich sang slot moi', rs.status === 200 && rs.body.start === slotD.start && rs.body.status === 'confirmed', rs.body);
  const freed = (await api(`/api/scheduling/doctors/${docA.id}/slots`, { token: p3.token })).body;
  check('slot cu duoc tra lai', freed.some((s) => s.id === slotC.id));
  const rs2 = await api(`/api/scheduling/appointments/${a3.id}/reschedule`, { method: 'POST', token: p3.token, body: { slotId: slotA.id } });
  check('doi sang slot da co nguoi -> loi, giu lich cu', rs2.status === 409, rs2.body);
  const cancel = await api(`/api/scheduling/appointments/${a3.id}/cancel`, { method: 'POST', token: p3.token });
  check('huy truoc >24h hoan 100%', cancel.body.refundPercent === 100, cancel.body);
  check('cancelled -> refunding -> refunded', await until(async () => (await api(`/api/scheduling/appointments/${a3.id}`, { token: p3.token })).body.status === 'refunded'));
  const hist = (await api(`/api/scheduling/appointments/${a3.id}`, { token: p3.token })).body.log.map((l) => l.to_status).join('>');
  check('nhat ky Saga day du', hist === 'pending>confirmed>rescheduled>confirmed>cancelled>refunding>refunded', hist);

  console.log('7. Bac si nghi phep -> huy hang loat + hoan tien');
  const a4 = (await api('/api/scheduling/appointments', { method: 'POST', token: p3.token, body: { slotId: slotE.id } })).body;
  const inv4 = await until(async () => { const r = await api(`/api/billing/invoices?appointmentId=${a4.id}`, { token: p3.token }); return r.body[0] && r.body[0].payUrl ? r.body[0] : null; });
  await payOk(inv4.payUrl.split('/').pop());
  await until(async () => (await api(`/api/scheduling/appointments/${a4.id}`, { token: p3.token })).body.status === 'confirmed');
  const leave = await api('/api/scheduling/leaves', { method: 'POST', token: docA.token, body: { fromDate: slotE.date, toDate: slotE.date } });
  check('nghi phep duoc tu duyet', leave.status === 201, leave.body);
  check('lich bi anh huong: hoan 100% (khong co bac si khac cung chuyen khoa roi) hoac duoc chuyen cho bac si khac', await until(async () => { const a = (await api(`/api/scheduling/appointments/${a4.id}`, { token: p3.token })).body; return (a.status === 'refunded' && a.cancelledBy === 'DOCTOR' && a.refundPercent === 100) || (a.status === 'confirmed' && a.doctorId !== docA.id); }));
  check('slot trong bi khoa', (await api(`/api/scheduling/doctors/${docA.id}/slots`, { token: p3.token })).body.every((s) => s.date !== slotE.date));
  check('trung ky nghi -> LEAVE_OVERLAP', (await api('/api/scheduling/leaves', { method: 'POST', token: docA.token, body: { fromDate: slotE.date, toDate: slotE.date } })).body.error === 'LEAVE_OVERLAP');

  console.log('8. Giay phep bi thu hoi -> khoa tu dong');
  await api('/ext/verify/revoke/BS55555', { method: 'POST' });
  check('giay phep bi thu hoi -> deactivated', await until(async () => (await st(docRev)).status === 'deactivated', 20000));

  console.log('9. Thong bao');
  const n = (await api('/api/notify/notifications/mine', { token: p1.token })).body;
  check('benh nhan nhan thong bao tu cac su kien', n.items.length >= 4 && n.items.some((i) => i.type === 'appointment.confirmed'), n.items.map((i) => i.type));
  const nd = (await api('/api/notify/notifications/mine', { token: docBad.token })).body;
  check('bac si nhan thong bao xac thuc', nd.items.some((i) => i.type === 'doctor.verified') && nd.items.some((i) => i.type === 'doctor.rejected'), nd.items.map((i) => i.type));

  console.log('10. Bao mat');
  check('khong token -> 401', (await api('/api/scheduling/doctors')).status === 401);
  check('benh nhan khong xem duoc lich lam cua bac si -> 403', (await api('/api/scheduling/shifts/mine', { token: p1.token })).status === 403);
  check('webhook/internal khong lo ra ngoai gateway', (await api('/api/billing/webhooks/vnpay-ipn', { method: 'POST', body: {} })).status === 404);

  console.log('11b. Refresh token (B3)');
  const rtU = p1; // dung lai tai khoan co san de tiet kiem luot dang ky/dang nhap
  const rtLogin = await api('/api/identity/login', { method: 'POST', body: { email: rtU.email, password: 'secret123' } });
  const rt1 = rtLogin.body.refreshToken;
  check('login tra refreshToken 64 ky tu', typeof rt1 === 'string' && rt1.length === 64);
  const rf = await api('/api/identity/refresh', { method: 'POST', body: { refreshToken: rt1 } });
  check('refresh doi duoc access token moi va refresh token moi', rf.status === 200 && rf.body.token && rf.body.refreshToken && rf.body.refreshToken !== rt1);
  check('access token moi dung duoc', (await api('/api/identity/me', { token: rf.body.token })).status === 200);
  const reuse = await api('/api/identity/refresh', { method: 'POST', body: { refreshToken: rt1 } });
  check('dung lai refresh token cu -> 401 INVALID_REFRESH', reuse.status === 401 && reuse.body.error === 'INVALID_REFRESH');
  check('dung lai token cu thu hoi ca chuoi: token moi cung het hieu luc', (await api('/api/identity/refresh', { method: 'POST', body: { refreshToken: rf.body.refreshToken } })).status === 401);
  const rt3 = (await api('/api/identity/login', { method: 'POST', body: { email: rtU.email, password: 'secret123' } })).body.refreshToken;
  await api('/api/identity/logout', { method: 'POST', body: { refreshToken: rt3 } });
  check('sau logout refresh token bi thu hoi', (await api('/api/identity/refresh', { method: 'POST', body: { refreshToken: rt3 } })).status === 401);
  check('refresh token sai dinh dang -> 400', (await api('/api/identity/refresh', { method: 'POST', body: { refreshToken: 'abc' } })).status === 400);

  console.log('11. Xac minh email (OTP) va gioi han du lieu nhap');
  const em = `otp.${run}@test.vn`; const reg = { role: 'patient', email: em, password: 'secret123', fullName: 'Nguoi Moi' };
  const r0 = await api('/api/identity/register', { method: 'POST', body: reg });
  check('dang ky tra ve verificationRequired', r0.status === 201 && r0.body.verificationRequired === true && !!r0.body.devOtp, r0.body);
  const lg = await api('/api/identity/login', { method: 'POST', body: { email: em, password: 'secret123' } });
  check('chua xac minh email -> khong dang nhap duoc (403 EMAIL_NOT_VERIFIED)', lg.status === 403 && lg.body.error === 'EMAIL_NOT_VERIFIED', lg.body);
  const bad = await api('/api/identity/verify-email', { method: 'POST', body: { email: em, otp: r0.body.devOtp === '000000' ? '111111' : '000000' } });
  check('OTP sai -> BAD_OTP', bad.status === 400 && bad.body.error === 'BAD_OTP', bad.body);
  const ok = await api('/api/identity/verify-email', { method: 'POST', body: { email: em, otp: r0.body.devOtp } });
  check('OTP dung -> kich hoat va tra token', ok.status === 200 && !!ok.body.token, ok.body);
  check('xac minh xong dang nhap duoc ngay', (await api('/api/identity/me', { token: ok.body.token })).status === 200);
  check('dung lai OTP da dung bi tu choi', (await api('/api/identity/verify-email', { method: 'POST', body: { email: em, otp: r0.body.devOtp } })).status === 400);
  check('ten 200 ky tu -> INVALID_FIELD', (await api('/api/identity/register', { method: 'POST', body: { ...reg, email: `a.${run}@test.vn`, fullName: 'x'.repeat(200) } })).body.error === 'INVALID_FIELD');
  check('email a@b@c.d -> INVALID_EMAIL', (await api('/api/identity/register', { method: 'POST', body: { ...reg, email: 'a@b@c.d' } })).body.error === 'INVALID_EMAIL');
  const big = await api('/api/identity/register', { method: 'POST', body: { ...reg, fullName: 'x'.repeat(200 * 1024) } });
  check('body 200KB -> 413 PAYLOAD_TOO_LARGE', big.status === 413 && big.body.error === 'PAYLOAD_TOO_LARGE', big.body);
  check('NoSQL injection o login bi chan', (await api('/api/identity/login', { method: 'POST', body: { email: { $gt: '' }, password: 'x' } })).status === 400);
  check('benh an: trieu chung qua dai -> INVALID_FIELD', (await api(`/api/records/consultations/${a1.body.id}/complete`, { method: 'POST', token: docA.token, body: { symptoms: 'x'.repeat(5000), diagnosis: 'y' } })).status === 400);
  let limited = 0; for (let i = 0; i < 30 && !limited; i++) { const r = await api('/api/identity/login', { method: 'POST', body: { email: `no.${run}@test.vn`, password: 'wrong-pass' } }); if (r.status === 429) limited = i + 1; }
  check('dang nhap sai lien tuc bi gioi han 429 (toi da 20 lan/phut/IP)', limited > 0 && limited <= 21, limited);
  check('429 khong anh huong API khac (gateway van tra loi)', (await api('/api/health')).status === 200);

  console.log('12. Phan trang');
  const pgR = await fetch(`${BASE}/api/scheduling/appointments/mine?limit=1&page=1`, { headers: { authorization: `Bearer ${p3.token}` } });
  const pgBody = await pgR.json();
  check('phan trang: limit=1 chi tra 1 muc, kem X-Total-Count', pgR.status === 200 && pgBody.length === 1 && Number(pgR.headers.get('x-total-count')) >= 2, pgBody.length);

  console.log(`\nKet qua: ${pass} dat, ${fail} loi`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });