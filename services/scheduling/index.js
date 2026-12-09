'use strict';
// Scheduling (scheduling_db, MongoDB): he thong tu xep ca theo tuan, sinh slot, nghi phep, dat lich theo chuyen khoa + gio (he thong chon bac si), huy/doi lich, FSM lich hen.
// Khong dung giao dich da tai lieu: moi buoc la mot cap nhat nguyen tu tren mot document (claim/optimistic lock).
const C = require('../../common');
const R = require('../../common/rules');
const { CONFIG, uid, nowIso, ymd, addDays, toMin, fromMin, localDate, HttpError, wrap, auth, internalOnly, log } = C;

let bus, doctorsCache, shifts, leaves, slots, appts, apptLog;
const ROSTER_WEEKS = Number(process.env.ROSTER_WEEKS || 3); // xep ca san cho tuan nay va cac tuan ke tiep
const ACTIVE_APPT = ['pending', 'confirmed', 'in_progress', 'failed', 'rescheduled'];

//FSM lich hen: chuyen trang thai nguyen tu, tra ve ban ghi truoc khi doi (null neu khong hop le)
async function transition(id, from, to, reason, patch = {}, inc) {
  const upd = { $set: { status: to, ...patch } }; if (inc) upd.$inc = inc;
  const before = await appts.claim({ id, status: { $in: from } }, upd);
  if (!before) return null;
  await apptLog.insert({ appointment_id: id, from_status: before.status, to_status: to, reason: reason || null, at: nowIso() });
  return before;
}
const apptEvent = (a, extra = {}) => ({ appointmentId: a.id, slotId: a.slot_id, patientId: a.patient_id, patientName: a.patient_name, doctorId: a.doctor_id, doctorName: a.doctor_name, date: a.date, start: a.start, fee: a.fee, ...extra });
const apptView = (a) => ({ id: a.id, status: a.status, date: a.date, start: a.start, doctorId: a.doctor_id, doctorName: a.doctor_name, specialty: a.specialty, patientId: a.patient_id, patientName: a.patient_name, fee: a.fee, expiresAt: a.expires_at, retryCount: a.retry_count, cancelledBy: a.cancelled_by || null, refundPercent: a.refund_percent ?? null, visitType: 'ONLINE' });
const slotView = (s) => ({ id: s.id, date: s.date, start: s.start, endTime: s.end_time, fee: s.fee, version: s.version });
const refundPercentFor = (a) => R.refundPercent(localDate(a.date, a.start));
const releaseSlot = (slotId, to = 'AVAILABLE', reason = null) => slots.update({ id: slotId }, { $set: { status: to, block_reason: reason, hold_appt: null }, $inc: { version: 1 } });
const upcomingFilter = (today, nowT) => ({ $or: [{ date: { $gt: today } }, { date: today, start: { $gt: nowT } }] });

// Sinh slot: moi ca (da xep, co ngay cu the) chia thanh cac khung 30 phut. insertIgnore + chi muc duy nhat nen chay lai khong sinh trung.
const approvedLeaves = (doctorId) => leaves.all({ doctor_id: doctorId, status: { $in: ['APPROVED', 'ACTIVE'] } });
async function generateForShift(s) {
  if (!s.date) return 0;
  const doc = await doctorsCache.get({ id: s.doctor_id });
  if (!doc || !['active', 'on_leave'].includes(doc.status)) return 0; // chua du dieu kien: de lan sau
  const today = new Date(); const todayStr = ymd(today); const nowMin = today.getHours() * 60 + today.getMinutes(); let n = 0;
  if (s.date < todayStr || (await approvedLeaves(s.doctor_id)).some((l) => s.date >= l.from_date && s.date <= l.to_date)) return 0;
  for (let t = toMin(s.start_time); t + s.slot_minutes <= toMin(s.end_time); t += s.slot_minutes) {
    if (s.date === todayStr && t <= nowMin) continue;
    if (await slots.insertIgnore({ id: uid(), doctor_id: s.doctor_id, shift_id: s.id, date: s.date, start: fromMin(t), end_time: fromMin(t + s.slot_minutes), fee: s.fee, status: 'AVAILABLE', version: 0, block_reason: null, hold_appt: null })) n++;
  }
  await shifts.set({ id: s.id }, { generated: true });
  return n;
}
const generateAll = async () => { for (const s of await shifts.all({ status: 'APPROVED', date: { $gte: ymd(new Date()) }, generated: { $ne: true } })) await generateForShift(s); };

