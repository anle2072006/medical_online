'use strict';
// Nguon su that duy nhat cho danh muc API va su kien. Tu day sinh ra: OpenAPI (docs/openapi/*.json), Swagger UI (/docs) va bang API trong bao cao.
// Quy uoc: auth = 'public' | 'any' (moi nguoi da dang nhap) | 'patient' | 'doctor' | 'internal' (chi service goi nhau, KHONG qua gateway).
const E = (code, status, msg) => ({ code, status, msg });
const SERVICES = {
  identity: { port: 3001, title: 'Identity Service', desc: 'Tai khoan, xac minh email OTP, ho so bac si, FSM ho so bac si.', endpoints: [
    { m: 'GET', p: '/specialties', auth: 'public', sum: 'Danh sach chuyen khoa', res: 'Mang ten chuyen khoa' },
    { m: 'POST', p: '/register', auth: 'public', sum: 'Dang ky tai khoan (benh nhan hoac bac si), gui OTP xac minh email', body: { role: 'patient|doctor', email: 'string(<=120)', password: 'string(6..72)', fullName: 'string(1..100)', specialty: 'string (bac si)', licenseNo: 'string(<=30) (bac si)', phone: 'string?', dob: 'string?' }, res: '201 { id, role, verificationRequired, expiresInMinutes }', err: [E('INVALID_ROLE', 400), E('INVALID_EMAIL', 400), E('WEAK_PASSWORD', 400), E('INVALID_FIELD', 400), E('MISSING_DOCTOR_INFO', 400), E('EMAIL_TAKEN', 409), E('PAYLOAD_TOO_LARGE', 413), E('RATE_LIMITED', 429)] },
    { m: 'POST', p: '/verify-email', auth: 'public', sum: 'Nhap OTP 6 so de kich hoat tai khoan (het han 10 phut, toi da 5 lan sai)', body: { email: 'string', otp: 'string(6)' }, res: '200 { token, refreshToken, user }', err: [E('BAD_OTP', 400), E('OTP_EXPIRED', 400), E('OTP_LOCKED', 429)] },
    { m: 'POST', p: '/resend-otp', auth: 'public', sum: 'Gui lai OTP (cach nhau 60 giay)', body: { email: 'string' }, res: '200 { ok }', err: [E('OTP_TOO_SOON', 429)] },
    { m: 'POST', p: '/login', auth: 'public', sum: 'Dang nhap: tra access token (JWT 15 phut) va refresh token (7 ngay)', body: { email: 'string', password: 'string' }, res: '200 { token, refreshToken, user }', err: [E('BAD_CREDENTIALS', 401), E('EMAIL_NOT_VERIFIED', 403), E('ACCOUNT_CLOSED', 403), E('RATE_LIMITED', 429)] },
    { m: 'POST', p: '/refresh', auth: 'public', sum: 'Doi refresh token lay access token moi va refresh token moi (xoay vong). Token cu bi dung lai thi thu hoi ca chuoi phien', body: { refreshToken: 'string(64)' }, res: '200 { token, refreshToken, user }', err: [E('INVALID_FIELD', 400), E('INVALID_REFRESH', 401)] },
    { m: 'POST', p: '/logout', auth: 'public', sum: 'Dang xuat: thu hoi ca chuoi refresh token cua phien (luon tra 200)', body: { refreshToken: 'string(64)' }, res: '200 { ok }' },
    { m: 'GET', p: '/me', auth: 'any', sum: 'Thong tin tai khoan hien tai (kem ho so neu la bac si)' },
    { m: 'GET', p: '/doctors', auth: 'any', sum: 'Danh sach bac si dang hoat dong' },
    { m: 'GET', p: '/doctors/me/status', auth: 'doctor', sum: 'Trang thai ho so bac si va nhat ky chuyen trang thai (FSM)' },
    { m: 'POST', p: '/doctors/me/resubmit', auth: 'doctor', sum: 'Nop lai ho so bi tu choi (toi da 3 lan)', body: { licenseNo: 'string?' }, err: [E('NOT_REJECTED', 409), E('NO_RETRIES_LEFT', 409)] },
    { m: 'POST', p: '/doctors/me/deactivate', auth: 'doctor', sum: 'Bac si tu dong tai khoan (khi khong con lich sap toi)', err: [E('NOT_ACTIVE', 409), E('HAS_FUTURE_APPOINTMENTS', 409)] },
    { m: 'GET', p: '/internal/users/:id', auth: 'internal', sum: 'Tra thong tin co ban cua nguoi dung cho service khac' },
  ] },
  scheduling: { port: 3002, title: 'Scheduling Service', desc: 'Ca lam viec (tu duyet 5 luat), slot, nghi phep, dat/huy/doi lich, FSM lich hen.', endpoints: [
    { m: 'GET', p: '/doctors', auth: 'any', sum: 'Bac si con lich trong, loc theo ?specialty=, kem slot gan nhat va gia' },
    { m: 'GET', p: '/doctors/me/work-state', auth: 'doctor', sum: 'Trang thai lam viec hien tai: AVAILABLE, IN_CONSULTATION, OFF_DUTY' },
    { m: 'GET', p: '/doctors/:id/slots', auth: 'any', sum: 'Slot AVAILABLE sap toi cua mot bac si' },
    { m: 'POST', p: '/shifts', auth: 'doctor', sum: 'Dang ky ca; he thong tu duyet theo 5 luat', body: { weekday: '0..6', startTime: 'HH:MM', endTime: 'HH:MM', slotMinutes: '15|20|30|45', fee: 'number(1..10000000)', startDate: 'YYYY-MM-DD' }, res: '201 { id, status: APPROVED|REJECTED, rejectCode? }', err: [E('INVALID_SHIFT', 400)] },
    { m: 'GET', p: '/shifts/mine', auth: 'doctor', sum: 'Ca da dang ky cua toi' },
    { m: 'DELETE', p: '/shifts/:id', auth: 'doctor', sum: 'Huy ca (chi khi chua co lich dat)', err: [E('NOT_FOUND', 404), E('HAS_BOOKINGS', 409)] },
    { m: 'POST', p: '/leaves', auth: 'doctor', sum: 'Xin nghi phep (tu duyet); huy hang loat va hoan tien lich bi anh huong', body: { fromDate: 'YYYY-MM-DD', toDate: 'YYYY-MM-DD' }, err: [E('INVALID_LEAVE', 400), E('LEAVE_OVERLAP', 409), E('DOCTOR_NOT_VERIFIED', 403)] },
<<<<<<< HEAD
    { m: 'GET', p: '/leaves/mine', auth: 'doctor', sum: 'Ky nghi cua toi' }, 
    { m: 'GET', p: '/shifts/summary', auth: 'doctor', sum: 'So gio ca da duyet moi tuan so voi muc toi thieu 30 gio, va so bac si co ca trong he thong', res: '200 { weeklyHours, minHours, ok, system: { doctorsWithShifts, minDoctors, ok } }' },
=======
    { m: 'GET', p: '/leaves/mine', auth: 'doctor', sum: 'Ky nghi cua toi' },
    { m: 'GET', p: '/shifts/summary', auth: 'doctor', sum: 'So gio ca da duyet moi tuan so voi muc toi thieu 30 gio, va so bac si co ca trong he thong', res: '200 { weeklyHours, minHours, ok, lowWeeksInRow, suspendAfter, system: { doctorsWithShifts, minDoctors, ok } }' },
>>>>>>> f2b2140e302a14a7b4bec3c3284abb391df8bc11
    { m: 'POST', p: '/appointments/:id/doctor-cancel', auth: 'doctor', sum: 'Bac si bao ban dot xuat: huy lich, hoan 100%. 2 lan dau trong 30 ngay duoc mien, tu lan 3 tinh nhu vang mat', body: { reason: 'EMERGENCY|SICK|FAMILY|OTHER', note: 'string?(<=300)' }, res: '200 { ok, excused, countedAsAbsence, freeLeft }', err: [E('INVALID_REASON', 400), E('NOT_FOUND', 404), E('CANNOT_CANCEL', 409), E('ALREADY_STARTED', 409)] },
    { m: 'POST', p: '/appointments', auth: 'patient', sum: 'Dat lich: giu slot 15 phut bang optimistic locking, khoi tao thanh toan', body: { slotId: 'string' }, res: '201 lich hen status=pending', err: [E('SLOT_NOT_FOUND', 404), E('TOO_SOON', 409), E('TOO_FAR', 409), E('PATIENT_CLASH', 409), E('SLOT_TAKEN', 409)] },
    { m: 'GET', p: '/appointments/mine', auth: 'any', sum: 'Lich hen cua toi (phan trang ?page=&limit=, header X-Total-Count)' },
    { m: 'GET', p: '/appointments/:id', auth: 'any', sum: 'Chi tiet lich hen kem nhat ky FSM va ty le hoan tien neu huy luc nay', err: [E('NOT_FOUND', 404)] },
    { m: 'POST', p: '/appointments/:id/cancel', auth: 'patient', sum: 'Huy lich: hoan 100% (>=24h), 50% (2-24h), 0% (<2h); Saga hoan tien', err: [E('CANNOT_CANCEL', 409)] },
    { m: 'POST', p: '/appointments/:id/retry-payment', auth: 'patient', sum: 'Thu thanh toan lai (toi da 3 lan trong thoi gian giu cho)', err: [E('CANNOT_RETRY', 409)] },
    { m: 'POST', p: '/appointments/:id/reschedule', auth: 'patient', sum: 'Doi sang slot khac cua cung bac si (giu slot moi truoc, nha slot cu sau)', body: { slotId: 'string' }, err: [E('CANNOT_RESCHEDULE', 409), E('SLOT_TAKEN', 409), E('TOO_SOON', 409)] },
    { m: 'GET', p: '/stats/me', auth: 'any', sum: 'Thong ke cho dashboard' },
    { m: 'GET', p: '/internal/doctors/:id/future-count', auth: 'internal', sum: 'So lich sap toi cua bac si (Identity dung khi bac si dong tai khoan)' },
  ] },
  billing: { port: 3003, title: 'Billing Service', desc: 'Hoa don, thanh toan VNPay (sandbox), webhook idempotent, hoan tien.', endpoints: [
    { m: 'GET', p: '/invoices', auth: 'patient', sum: 'Hoa don cua toi, loc ?appointmentId=; kem payUrl cua lan thanh toan hien tai' },
    { m: 'POST', p: '/webhooks/vnpay-ipn', auth: 'internal', sum: 'Webhook cong thanh toan: xac thuc chu ky HMAC + idempotency theo txnRef:status (chan o gateway)', body: { txnRef: 'string', status: '00|99', amount: 'number', signature: 'hex HMAC-SHA256' }, err: [E('BAD_SIGNATURE', 401), E('TXN_NOT_FOUND', 404)] },
    { m: 'POST', p: '/internal/otp', auth: 'internal', sum: 'Cong thanh toan yeu cau gui OTP: Billing phat su kien payment.otp_issued', body: { txnRef: 'string', otp: 'string' } },
  ] },
  records: { port: 3004, title: 'Records Service', desc: 'Benh an chuan FHIR, don thuoc dien tu, nhat ky truy cap.', endpoints: [
    { m: 'GET', p: '/drugs', auth: 'any', sum: 'Danh muc thuoc' },
    { m: 'POST', p: '/consultations/:appointmentId/complete', auth: 'doctor', sum: 'Ket thuc buoi kham: ghi benh an (FHIR Encounter) va ke don (MedicationRequest)', body: { symptoms: 'string(<=2000)', diagnosis: 'string(<=2000)', notes: 'string?(<=4000)', items: '[{ drugId, dosage, quantity(1..999) }] (<=20)' }, res: '201 { recordId, prescription? }', err: [E('NOT_FOUND', 404), E('NOT_IN_PROGRESS', 409), E('MISSING_FIELDS', 400), E('UNKNOWN_DRUG', 400), E('INVALID_FIELD', 400)] },
    { m: 'GET', p: '/records/mine', auth: 'patient', sum: 'Benh an cua toi (kem FHIR va don thuoc)' },
    { m: 'GET', p: '/records/patient/:patientId', auth: 'doctor', sum: 'Bac si xem benh an benh nhan co lich hen voi minh; moi lan xem ghi nhat ky', err: [E('NO_RELATIONSHIP', 403)] },
    { m: 'GET', p: '/access-logs/mine', auth: 'patient', sum: 'Ai da xem hoac ghi benh an cua toi (50 gan nhat)' },
    { m: 'GET', p: '/prescriptions/mine', auth: 'patient', sum: 'Don thuoc dien tu cua toi' },
    { m: 'POST', p: '/prescriptions/:id/collect', auth: 'patient', sum: 'Danh dau da nhan thuoc o co so ban thuoc (ISSUED -> COLLECTED)', err: [E('CANNOT_COLLECT', 409)] },
  ] },
  tele: { port: 3005, title: 'Teleconsultation Service', desc: 'Phong Jitsi theo lich hen, kiem soat nguoi vao, phat hien vang mat.', endpoints: [
    { m: 'GET', p: '/sessions/:appointmentId', auth: 'any', sum: 'Trang thai phong kham (ai da vao)', err: [E('NOT_FOUND', 404)] },
    { m: 'POST', p: '/sessions/:appointmentId/join', auth: 'any', sum: 'Vao phong, nhan duong dan Jitsi; khi ca hai da vao lich chuyen in_progress', err: [E('NOT_PARTICIPANT', 403), E('SESSION_CLOSED', 409), E('TOO_EARLY', 409)] },
  ] },
  notify: { port: 3006, title: 'Notification Service', desc: 'Thong bao trong ung dung, email (retry 3 lan), nhac lich 24h va 1h.', endpoints: [
    { m: 'GET', p: '/notifications/mine', auth: 'any', sum: 'Thong bao cua toi + so chua doc (phan trang ?page=&limit=)' },
    { m: 'POST', p: '/notifications/read-all', auth: 'any', sum: 'Danh dau da doc tat ca' },
  ] },
};

