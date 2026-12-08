'use strict';
// Identity (identity_db, MongoDB): dang ky/dang nhap, ho so benh nhan & bac si, FSM ho so bac si (tu dong xac thuc qua Doctor Verification).
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const C = require('../../common');
const R = require('../../common/rules');
const { CONFIG, uid, nowIso, HttpError, wrap, auth, internalOnly, callJson, log } = C;

const SPECIALTIES = ['Nội tổng quát', 'Nhi khoa', 'Da liễu', 'Tim mạch', 'Tai mũi họng', 'Thần kinh', 'Mắt', 'Răng hàm mặt'];
let bus, users, doctors, statusLog, absences, refreshTokens;

// ----- Xac minh email bang OTP 6 so (B1): het han 10 phut, toi da 5 lan nhap sai, gui lai moi 60 giay -----
const OTP_TTL_MS = 10 * 60000, OTP_MAX_TRIES = 5, OTP_RESEND_MS = 60000;
const otpHash = (userId, otp) => crypto.createHmac('sha256', CONFIG.jwtSecret).update(`${userId}:${otp}`).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
async function issueOtp(u) {
  const otp = String(crypto.randomInt(100000, 1000000));
  await users.set({ id: u.id }, { otp_hash: otpHash(u.id, otp), otp_expires: new Date(Date.now() + OTP_TTL_MS).toISOString(), otp_tries: 0, otp_sent_at: Date.now() });
  bus.publish('user.otp_issued', { userId: u.id, email: u.email, fullName: u.full_name, otp });
  return otp;
}
// ----- Refresh token (B3): chuoi ngau nhien, chi luu bam SHA-256; xoay vong moi lan dung; dung lai token cu thi thu hoi ca chuoi (family) -----
const REFRESH_TTL_MS = 7 * 864e5;
const hashRt = (t) => crypto.createHash('sha256').update(t).digest('hex');
async function issueTokens(u, family = uid()) {
  const refreshToken = crypto.randomBytes(32).toString('hex');
  await refreshTokens.insert({ id: uid(), user_id: u.id, family, token_hash: hashRt(refreshToken), revoked: false, expires_at: new Date(Date.now() + REFRESH_TTL_MS), created_at: nowIso() });
  return { token: C.signToken(u), refreshToken, user: { id: u.id, role: u.role, fullName: u.full_name, email: u.email } };
}
const unverified = (u) => u.verified === false; // tai khoan cu (khong co truong verified) coi nhu da xac minh

async function setDoctorStatus(doctorId, to, reason, event, extra = {}) {
  const d = await doctors.get({ user_id: doctorId });
  if (!d || d.status === to) return;
  await doctors.set({ user_id: doctorId }, { status: to, reason: reason || null, suspended_until: extra.suspendedUntil || null });
  await statusLog.insert({ doctor_id: doctorId, from_status: d.status, to_status: to, reason: reason || null, at: nowIso() });
  const u = await users.get({ id: doctorId });
  if (event) bus.publish(event, { doctorId, fullName: u.full_name, specialty: d.specialty, reason });
  log('identity', `bac si ${u.full_name}: ${d.status} -> ${to}`);
}

// ----- Xac thuc bac si qua he thong ngoai, co retry tang dan -----
const RETRY = [2000, 5000, 15000];
async function verifyLoop(doctorId, attempt = 0) {
  const d = await doctors.get({ user_id: doctorId });
  if (!d || d.status !== 'verifying') return;
  const u = await users.get({ id: doctorId });
  try {
    const r = await callJson(`${CONFIG.urls.mock}/verify`, { method: 'POST', body: { licenseNo: d.license_no, fullName: u.full_name }, timeout: 4000 });
    if (r.status === 'VALID') {
      await doctors.set({ user_id: doctorId }, { license_expiry: r.expiry });
      await setDoctorStatus(doctorId, 'active', null, 'doctor.verified');
    } else {
      const reason = { INVALID: 'LICENSE_INVALID', EXPIRED: 'LICENSE_EXPIRED', REVOKED: 'LICENSE_REVOKED' }[r.status] || 'LICENSE_INVALID';
      await setDoctorStatus(doctorId, 'rejected', reason, 'doctor.rejected');
    }
  } catch (e) {
    const wait = RETRY[Math.min(attempt, RETRY.length - 1)] * (attempt >= RETRY.length ? 2 : 1);
    log('identity', `Doctor Verification chua phan hoi (lan ${attempt + 1}), thu lai sau ${wait}ms`);
    setTimeout(() => verifyLoop(doctorId, attempt + 1), wait);
  }
}