// Xep ca: moi bac si active duoc giao du ca (it nhat 30 gio) cho tuan nay va cac tuan ke tiep. Chay lan luot (hang doi) de hai lan chay
// khong cung tinh tren du lieu cu; id ca xac dinh theo bac si + ngay + khung nen chen trung se bi bo qua.
let rosterChain = Promise.resolve();
async function doRoster() {
  const docs = (await doctorsCache.all({ status: 'active' })).map((d) => ({ id: d.id, specialty: d.specialty }));
  if (!docs.length) return;
  const lv = await leaves.all({ status: { $in: ['APPROVED', 'ACTIVE'] } });
  for (const weekStart of R.rosterWeeks(new Date(), ROSTER_WEEKS)) {
    const existing = await shifts.all({ status: 'APPROVED', date: { $gte: weekStart, $lte: R.addDaysStr(weekStart, 6) } });
    const add = R.buildRoster({ weekStart, doctors: docs, leaves: lv, existing });
    const per = new Map();
    for (const a of add) {
      const ok = await shifts.insertIgnore({ id: `${a.doctorId}:${a.date}:${a.template}`, doctor_id: a.doctorId, specialty: a.specialty, date: a.date, weekday: a.weekday, template: a.template, start_time: a.startTime, end_time: a.endTime, slot_minutes: R.SLOT_MINUTES, fee: R.feeFor(a.specialty), status: 'APPROVED', auto: true, generated: false, created_at: nowIso() });
      if (ok) per.set(a.doctorId, (per.get(a.doctorId) || 0) + 1);
    }
    for (const [doctorId, n] of per) bus.publish('roster.published', { doctorId, weekStart, shifts: n });
  }
}
const rosterAll = () => (rosterChain = rosterChain.then(doRoster).catch((e) => log('scheduling', 'xep ca loi:', e.message)));
const rosterAndGenerate = async () => { await rosterAll(); await generateAll(); };

//Huy lich (dung chung cho benh nhan, bac si nghi, bac si bi khoa
async function cancelAppointment(id, { by, reason, refundPercent, slotAfter = 'AVAILABLE', slotReason = null }) {
  const a = await appts.get({ id });
  if (!a) return null;
  const paidGuess = ['confirmed', 'rescheduled'].includes(a.status);
  const before = await transition(id, ['pending', 'failed', 'confirmed', 'rescheduled'], 'cancelled', reason, { cancelled_by: by, refund_percent: paidGuess ? refundPercent : 0 });
  if (!before) return null; // da duoc xu ly (su kien den lap)
  const paid = ['confirmed', 'rescheduled'].includes(before.status);
  const s = await slots.get({ id: a.slot_id });
  if (s && s.hold_appt === id) await releaseSlot(a.slot_id, slotAfter, slotReason);
  bus.publish('appointment.cancelled', apptEvent(a, { cancelledBy: by, reason, refundPercent: paid ? refundPercent : 0, paid }));
  if (paid && refundPercent > 0) { await transition(id, ['cancelled'], 'refunding', 'REFUND_REQUESTED'); bus.publish('refund.requested', { appointmentId: id, percent: refundPercent, reason }); }
  return a;
}
async function failFinal(a, reason) {
  const rel = await slots.claim({ id: a.slot_id, hold_appt: a.id, status: 'HELD' }, { $set: { status: 'AVAILABLE', hold_appt: null, block_reason: null }, $inc: { version: 1 } });
  await appts.update({ id: a.id, status: { $in: ['pending', 'failed'] } }, { $set: { released: true } });
  if (!rel) return;
  await transition(a.id, ['pending', 'failed'], 'failed', reason);
  bus.publish('appointment.failed', { appointmentId: a.id, patientId: a.patient_id, reason });
}
// So lich dang co cua tung bac si trong mot ngay: dung de chia deu benh nhan cho cac bac si cung chuyen khoa.
async function loadByDoctor(date, ids) {
  const load = new Map();
  for (const id of ids) load.set(id, await appts.count({ doctor_id: id, date, status: { $in: ACTIVE_APPT } }));
  return load;
}
// Bac si khong the kham: tim bac si KHAC cung chuyen khoa dang ranh dung ngay gio do va chuyen lich sang (benh nhan khong mat tien, khong phai dat lai).
// Chi chuyen lich da thanh toan (confirmed). Thu tu: giu slot moi -> doi bac si tren lich -> nha slot cu; loi giua chung thi tra slot moi.
async function reassign(a, { reason, slotAfter = 'AVAILABLE', slotReason = null }) {
  const docs = (await doctorsCache.all({ status: 'active', specialty: a.specialty })).filter((d) => d.id !== a.doctor_id);
  if (!docs.length) return false;
  const ids = docs.map((d) => d.id);
  const cands = await slots.all({ doctor_id: { $in: ids }, date: a.date, start: a.start, status: 'AVAILABLE' });
  for (const ns of R.rankDoctors(cands, await loadByDoctor(a.date, ids))) {
    const nd = docs.find((d) => d.id === ns.doctor_id);
    if (!(await slots.update({ id: ns.id, status: 'AVAILABLE', version: ns.version }, { $set: { status: 'BOOKED', hold_appt: a.id }, $inc: { version: 1 } }))) continue;
    if (!(await appts.update({ id: a.id, status: 'confirmed', slot_id: a.slot_id }, { $set: { slot_id: ns.id, doctor_id: nd.id, doctor_name: nd.full_name } }))) { await releaseSlot(ns.id); return false; }
    await releaseSlot(a.slot_id, slotAfter, slotReason);
    await apptLog.insert({ appointment_id: a.id, from_status: 'confirmed', to_status: 'confirmed', reason: `DOCTOR_REASSIGNED:${reason}`, at: nowIso() });
    bus.publish('appointment.reassigned', apptEvent(await appts.get({ id: a.id }), { oldDoctorId: a.doctor_id, oldDoctorName: a.doctor_name, reason }));
    return true;
  }
  return false;
}
// Dung chung cho bac si bao ban, nghi phep, bi khoa: uu tien chuyen cho bac si khac, het nguoi moi huy va hoan 100%.
async function cancelOrReassign(a, opts) {
  if (a.status === 'confirmed' && (await reassign(a, opts))) return 'REASSIGNED';
  return (await cancelAppointment(a.id, opts)) ? 'CANCELLED' : null;
}
async function blockFutureSlots(doctorId, reason, fromDate, toDate = '9999-12-31') {
  await slots.updateMany({ doctor_id: doctorId, status: 'AVAILABLE', date: { $gte: fromDate, $lte: toDate } }, { $set: { status: 'BLOCKED', block_reason: reason }, $inc: { version: 1 } });
  const list = await appts.all({ doctor_id: doctorId, status: { $in: ['pending', 'failed', 'confirmed'] }, date: { $gte: fromDate, $lte: toDate } });
  for (const a of list) await cancelOrReassign(a, { by: 'DOCTOR', reason, refundPercent: 100, slotAfter: 'BLOCKED', slotReason: reason });
}

