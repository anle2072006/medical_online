'use strict';
// Logic nghiep vu loi, tach khoi database de kiem thu don vi (node --test) ma khong can MongoDB/RabbitMQ.
// scheduling/index.js dung lai cac ham nay, nen test o day la test dung ma that dang chay.

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const localDate = (date, hhmm) => new Date(`${date}T${hhmm}:00`);

// ----- 5 luat duyet ca (thu tu kiem tra co y nghia: luat dau tien vi pham duoc tra ve) -----
const REJECT = { NOT_VERIFIED: 'DOCTOR_NOT_VERIFIED', OUT_OF_HOURS: 'OUT_OF_HOURS', OVERLAP: 'SHIFT_OVERLAP', OVER_LIMIT: 'OVER_LIMIT', TOO_LATE: 'TOO_LATE' };
const OPEN = '07:00', CLOSE = '20:00', MAX_DAY_MIN = 480, MIN_LEAD_MS = 24 * 36e5;

// Kiem tra dau vao ca lam: thu la so nguyen 0..6, gio HH:mm co that (00:00..23:59), ngay YYYY-MM-DD co that (khong co 2026-02-31).
const validWeekday = (w) => Number.isInteger(w) && w >= 0 && w <= 6;
const validTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const validDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00`);
  return !Number.isNaN(d.getTime()) && ymd(d) === s;
};

// Lan dien ra dau tien cua ca: ngay >= startDate co dung thu `weekday`.
function firstOccurrence(shift) {
  // weekday khong nguyen (vd 1.5) thi vong lap duoi day khong bao gio dung: chan truoc de khong treo ca service
  if (!validWeekday(shift.weekday) || !validDate(shift.startDate)) throw new RangeError('Ca khong hop le: weekday phai la so nguyen 0..6 va startDate phai la ngay co that.');
  const d = new Date(`${shift.startDate}T00:00:00`);
  while (d.getDay() !== shift.weekday) d.setDate(d.getDate() + 1);
  return localDate(ymd(d), shift.startTime);
}

// doctorStatus: trang thai ho so bac si; sameDay: cac ca APPROVED cung thu cua bac si; now: moc thoi gian (ms).
function checkShiftRules({ doctorStatus, shift, sameDay = [], now = Date.now() }) {
  if (doctorStatus !== 'active') return REJECT.NOT_VERIFIED;
  if (shift.startTime < OPEN || shift.endTime > CLOSE || shift.startTime >= shift.endTime) return REJECT.OUT_OF_HOURS;
  if (sameDay.some((s) => shift.startTime < s.end_time && s.start_time < shift.endTime)) return REJECT.OVERLAP;
  const total = sameDay.reduce((m, s) => m + toMin(s.end_time) - toMin(s.start_time), 0) + toMin(shift.endTime) - toMin(shift.startTime);
  if (total > MAX_DAY_MIN) return REJECT.OVER_LIMIT;
  if (firstOccurrence(shift) - now < MIN_LEAD_MS) return REJECT.TOO_LATE;
  return null;
}

// ----- Gio lam toi thieu moi tuan va bao ban dot xuat co ly do chinh dang -----
// Ca lam la ca lap lai hang tuan nen tong gio cac ca APPROVED chinh la so gio lam moi tuan cua bac si.
const MIN_WEEKLY_MIN = 1800;                              // moi bac si active: it nhat 30 gio ca da duyet moi tuan
const EXCUSE_LIMIT = 2;                                   // so lan bao ban dot xuat duoc mien trong cua so duoi day
const EXCUSE_WINDOW_DAYS = 30;
const EXCUSE_REASONS = ['EMERGENCY', 'SICK', 'FAMILY', 'OTHER'];
const shiftMinutes = (s) => toMin(s.end_time) - toMin(s.start_time);
const weeklyMinutes = (shifts) => shifts.filter((s) => s.status === 'APPROVED').reduce((m, s) => m + shiftMinutes(s), 0);
// doctors: cac bac si active [{ id }]; shifts: ca cua ho (chi tinh APPROVED).
// Tra ve: bac si nao chua du gio, so bac si co it nhat mot ca, va he thong co du `minDoctors` bac si co ca hay chua.
function coverageReport({ doctors, shifts, minMinutes = MIN_WEEKLY_MIN, minDoctors = 1 }) {
  const per = new Map();
  for (const s of shifts) if (s.status === 'APPROVED') per.set(s.doctor_id, (per.get(s.doctor_id) || 0) + shiftMinutes(s));
  const rows = doctors.map((d) => ({ doctorId: d.id, minutes: per.get(d.id) || 0 }));
  const working = rows.filter((r) => r.minutes > 0).length;
  return { rows, under: rows.filter((r) => r.minutes < minMinutes), working, minDoctors, enoughDoctors: working >= minDoctors };
}
// Bao ban dot xuat: `priorExcused` lan da bao trong cua so 30 ngay. Du luot mien thi EXCUSED (khong tinh vang);
// het luot van duoc huy va hoan 100% cho benh nhan nhung tinh nhu mot lan vang (COUNTED).
const excuseDecision = (priorExcused, limit = EXCUSE_LIMIT) => (priorExcused < limit ? 'EXCUSED' : 'COUNTED');
// Phat khi thieu gio toi thieu: `strikes` = so tuan LIEN TIEP thieu gio (tinh ca tuan vua chot).
// Tuan 1 nhac nho, tuan 2 canh cao, tuan 3 tam khoa 7 ngay (khong nhan lich moi; sau 7 ngay tu mo lai, dem lai tu dau).
const LOW_HOURS_SUSPEND_AFTER = 3, LOW_HOURS_SUSPEND_DAYS = 7;
const lowHoursPenalty = (strikes) => (strikes >= LOW_HOURS_SUSPEND_AFTER ? 'SUSPEND' : strikes === 2 ? 'WARN' : strikes === 1 ? 'REMIND' : 'NONE');

// ----- Ty le hoan tien khi huy: >=24h: 100%, tu 2h den duoi 24h: 50%, duoi 2h: 0% -----
function refundPercent(startAtMs, now = Date.now()) {
  const hours = (startAtMs - now) / 36e5;
  return hours >= 24 ? 100 : hours >= 2 ? 50 : 0;
}
const refundAmount = (amount, percent) => Math.round((amount * percent) / 100);

// ----- FSM lich hen: bang chuyen trang thai hop le (khop voi cac lenh transition() trong scheduling) -----
const APPT_FSM = {
  pending: ['confirmed', 'failed', 'cancelled', 'refunding'],
  failed: ['pending', 'failed', 'confirmed', 'cancelled', 'refunding'],
  confirmed: ['in_progress', 'completed', 'no_show', 'cancelled', 'rescheduled'],
  rescheduled: ['confirmed', 'cancelled'],
  in_progress: ['completed'],
  cancelled: ['refunding'],
  refunding: ['refunded'],
  completed: [], no_show: [], refunded: [],
};
const canTransition = (from, to) => (APPT_FSM[from] || []).includes(to);
const TERMINAL = Object.keys(APPT_FSM).filter((s) => APPT_FSM[s].length === 0);

// ----- Giu cho bang optimistic locking: chi thanh cong khi slot con AVAILABLE dung version da doc -----
// `slots` la collection co ham update(filter, update) tra ve so ban ghi khop (xem common/index.js wrapCol).
async function holdSlot(slots, slot, apptId) {
  const n = await slots.update({ id: slot.id, status: 'AVAILABLE', version: slot.version }, { $set: { status: 'HELD', hold_appt: apptId }, $inc: { version: 1 } });
  return n > 0;
}

module.exports = { REJECT, validWeekday, validTime, validDate, firstOccurrence, checkShiftRules, refundPercent, refundAmount, APPT_FSM, canTransition, TERMINAL, holdSlot,
  MIN_WEEKLY_MIN, EXCUSE_LIMIT, EXCUSE_WINDOW_DAYS, EXCUSE_REASONS, weeklyMinutes, coverageReport, excuseDecision,
  LOW_HOURS_SUSPEND_AFTER, LOW_HOURS_SUSPEND_DAYS, lowHoursPenalty };