// Kiem tra dinh ky giay phep & het han khoa
async function periodicCheck() {
  for (const d of await doctors.all({ status: { $in: ['active', 'suspended', 'on_leave'] } })) {
    if (d.status === 'suspended' && ['ABSENCE', 'LOW_HOURS'].includes(d.reason)) {
      if (d.suspended_until && d.suspended_until < nowIso()) await setDoctorStatus(d.user_id, 'active', null, 'doctor.reactivated');
      continue;
    }
    try {
      const r = await callJson(`${CONFIG.urls.mock}/verify`, { method: 'POST', body: { licenseNo: d.license_no }, timeout: 4000 });
      if (r.status === 'REVOKED') await setDoctorStatus(d.user_id, 'deactivated', 'LICENSE_REVOKED', 'doctor.deactivated');
      else if (r.status === 'EXPIRED' && d.status !== 'suspended') await setDoctorStatus(d.user_id, 'suspended', 'LICENSE_EXPIRED', 'doctor.suspended');
      else if (r.status === 'VALID' && d.status === 'suspended' && d.reason === 'LICENSE_EXPIRED') await setDoctorStatus(d.user_id, 'active', null, 'doctor.reactivated');
    } catch { /* he thong ngoai tam thoi khong san sang: bo qua, lan sau kiem tra lai */ }
  }
}

const doctorView = (u, d) => ({ id: u.id, fullName: u.full_name, specialty: d.specialty, status: d.status, reason: d.reason, licenseNo: d.license_no, licenseExpiry: d.license_expiry, verifyAttempts: d.verify_attempts, final: d.status === 'rejected' && d.verify_attempts >= 3 });