async function main() {
  const db = await C.openDb('scheduling', {
    doctors_cache: [[{ id: 1 }, { unique: true }]],
    shifts: [[{ id: 1 }, { unique: true }], [{ doctor_id: 1, status: 1 }], [{ status: 1, date: 1 }]],
    leaves: [[{ id: 1 }, { unique: true }], [{ doctor_id: 1 }]],
    slots: [[{ id: 1 }, { unique: true }], [{ doctor_id: 1, date: 1, start: 1 }, { unique: true }], [{ doctor_id: 1, status: 1, date: 1 }], [{ shift_id: 1 }]],
    appointments: [[{ id: 1 }, { unique: true }], [{ patient_id: 1 }], [{ doctor_id: 1 }], [{ status: 1, expires_at: 1 }]],
    appointment_log: [[{ appointment_id: 1 }]],
  });
  doctorsCache = db.col('doctors_cache'); shifts = db.col('shifts'); leaves = db.col('leaves'); slots = db.col('slots'); appts = db.col('appointments'); apptLog = db.col('appointment_log');
  bus = await C.connectBus('scheduling', db);
  const app = C.createApp('scheduling');

  // ----- Tim bac si & slot -----
  app.get('/doctors', auth(), wrap(async (req, res) => {
    const today = ymd(new Date()); const nowT = fromMin(new Date().getHours() * 60 + new Date().getMinutes());
    const docs = (await doctorsCache.all({ status: 'active' })).filter((d) => !req.query.specialty || d.specialty === req.query.specialty);
    res.json(await Promise.all(docs.map(async (d) => {
      const f = { doctor_id: d.id, status: 'AVAILABLE', ...upcomingFilter(today, nowT) };
      const nx = await slots.get(f, { sort: { date: 1, start: 1 } });
      return { id: d.id, fullName: d.full_name, specialty: d.specialty, nextSlot: nx ? { date: nx.date, start: nx.start } : null, fee: nx ? nx.fee : null, availableCount: nx ? await slots.count(f) : 0 };
    })));
  }));
  app.get('/doctors/me/work-state', auth('doctor'), wrap(async (req, res) => {
    if (await appts.get({ doctor_id: req.user.id, status: 'in_progress' })) return res.json({ state: 'IN_CONSULTATION' });
    const now = new Date(); const m = fromMin(now.getHours() * 60 + now.getMinutes());
    const onShift = await shifts.get({ doctor_id: req.user.id, status: 'APPROVED', date: ymd(now), start_time: { $lte: m }, end_time: { $gt: m } });
    const onLeave = (await approvedLeaves(req.user.id)).some((l) => ymd(now) >= l.from_date && ymd(now) <= l.to_date);
    res.json({ state: onShift && !onLeave ? 'AVAILABLE' : 'OFF_DUTY' });
  }));
  app.get('/doctors/:id/slots', auth(), wrap(async (req, res) => {
    const today = ymd(new Date()); const nowT = fromMin(new Date().getHours() * 60 + new Date().getMinutes());
    res.json((await slots.all({ doctor_id: req.params.id, status: 'AVAILABLE', ...upcomingFilter(today, nowT) }, { sort: { date: 1, start: 1 } })).map(slotView));
  }));

  // Khung gio con trong cua mot chuyen khoa (gop cac bac si lai): benh nhan chon chuyen khoa + gio, he thong chon bac si luc dat.
  app.get('/availability', auth(), wrap(async (req, res) => {
    const specialty = C.str(req.query.specialty, 'specialty', { min: 1, max: 60 });
    const docs = await doctorsCache.all({ status: 'active', specialty });
    if (!docs.length) return res.json([]);
    const today = ymd(new Date()); const nowT = fromMin(new Date().getHours() * 60 + new Date().getMinutes());
    const rows = await slots.all({ doctor_id: { $in: docs.map((d) => d.id) }, status: 'AVAILABLE', ...upcomingFilter(today, nowT) }, { sort: { date: 1, start: 1 }, limit: 5000 });
    const from = Date.now() + CONFIG.leadMinutes * 6e4; const to = Date.now() + 30 * 864e5; const byTime = new Map();
    for (const s of rows) {
      const at = localDate(s.date, s.start).getTime(); if (at < from || at > to) continue;
      const k = `${s.date}|${s.start}`; const e = byTime.get(k) || { date: s.date, start: s.start, endTime: s.end_time, fee: s.fee, left: 0 };
      e.left++; byTime.set(k, e);
    }
    res.json([...byTime.values()]);
  }));

  // ----- Ca lam viec: do he thong xep, bac si chi xem -----
  app.get('/shifts/mine', auth('doctor'), wrap(async (req, res) => {
    const rows = await shifts.all({ doctor_id: req.user.id, status: 'APPROVED', date: { $gte: R.mondayOf(new Date()) } }, { sort: { date: 1, start_time: 1 } });
    res.json(await Promise.all(rows.map(async (s) => ({ id: s.id, date: s.date, weekday: s.weekday, template: s.template, startTime: s.start_time, endTime: s.end_time, slotMinutes: s.slot_minutes, fee: s.fee, status: s.status, booked: await slots.count({ shift_id: s.id, status: { $in: ['HELD', 'BOOKED', 'DONE'] } }) }))));
  }));

  // ----- Nghi phep -----
  app.post('/leaves', auth('doctor'), wrap(async (req, res) => {
    const { fromDate, toDate } = req.body || {};
    if (!/^\d{4}-\d\d-\d\d$/.test(fromDate || '') || !/^\d{4}-\d\d-\d\d$/.test(toDate || '') || fromDate > toDate || fromDate < ymd(new Date())) throw new HttpError(400, 'INVALID_LEAVE', 'Khoảng ngày nghỉ chưa hợp lệ.');
    if ((await approvedLeaves(req.user.id)).some((l) => fromDate <= l.to_date && l.from_date <= toDate)) throw new HttpError(409, 'LEAVE_OVERLAP', 'Bị trùng với kỳ nghỉ đã đăng ký.');
    const doc = await doctorsCache.get({ id: req.user.id });
    if (!doc || doc.status !== 'active') throw new HttpError(403, 'DOCTOR_NOT_VERIFIED', 'Hồ sơ bác sĩ chưa được xác thực.');
    const id = uid();
    await leaves.insert({ id, doctor_id: req.user.id, from_date: fromDate, to_date: toDate, status: 'APPROVED', created_at: nowIso() });
    bus.publish('leave.approved', { leaveId: id, doctorId: req.user.id, fromDate, toDate });
    res.status(201).json({ id, status: 'APPROVED' });
  }));
  app.get('/leaves/mine', auth('doctor'), wrap(async (req, res) => res.json((await leaves.all({ doctor_id: req.user.id }, { sort: { from_date: -1 } })).map((l) => ({ id: l.id, fromDate: l.from_date, toDate: l.to_date, status: l.status })))));

  // ----- So gio ca duoc xep moi tuan (muc tieu toi thieu 30 gio) -----
  app.get('/shifts/summary', auth('doctor'), wrap(async (req, res) => {
    const weeks = R.rosterWeeks(new Date(), ROSTER_WEEKS); const current = weeks[0];
    const rows = await shifts.all({ doctor_id: req.user.id, status: 'APPROVED', date: { $gte: weeks[0], $lte: R.addDaysStr(weeks[weeks.length - 1], 6) } });
    res.json({ minHours: R.MIN_WEEKLY_MIN / 60, weeks: weeks.map((w) => { const mine = rows.filter((s) => s.date >= w && s.date <= R.addDaysStr(w, 6)); const m = R.weeklyMinutes(mine); return { weekStart: w, shifts: mine.length, hours: Math.round(m / 6) / 10, ok: m >= R.MIN_WEEKLY_MIN, current: w === current }; }) });
  }));
  C.metrics.gauge('roster_shifts_upcoming', 'So ca da xep tu hom nay tro di', async () => shifts.count({ status: 'APPROVED', date: { $gte: ymd(new Date()) } }));
  C.metrics.gauge('doctors_active', 'So bac si dang active', async () => doctorsCache.count({ status: 'active' }));

  // ----- Bac si bao ban dot xuat: chuyen lich cho bac si khac, het nguoi moi huy va hoan 100% -----
  app.post('/appointments/:id/doctor-cancel', auth('doctor'), wrap(async (req, res) => {
    const reason = String((req.body || {}).reason || '').toUpperCase(); const note = String((req.body || {}).note || '').slice(0, 300);
    if (!R.EXCUSE_REASONS.includes(reason)) throw new HttpError(400, 'INVALID_REASON', `Lý do phải là một trong: ${R.EXCUSE_REASONS.join(', ')}.`);
    const a = await appts.get({ id: req.params.id, doctor_id: req.user.id });
    if (!a) throw new HttpError(404, 'NOT_FOUND', 'Không tìm thấy lịch hẹn của bạn.');
    if (!['pending', 'confirmed', 'rescheduled'].includes(a.status)) throw new HttpError(409, 'CANNOT_CANCEL', 'Lịch hẹn không còn ở trạng thái có thể hủy.');
    if (localDate(a.date, a.start).getTime() <= Date.now()) throw new HttpError(409, 'ALREADY_STARTED', 'Đã quá giờ hẹn, không thể báo bận.');
    const since = new Date(Date.now() - R.EXCUSE_WINDOW_DAYS * 864e5).toISOString();
    const prior = await appts.count({ excused_by: req.user.id, excused_at: { $gte: since } });
    const decision = R.excuseDecision(prior);
    const done = await cancelOrReassign(a, { by: 'DOCTOR', reason: `DOCTOR_${reason}`, refundPercent: 100, slotAfter: 'BLOCKED', slotReason: `DOCTOR_${reason}` });
    if (!done) throw new HttpError(409, 'CANNOT_CANCEL', 'Lịch hẹn vừa được xử lý ở nơi khác.');
    await appts.update({ id: a.id }, { $set: { excused_at: nowIso(), excused_by: req.user.id, excuse_reason: reason, excuse_note: note, excuse_counted: decision === 'COUNTED' } });
    if (decision === 'COUNTED') bus.publish('doctor.cancel_counted', { doctorId: a.doctor_id, appointmentId: a.id, patientId: a.patient_id });
    res.json({ ok: true, reassigned: done === 'REASSIGNED', excused: decision === 'EXCUSED', countedAsAbsence: decision === 'COUNTED', freeLeft: Math.max(0, R.EXCUSE_LIMIT - prior - 1) });
  }));

  // ----- Dat lich -----
  // Dat lich: benh nhan chi chon chuyen khoa + ngay + gio, he thong chon bac si (it lich nhat trong ngay, hoa thi theo id).
  // Van chap nhan `slotId` de kiem thu truc tiep mot slot (test dong thoi, e2e).
  app.post('/appointments', auth('patient'), wrap(async (req, res) => {
    const b = req.body || {}; let date, start, direct = null;
    if (b.slotId) {
      direct = await slots.get({ id: C.str(b.slotId, 'slotId', { min: 1, max: 64 }) });
      if (!direct) throw new HttpError(404, 'SLOT_NOT_FOUND', 'Không tìm thấy khung giờ này.');
      date = direct.date; start = direct.start;
    } else {
      C.str(b.specialty, 'specialty', { min: 1, max: 60 });
      if (!R.validDate(b.date) || !R.validTime(b.start)) throw new HttpError(400, 'INVALID_FIELD', 'Hãy chọn chuyên khoa, ngày và giờ khám.');
      date = b.date; start = b.start;
    }
    const startAt = localDate(date, start);
    if (startAt - Date.now() < CONFIG.leadMinutes * 6e4 || startAt < Date.now()) throw new HttpError(409, 'TOO_SOON', 'Khung giờ này đã quá gần. Hãy chọn khung giờ khác.');
    if (startAt - Date.now() > 30 * 864e5) throw new HttpError(409, 'TOO_FAR', 'Chỉ đặt trước tối đa 30 ngày.');
    if (await appts.get({ patient_id: req.user.id, date, start, status: { $in: ACTIVE_APPT } })) throw new HttpError(409, 'PATIENT_CLASH', 'Bạn đã có lịch khác vào đúng giờ này.');
    const id = uid(); const expires = new Date(Date.now() + CONFIG.holdMinutes * 6e4).toISOString();
    // Optimistic locking: chi giu cho khi slot con AVAILABLE dung version da doc. Nguoi den sau khong khop dieu kien nen bi tu choi.
    let slot = null;
    if (direct) { if (await R.holdSlot(slots, direct, id)) slot = direct; }
    else {
      const ids = (await doctorsCache.all({ status: 'active', specialty: b.specialty })).map((d) => d.id);
      const cands = ids.length ? await slots.all({ doctor_id: { $in: ids }, date, start, status: 'AVAILABLE' }) : [];
      for (const c of R.rankDoctors(cands, await loadByDoctor(date, ids))) if (await R.holdSlot(slots, c, id)) { slot = c; break; } // bac si dau bi nguoi khac giu truoc thi thu bac si ke tiep
    }
    if (!slot) throw new HttpError(409, 'SLOT_TAKEN', 'Khung giờ này vừa hết chỗ. Vui lòng chọn khung giờ khác.');
    const doc = await doctorsCache.get({ id: slot.doctor_id });
    if (!doc) { await releaseSlot(slot.id); throw new HttpError(404, 'SLOT_NOT_FOUND', 'Không tìm thấy bác sĩ của khung giờ này.'); }
    const appt = { id, slot_id: slot.id, patient_id: req.user.id, patient_name: req.user.name, doctor_id: slot.doctor_id, doctor_name: doc.full_name, specialty: doc.specialty, date: slot.date, start: slot.start, fee: slot.fee, status: 'pending', expires_at: expires, retry_count: 0, cancelled_by: null, refund_percent: null, released: false, created_at: nowIso() };
    try { await appts.insert(appt); await apptLog.insert({ appointment_id: id, from_status: 'start', to_status: 'pending', reason: 'SLOT_HELD', at: nowIso() }); }
    catch (e) { await releaseSlot(slot.id); throw e; } // buoc bu tru: tra slot neu khong tao duoc lich
    bus.publish('appointment.requested', apptEvent(appt, { amount: appt.fee }));
    res.status(201).json(apptView(appt));
  }));

  app.get('/appointments/mine', auth(), wrap(async (req, res) => {
    const col = req.user.role === 'doctor' ? 'doctor_id' : 'patient_id';
    const pg = C.pageOf(req); const f = { [col]: req.user.id };
    C.pageHeaders(res, pg, await appts.count(f));
    res.json((await appts.all(f, { sort: { date: -1, start: -1 }, skip: pg.skip, limit: pg.limit })).map(apptView));
  }));
  app.get('/appointments/:id', auth(), wrap(async (req, res) => {
    const a = await appts.get({ id: req.params.id });
    if (!a || (a.patient_id !== req.user.id && a.doctor_id !== req.user.id)) throw new HttpError(404, 'NOT_FOUND', 'Không tìm thấy lịch hẹn.');
    const logs = await apptLog.all({ appointment_id: a.id }, { sort: { _id: 1 } });
    res.json({ ...apptView(a), refundPercentIfCancelled: refundPercentFor(a), log: logs.map(({ from_status, to_status, reason, at }) => ({ from_status, to_status, reason, at })) });
  }));

  app.post('/appointments/:id/cancel', auth('patient'), wrap(async (req, res) => {
    const a = await appts.get({ id: req.params.id, patient_id: req.user.id });
    if (!a) throw new HttpError(404, 'NOT_FOUND', 'Không tìm thấy lịch hẹn.');
    if (!['pending', 'failed', 'confirmed'].includes(a.status)) throw new HttpError(409, 'CANNOT_CANCEL', 'Lịch hẹn ở trạng thái này không thể hủy.');
    const pct = refundPercentFor(a);
    await cancelAppointment(a.id, { by: 'PATIENT', reason: 'PATIENT_CANCELLED', refundPercent: pct });
    res.json({ ok: true, refundPercent: a.status === 'confirmed' ? pct : 0 });
  }));

  app.post('/appointments/:id/retry-payment', auth('patient'), wrap(async (req, res) => {
    const a = await appts.get({ id: req.params.id, patient_id: req.user.id });
    if (!a) throw new HttpError(404, 'NOT_FOUND');
    const held = await slots.get({ id: a.slot_id, hold_appt: a.id, status: 'HELD' });
    if (a.status !== 'failed' || a.retry_count >= 3 || a.expires_at < nowIso() || !held) throw new HttpError(409, 'CANNOT_RETRY', 'Không thể thử thanh toán lại: đã hết lượt hoặc hết thời gian giữ chỗ.');
    if (!(await transition(a.id, ['failed'], 'pending', 'PAYMENT_RETRY'))) throw new HttpError(409, 'CANNOT_RETRY', 'Lịch hẹn đã thay đổi trạng thái.');
    bus.publish('payment.retry_requested', { appointmentId: a.id });
    res.json({ ok: true });
  }));

  // Doi lich: giu slot moi truoc, thanh cong moi nha slot cu.
  app.post('/appointments/:id/reschedule', auth('patient'), wrap(async (req, res) => {
    const a = await appts.get({ id: req.params.id, patient_id: req.user.id });
    if (!a) throw new HttpError(404, 'NOT_FOUND');
    if (a.status !== 'confirmed') throw new HttpError(409, 'CANNOT_RESCHEDULE', 'Chỉ đổi được lịch đã xác nhận.');
    const ns = await slots.get({ id: C.str((req.body || {}).slotId, 'slotId', { min: 1, max: 64 }) });
    if (!ns || ns.doctor_id !== a.doctor_id) throw new HttpError(404, 'SLOT_NOT_FOUND', 'Khung giờ mới phải thuộc cùng bác sĩ.');
    const at = localDate(ns.date, ns.start);
    if (at - Date.now() < CONFIG.leadMinutes * 6e4 || at < Date.now()) throw new HttpError(409, 'TOO_SOON', 'Khung giờ mới đã quá gần.');
    const old = { date: a.date, start: a.start };
    if (!(await slots.update({ id: ns.id, status: 'AVAILABLE', version: ns.version }, { $set: { status: 'BOOKED', hold_appt: a.id }, $inc: { version: 1 } }))) throw new HttpError(409, 'SLOT_TAKEN', 'Khung giờ mới vừa có người đặt. Lịch cũ của bạn được giữ nguyên.');
    if (!(await transition(a.id, ['confirmed'], 'rescheduled', 'RESCHEDULE_REQUESTED'))) { await releaseSlot(ns.id); throw new HttpError(409, 'CANNOT_RESCHEDULE', 'Lịch hẹn đã thay đổi trạng thái.'); }
    await releaseSlot(a.slot_id);
    await transition(a.id, ['rescheduled'], 'confirmed', 'SLOT_SWAPPED', { slot_id: ns.id, date: ns.date, start: ns.start, fee: ns.fee });
    const n = await appts.get({ id: a.id });
    bus.publish('appointment.rescheduled', apptEvent(n, { oldDate: old.date, oldStart: old.start }));
    res.json(apptView(n));
  }));

  // ----- Thong ke cho dashboard -----
  app.get('/stats/me', auth(), wrap(async (req, res) => {
    const col = req.user.role === 'doctor' ? 'doctor_id' : 'patient_id';
    const rows = await appts.all({ [col]: req.user.id });
    const today = ymd(new Date());
    const series = [...Array(7)].map((_, i) => { const d = ymd(addDays(new Date(), i - 3)); return { date: d, count: rows.filter((r) => r.date === d && !['cancelled', 'failed', 'refunded', 'refunding'].includes(r.status)).length }; });
    const active = rows.filter((r) => ['confirmed', 'in_progress', 'completed'].includes(r.status));
    res.json({ total: rows.length, completed: rows.filter((r) => r.status === 'completed').length, upcoming: rows.filter((r) => ['confirmed', 'pending', 'in_progress'].includes(r.status) && r.date >= today).length, today: active.filter((r) => r.date === today).length, week: series.reduce((m, s) => m + s.count, 0), cancelled: rows.filter((r) => ['cancelled', 'refunding', 'refunded'].includes(r.status)).length, series });
  }));
  app.get('/internal/doctors/:id/future-count', internalOnly, wrap(async (req, res) => res.json({ count: await appts.count({ doctor_id: req.params.id, status: { $in: ['pending', 'confirmed', 'in_progress'] }, date: { $gte: ymd(new Date()) } }) })));

  // ===== Xu ly su kien (idempotent vi RabbitMQ giao it nhat mot lan) =====
  const upsertDoc = (d, status) => doctorsCache.upsert({ id: d.doctorId }, { full_name: d.fullName, specialty: d.specialty, status });
  bus.on('doctor.verified', async (d) => { await upsertDoc(d, 'active'); await rosterAndGenerate(); }); // bac si moi duoc xac thuc: xep ca ngay
  bus.on('doctor.on_leave', async (d) => upsertDoc(d, 'on_leave'));
  bus.on('doctor.returned', async (d) => { await upsertDoc(d, 'active'); await rosterAndGenerate(); });
  bus.on('doctor.suspended', async (d) => { await upsertDoc(d, 'suspended'); await blockFutureSlots(d.doctorId, 'DOCTOR_STATUS', ymd(new Date())); });
  bus.on('doctor.deactivated', async (d) => { await upsertDoc(d, 'deactivated'); await blockFutureSlots(d.doctorId, 'DOCTOR_STATUS', ymd(new Date())); });
  bus.on('doctor.reactivated', async (d) => { await upsertDoc(d, 'active'); await slots.updateMany({ doctor_id: d.doctorId, status: 'BLOCKED', block_reason: 'DOCTOR_STATUS', date: { $gte: ymd(new Date()) } }, { $set: { status: 'AVAILABLE', block_reason: null } }); await rosterAndGenerate(); });
  // Nghi phep: huy cac ca trong ky nghi (de tinh dung gio), khoa slot, chuyen lich da dat cho bac si khac, roi xep bu ca vao ngay khac.
  bus.on('leave.approved', async (d) => { await shifts.updateMany({ doctor_id: d.doctorId, status: 'APPROVED', date: { $gte: d.fromDate, $lte: d.toDate } }, { $set: { status: 'CANCELLED', cancel_reason: 'LEAVE' } }); await blockFutureSlots(d.doctorId, 'LEAVE', d.fromDate, d.toDate); await rosterAndGenerate(); });

  bus.on('payment.completed', async (d) => {
    const a = await appts.get({ id: d.appointmentId });
    if (!a) return;
    const held = await slots.get({ id: a.slot_id, hold_appt: a.id, status: 'HELD' });
    if (['pending', 'failed'].includes(a.status) && held) {
      if (await transition(a.id, ['pending', 'failed'], 'confirmed', 'PAYMENT_COMPLETED')) {
        await slots.update({ id: a.slot_id }, { $set: { status: 'BOOKED' }, $inc: { version: 1 } });
        bus.publish('appointment.confirmed', apptEvent(await appts.get({ id: a.id })));
      }
    } else if (['pending', 'failed', 'cancelled'].includes(a.status)) {
      // Thanh toan den muon khi slot da duoc nha: hoan tien 100%.
      const before = await appts.claim({ id: a.id, status: { $in: ['pending', 'failed', 'cancelled'] } }, { $set: { status: 'refunding', cancelled_by: 'SYSTEM', refund_percent: 100 } });
      if (before) {
        if (before.status !== 'cancelled') await apptLog.insert({ appointment_id: a.id, from_status: before.status, to_status: 'cancelled', reason: 'LATE_PAYMENT', at: nowIso() });
        await apptLog.insert({ appointment_id: a.id, from_status: 'cancelled', to_status: 'refunding', reason: 'REFUND_REQUESTED', at: nowIso() });
        bus.publish('refund.requested', { appointmentId: a.id, percent: 100, reason: 'LATE_PAYMENT' });
      }
    }
  });
  bus.on('payment.failed', async (d) => {
    const before = await transition(d.appointmentId, ['pending'], 'failed', 'PAYMENT_FAILED', {}, { retry_count: 1 });
    if (before && before.retry_count + 1 >= 3) await failFinal(await appts.get({ id: d.appointmentId }), 'OUT_OF_RETRIES');
  });
  bus.on('consultation.started', async (d) => { await transition(d.appointmentId, ['confirmed'], 'in_progress', 'BOTH_JOINED'); });
  bus.on('consultation.completed', async (d) => { const b = await transition(d.appointmentId, ['confirmed', 'in_progress'], 'completed', 'CONSULTATION_DONE'); if (b) await slots.set({ id: b.slot_id }, { status: 'DONE', hold_appt: null }); });
  bus.on('patient.no_show', async (d) => { const b = await transition(d.appointmentId, ['confirmed'], 'no_show', 'PATIENT_ABSENT'); if (b) await slots.set({ id: b.slot_id }, { status: 'DONE', hold_appt: null }); });
  bus.on('doctor.absent', async (d) => { await cancelAppointment(d.appointmentId, { by: 'DOCTOR', reason: 'DOCTOR_ABSENT', refundPercent: 100, slotAfter: 'BLOCKED', slotReason: 'DOCTOR_ABSENT' }); });
  bus.on('refund.completed', async (d) => { await transition(d.appointmentId, ['refunding'], 'refunded', 'REFUND_COMPLETED'); });
  await bus.start();

  setInterval(async () => { // het han giu cho
    try { for (const a of await appts.all({ status: { $in: ['pending', 'failed'] }, expires_at: { $lt: nowIso() }, released: { $ne: true } })) await failFinal(a, 'HOLD_EXPIRED'); } catch (e) { log('scheduling', 'job het han loi:', e.message); }
  }, 5000);
  setInterval(async () => { // bat dau / ket thuc ky nghi
    try {
      const today = ymd(new Date());
      for (const l of await leaves.all({ status: 'APPROVED', from_date: { $lte: today } })) if (await leaves.update({ id: l.id, status: 'APPROVED' }, { $set: { status: 'ACTIVE' } })) bus.publish('doctor.leave_started', { doctorId: l.doctor_id });
      for (const l of await leaves.all({ status: 'ACTIVE', to_date: { $lt: today } })) if (await leaves.update({ id: l.id, status: 'ACTIVE' }, { $set: { status: 'ENDED' } })) bus.publish('doctor.leave_ended', { doctorId: l.doctor_id });
    } catch (e) { log('scheduling', 'job nghi phep loi:', e.message); }
  }, 15000);
  // Cac ca cu kieu tu dang ky (khong co ngay cu the) khong con duoc dung: dong lai de khong sinh them slot.
  await shifts.updateMany({ date: { $exists: false }, status: 'APPROVED' }, { $set: { status: 'CANCELLED', cancel_reason: 'LEGACY' } });
  // UC13: moi 10 phut xep them ca (tuan moi, bac si moi) va sinh slot; lan dau chay ngay khi khoi dong.
  rosterAndGenerate().catch(() => {}); setInterval(() => rosterAndGenerate().catch(() => {}), 10 * 60 * 1000);
  C.finish(app, 'scheduling', 3002);
}
main().catch((e) => { console.error(e); process.exit(1); });