// Danh muc su kien (RabbitMQ topic exchange clinic.events). pub = service phat; sub = service nghe.
const EVENTS = [
  ['user.otp_issued', 'identity', ['notify'], 'Gui OTP xac minh email'],
  ['user.registered', 'identity', ['notify'], 'Email da xac minh: chao mung, luu email de gui thu'],
  ['doctor.registered', 'identity', ['identity', 'notify'], 'Bac si xac minh email xong: bat dau xac thuc giay phep'],
  ['doctor.verified', 'identity', ['scheduling', 'notify'], 'Giay phep hop le: ho so active'],
  ['doctor.rejected', 'identity', ['notify'], 'Giay phep khong hop le: ho so rejected'],
  ['doctor.suspended', 'identity', ['scheduling', 'notify'], 'Tam khoa (het han giay phep hoac vang 3 lan): khoa slot, huy lich'],
  ['doctor.reactivated', 'identity', ['scheduling', 'notify'], 'Het khoa: mo lai slot'],
  ['doctor.deactivated', 'identity', ['scheduling', 'notify'], 'Dong tai khoan (thu hoi giay phep hoac bac si tu dong)'],
  ['doctor.on_leave', 'identity', ['scheduling'], 'Bac si bat dau nghi phep'],
  ['doctor.returned', 'identity', ['scheduling'], 'Bac si het nghi phep: sinh lai slot'],
  ['shift.approved', 'scheduling', ['scheduling'], 'Ca duoc duyet: sinh slot 30 ngay'],
  ['leave.approved', 'scheduling', ['scheduling', 'notify'], 'Nghi phep duoc duyet: khoa slot, huy lich bi anh huong'],
  ['doctor.leave_started', 'scheduling', ['identity'], 'Ky nghi bat dau: ho so chuyen on_leave'],
  ['doctor.leave_ended', 'scheduling', ['identity'], 'Ky nghi ket thuc: ho so ve active'],
  ['appointment.requested', 'scheduling', ['billing'], 'Dat lich: tao hoa don va giao dich VNPay'],
  ['payment.retry_requested', 'scheduling', ['billing'], 'Thu thanh toan lai'],
  ['payment.otp_issued', 'billing', ['notify'], 'OTP thanh toan VNPay gui ve email'],
  ['payment.completed', 'billing', ['scheduling', 'notify'], 'Thanh toan thanh cong: xac nhan lich'],
  ['payment.failed', 'billing', ['scheduling', 'notify'], 'Thanh toan that bai: lich failed, toi da 3 lan'],
  ['appointment.confirmed', 'scheduling', ['records', 'tele', 'notify'], 'Lich xac nhan: tao phong kham, luu ban sao cho kiem tra quyen, dat nhac lich'],
  ['appointment.failed', 'scheduling', ['billing', 'notify'], 'Het han giu cho hoac het luot thanh toan: huy hoa don'],
  ['appointment.rescheduled', 'scheduling', ['records', 'tele', 'notify'], 'Doi lich thanh cong'],
  ['appointment.cancelled', 'scheduling', ['billing', 'records', 'tele', 'notify'], 'Lich bi huy (benh nhan, bac si hoac he thong)'],
  ['refund.requested', 'scheduling', ['billing'], 'Yeu cau hoan tien (Saga buoc 1)'],
  ['refund.completed', 'billing', ['scheduling', 'notify'], 'Da hoan tien (Saga buoc 2): lich refunded'],
  ['consultation.started', 'tele', ['scheduling', 'records'], 'Ca hai ben da vao phong: lich in_progress'],
  ['consultation.completed', 'records', ['scheduling', 'tele', 'notify'], 'Da ghi benh an: lich completed, dong phong'],
  ['prescription.issued', 'records', ['notify'], 'Da phat hanh don thuoc dien tu'],
  ['prescription.collected', 'records', [], 'Benh nhan da nhan thuoc'],
  ['patient.no_show', 'tele', ['scheduling', 'records', 'notify'], 'Benh nhan vang mat: lich no_show, khong hoan phi'],
  ['doctor.low_hours', 'scheduling', ['notify'], 'Bac si chua du 30 gio ca da duyet trong tuan: nhac dang ky them (moi tuan mot lan)'],
<<<<<<< HEAD
=======
  ['doctor.low_hours_warning', 'scheduling', ['notify'], 'Bac si thieu gio ca 2 tuan lien tiep: canh cao, tuan thu 3 thieu nua se bi tam khoa'],
  ['doctor.low_hours_suspend', 'scheduling', ['identity'], 'Bac si thieu gio ca 3 tuan lien tiep: tam khoa 7 ngay (identity phat doctor.suspended)'],
>>>>>>> f2b2140e302a14a7b4bec3c3284abb391df8bc11
  ['doctor.cancel_counted', 'scheduling', ['identity'], 'Bac si bao ban dot xuat qua so luot mien tru: tinh nhu mot lan vang mat'],
  ['doctor.absent', 'tele', ['scheduling', 'identity', 'notify'], 'Bac si vang mat qua 15 phut: huy, hoan 100%, dem vang mat'],
];
module.exports = { SERVICES, EVENTS };