async function main() {
  const db = await C.openDb('identity', {
    users: [[{ id: 1 }, { unique: true }], [{ email: 1 }, { unique: true }]],
    doctors: [[{ user_id: 1 }, { unique: true }], [{ status: 1 }]],
    doctor_absences: [[{ appointment_id: 1 }, { unique: true }]],
    doctor_status_log: [[{ doctor_id: 1 }]],
    refresh_tokens: [[{ token_hash: 1 }, { unique: true }], [{ family: 1 }], [{ expires_at: 1 }, { expireAfterSeconds: 0 }]], // TTL: Mongo tu xoa token het han
  });
  users = db.col('users'); doctors = db.col('doctors'); statusLog = db.col('doctor_status_log'); absences = db.col('doctor_absences'); refreshTokens = db.col('refresh_tokens');
  bus = await C.connectBus('identity', db);
  const app = C.createApp('identity');

  app.get('/specialties', (req, res) => res.json(SPECIALTIES));

  app.post('/register', wrap(async (req, res) => {
    const { role, email, password, fullName, specialty, licenseNo, phone, dob } = req.body || {};
    if (!['patient', 'doctor'].includes(role)) throw new HttpError(400, 'INVALID_ROLE', 'Vai trò không hợp lệ.');
    C.email(email);
    if (typeof password !== 'string' || password.length < 6) throw new HttpError(400, 'WEAK_PASSWORD', 'Mật khẩu cần ít nhất 6 ký tự.');
    C.str(password, 'password', { min: 6, max: 72 }); // bcrypt chi dung 72 byte dau
    C.str(fullName, 'fullName', { min: 1, max: 100 });
    if (phone != null) C.str(phone, 'phone', { max: 20 });
    if (dob != null) C.str(dob, 'dob', { max: 10 });
    if (role === 'doctor') { C.str(licenseNo, 'licenseNo', { min: 1, max: 30 }); }
    if (role === 'doctor' && (!SPECIALTIES.includes(specialty) || !licenseNo)) throw new HttpError(400, 'MISSING_DOCTOR_INFO', 'Bác sĩ cần chọn chuyên khoa và nhập số giấy phép.');
    const id = uid(); const mail = email.toLowerCase();
    const row = { id, email: mail, password_hash: bcrypt.hashSync(password, 8), role, full_name: fullName, phone: phone || null, dob: dob || null, verified: false, created_at: nowIso() };
    let ok = await users.insertIgnore(row);
    if (!ok) { // email da co: neu tai khoan cu chua xac minh thi cho dang ky lai (nguoi that so huu email co the lay lai email)
      const old = await users.get({ email: mail });
      if (old && unverified(old)) { await users.del({ id: old.id }); await doctors.del({ user_id: old.id }); ok = await users.insertIgnore(row); }
    }
    if (!ok) throw new HttpError(409, 'EMAIL_TAKEN', 'Email này đã được đăng ký.');
    if (role === 'doctor') {
      await doctors.insert({ user_id: id, specialty, license_no: licenseNo, license_expiry: null, status: 'registered', reason: null, verify_attempts: 1, suspended_until: null });
      await statusLog.insert({ doctor_id: id, from_status: 'start', to_status: 'registered', reason: null, at: nowIso() });
    }
    const otp = await issueOtp({ id, email: mail, full_name: fullName });
    const out = { id, role, verificationRequired: true, expiresInMinutes: OTP_TTL_MS / 60000 };
    if (process.env.EXPOSE_DEV_OTP === 'true') out.devOtp = otp; // chi de kiem thu tu dong, mac dinh tat
    res.status(201).json(out);
  }));

  // Nhap OTP: dung thi kich hoat tai khoan, phat su kien dang ky (chao mung, bat dau xac thuc giay phep bac si) va dang nhap luon.
  app.post('/verify-email', wrap(async (req, res) => {
    const { email, otp } = req.body || {};
    C.email(email); C.str(otp, 'otp', { min: 6, max: 6 });
    const u = await users.get({ email: email.toLowerCase() });
    if (!u || !unverified(u)) throw new HttpError(400, 'BAD_OTP', 'Mã OTP không đúng hoặc đã hết hạn.');
    if (!u.otp_hash || u.otp_expires < nowIso()) throw new HttpError(400, 'OTP_EXPIRED', 'Mã OTP đã hết hạn, hãy bấm gửi lại mã.');
    if (u.otp_tries >= OTP_MAX_TRIES) throw new HttpError(429, 'OTP_LOCKED', 'Nhập sai quá 5 lần. Hãy bấm gửi lại mã mới.');
    await users.update({ id: u.id }, { $inc: { otp_tries: 1 } });
    if (!sameHash(otpHash(u.id, otp), u.otp_hash)) throw new HttpError(400, 'BAD_OTP', 'Mã OTP chưa đúng.');
    // Chuyen verified false -> true nguyen tu: chi mot yeu cau thanh cong duoc phat su kien
    const claimed = await users.claim({ id: u.id, verified: false }, { $set: { verified: true, otp_hash: null, otp_expires: null } });
    if (claimed) {
      bus.publish('user.registered', { userId: u.id, email: u.email, fullName: u.full_name, role: u.role });
      if (u.role === 'doctor') { const d = await doctors.get({ user_id: u.id }); bus.publish('doctor.registered', { doctorId: u.id, fullName: u.full_name, specialty: d.specialty, licenseNo: d.license_no }); }
    }
    res.json(await issueTokens(u));
  }));

  app.post('/resend-otp', wrap(async (req, res) => {
    const { email } = req.body || {}; C.email(email);
    const u = await users.get({ email: email.toLowerCase() });
    if (u && unverified(u)) {
      if (u.otp_sent_at && Date.now() - u.otp_sent_at < OTP_RESEND_MS) throw new HttpError(429, 'OTP_TOO_SOON', 'Vui lòng đợi 60 giây trước khi gửi lại mã.');
      await issueOtp(u);
    }
    res.json({ ok: true }); // luon tra ve ok de khong lo email nao da dang ky
  }));

  app.post('/login', wrap(async (req, res) => {
    const { email = '', password = '' } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || email.length > 120 || password.length > 72) throw new HttpError(400, 'INVALID_FIELD', 'Email hoặc mật khẩu không hợp lệ.');
    const u = await users.get({ email: email.toLowerCase() });
    if (!u || !bcrypt.compareSync(password, u.password_hash)) throw new HttpError(401, 'BAD_CREDENTIALS', 'Email hoặc mật khẩu chưa đúng.');
    if (unverified(u)) throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'Email chưa được xác minh. Hãy nhập mã OTP đã gửi về email của bạn.');
    if (u.role === 'doctor' && (await doctors.get({ user_id: u.id })).status === 'deactivated') throw new HttpError(403, 'ACCOUNT_CLOSED', 'Tài khoản bác sĩ đã đóng.');
    res.json(await issueTokens(u));
  }));

  app.post('/refresh', wrap(async (req, res) => {
    const { refreshToken } = req.body || {};
    if (typeof refreshToken !== 'string' || refreshToken.length !== 64) throw new HttpError(400, 'INVALID_FIELD', 'Refresh token không hợp lệ.');
    const h = hashRt(refreshToken);
    // Danh dau da dung nguyen tu: hai yeu cau cung luc chi mot yeu cau thang
    const old = await refreshTokens.claim({ token_hash: h, revoked: false }, { $set: { revoked: true } });
    if (!old) {
      const reused = await refreshTokens.get({ token_hash: h });
      if (reused) await refreshTokens.updateMany({ family: reused.family }, { $set: { revoked: true } }); // token cu bi dung lai: nghi bi danh cap, thu hoi ca chuoi
      throw new HttpError(401, 'INVALID_REFRESH', 'Phiên đăng nhập không còn hiệu lực, vui lòng đăng nhập lại.');
    }
    if (old.expires_at < new Date()) throw new HttpError(401, 'INVALID_REFRESH', 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.');
    const u = await users.get({ id: old.user_id });
    if (!u || unverified(u)) throw new HttpError(401, 'INVALID_REFRESH', 'Phiên đăng nhập không còn hiệu lực, vui lòng đăng nhập lại.');
    if (u.role === 'doctor' && (await doctors.get({ user_id: u.id })).status === 'deactivated') throw new HttpError(403, 'ACCOUNT_CLOSED', 'Tài khoản bác sĩ đã đóng.');
    res.json(await issueTokens(u, old.family));
  }));

  app.post('/logout', wrap(async (req, res) => {
    const { refreshToken } = req.body || {};
    if (typeof refreshToken === 'string' && refreshToken.length === 64) {
      const t = await refreshTokens.get({ token_hash: hashRt(refreshToken) });
      if (t) await refreshTokens.updateMany({ family: t.family }, { $set: { revoked: true } });
    }
    res.json({ ok: true }); // luon ok, khong lo token co ton tai hay khong
  }));

  app.get('/me', auth(), wrap(async (req, res) => {
    const u = await users.get({ id: req.user.id });
    if (!u) throw new HttpError(404, 'NOT_FOUND');
    const out = { id: u.id, role: u.role, fullName: u.full_name, email: u.email, phone: u.phone };
    if (u.role === 'doctor') out.doctor = doctorView(u, await doctors.get({ user_id: u.id }));
    res.json(out);
  }));

  app.get('/doctors', auth(), wrap(async (req, res) => {
    const ds = await doctors.all({ status: 'active' });
    const us = await users.all({ id: { $in: ds.map((d) => d.user_id) } });
    res.json(ds.map((d) => ({ id: d.user_id, fullName: (us.find((u) => u.id === d.user_id) || {}).full_name, specialty: d.specialty })));
  }));

  app.get('/doctors/me/status', auth('doctor'), wrap(async (req, res) => {
    const u = await users.get({ id: req.user.id });
    const d = await doctors.get({ user_id: req.user.id });
    const logs = await statusLog.all({ doctor_id: req.user.id }, { sort: { _id: 1 } });
    res.json({ ...doctorView(u, d), log: logs.map(({ from_status, to_status, reason, at }) => ({ from_status, to_status, reason, at })) });
  }));

  app.post('/doctors/me/resubmit', auth('doctor'), wrap(async (req, res) => {
    const d = await doctors.get({ user_id: req.user.id });
    if (d.status !== 'rejected') throw new HttpError(409, 'NOT_REJECTED', 'Hồ sơ không ở trạng thái bị từ chối.');
    if (d.verify_attempts >= 3) throw new HttpError(409, 'NO_RETRIES_LEFT', 'Đã hết 3 lần nộp lại.');
    const licenseNo = (req.body && req.body.licenseNo) ? C.str(req.body.licenseNo, 'licenseNo', { min: 1, max: 30 }) : d.license_no;
    await doctors.update({ user_id: req.user.id }, { $set: { license_no: licenseNo }, $inc: { verify_attempts: 1 } });
    await setDoctorStatus(req.user.id, 'registered', 'RESUBMITTED', null);
    bus.publish('doctor.registered', { doctorId: req.user.id, fullName: req.user.name, specialty: d.specialty, licenseNo });
    res.json({ ok: true });
  }));

  app.post('/doctors/me/deactivate', auth('doctor'), wrap(async (req, res) => {
    const d = await doctors.get({ user_id: req.user.id });
    if (d.status !== 'active') throw new HttpError(409, 'NOT_ACTIVE', 'Chỉ đóng được tài khoản đang hoạt động.');
    const r = await callJson(`${CONFIG.urls.scheduling}/internal/doctors/${req.user.id}/future-count`, { headers: { 'x-internal-key': CONFIG.internalKey } });
    if (r.count > 0) throw new HttpError(409, 'HAS_FUTURE_APPOINTMENTS', `Bạn còn ${r.count} lịch hẹn sắp tới. Hãy hoàn tất hoặc xin nghỉ phép trước khi đóng tài khoản.`);
    await setDoctorStatus(req.user.id, 'deactivated', 'CLOSED_BY_DOCTOR', 'doctor.deactivated');
    res.json({ ok: true });
  }));

  // ----- Su kien -----
  bus.on('doctor.registered', async (d) => { await setDoctorStatus(d.doctorId, 'verifying', null, null); verifyLoop(d.doctorId); });
  const recordAbsence = async (d) => { // vang mat (UC22) hoac huy lich khi da het luot bao ban mien tru
    await absences.insertIgnore({ doctor_id: d.doctorId, appointment_id: d.appointmentId, at: nowIso() });
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    if ((await absences.count({ doctor_id: d.doctorId, at: { $gte: since } })) >= 3) await setDoctorStatus(d.doctorId, 'suspended', 'ABSENCE', 'doctor.suspended', { suspendedUntil: new Date(Date.now() + 7 * 864e5).toISOString() });
  };
  bus.on('doctor.absent', recordAbsence); bus.on('doctor.cancel_counted', recordAbsence);
  // 3 tuan lien tiep thieu gio ca toi thieu: tam khoa 7 ngay (scheduling khoa slot, huy lich sap toi va hoan 100%); het han tu mo lai
  bus.on('doctor.low_hours_suspend', async (d) => { const x = await doctors.get({ user_id: d.doctorId }); if (x && x.status === 'active') await setDoctorStatus(d.doctorId, 'suspended', 'LOW_HOURS', 'doctor.suspended', { suspendedUntil: new Date(Date.now() + R.LOW_HOURS_SUSPEND_DAYS * 864e5).toISOString() }); });
  bus.on('doctor.leave_started', async (d) => { const x = await doctors.get({ user_id: d.doctorId }); if (x && x.status === 'active') await setDoctorStatus(d.doctorId, 'on_leave', null, 'doctor.on_leave'); });
  bus.on('doctor.leave_ended', async (d) => { const x = await doctors.get({ user_id: d.doctorId }); if (x && x.status === 'on_leave') await setDoctorStatus(d.doctorId, 'active', null, 'doctor.returned'); });
  await bus.start();

  app.get('/internal/users/:id', internalOnly, wrap(async (req, res) => { const u = await users.get({ id: req.params.id }, { projection: { _id: 0, id: 1, full_name: 1, email: 1, role: 1 } }); u ? res.json(u) : res.status(404).json({}); }));

  for (const d of await doctors.all({ status: { $in: ['registered', 'verifying'] } })) { const u = await users.get({ id: d.user_id }); if (!u || unverified(u)) continue; await setDoctorStatus(d.user_id, 'verifying', null, null); verifyLoop(d.user_id); }
  setInterval(() => periodicCheck().catch(() => {}), Number(process.env.LICENSE_CHECK_MS || 86400000));
  C.finish(app, 'identity', 3001);
}
main().catch((e) => { console.error(e); process.exit(1); });