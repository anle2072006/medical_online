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

// ----- Xep ca tu dong theo tuan (he thong giao ca, bac si chi xem lich) -----
// Khung ca co dinh, moi ca 4 gio nen mot ngay toi da 2 ca = 8 gio (khop luat 4). Thu Hai den Thu Bay.
const MIN_WEEKLY_MIN = 1800;                              // moi bac si duoc xep it nhat 30 gio moi tuan
const SHIFT_TEMPLATES = [{ key: 'SANG', start: '08:00', end: '12:00' }, { key: 'CHIEU', start: '13:00', end: '17:00' }];
const ROSTER_WEEKDAYS = [1, 2, 3, 4, 5, 6];
const SLOT_MINUTES = 30;
const BLOCK_MIN = toMin(SHIFT_TEMPLATES[0].end) - toMin(SHIFT_TEMPLATES[0].start);
const TARGET_BLOCKS = Math.ceil(MIN_WEEKLY_MIN / BLOCK_MIN);   // 8 ca = 32 gio moi tuan
// Phi kham do he thong quy dinh theo chuyen khoa (benh nhan khong chon bac si nen khong the moi bac si mot gia).
const DEFAULT_FEE = 200000;
const FEE_BY_SPECIALTY = { 'Nội tổng quát': 200000, 'Nhi khoa': 220000, 'Da liễu': 220000, 'Tim mạch': 300000, 'Tai mũi họng': 220000, 'Thần kinh': 300000, 'Mắt': 250000, 'Răng hàm mặt': 250000 };
const feeFor = (specialty) => FEE_BY_SPECIALTY[specialty] || DEFAULT_FEE;
const shiftMinutes = (s) => toMin(s.end_time) - toMin(s.start_time);
const weeklyMinutes = (shifts) => shifts.filter((s) => s.status === 'APPROVED').reduce((m, s) => m + shiftMinutes(s), 0);
const addDaysStr = (date, n) => { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + n); return ymd(d); };
const mondayOf = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return ymd(x); };
const rosterWeeks = (now = new Date(), n = 3) => [...Array(n)].map((_, i) => addDaysStr(mondayOf(now), 7 * i));
const blockKey = (date, tpl) => `${date}|${tpl}`;

// Tinh cac ca CAN THEM de moi bac si active du TARGET_BLOCKS ca trong tuan `weekStart` (ngay thu Hai).
//  doctors:  [{ id, specialty }] bac si active;  existing: ca APPROVED da co trong tuan [{ doctor_id, specialty, date, template }];
//  leaves:   [{ doctor_id, from_date, to_date }] ky nghi da duyet; now/leadMs: chi xep ca bat dau sau it nhat 24 gio.
// Moi ung vien deu di qua checkShiftRules (5 luat) nhu mot ca bac si tu dang ky. Chon ca it nguoi nhat cua chuyen khoa truoc,
// roi tranh don nhieu ca vao mot ngay. Ham thuan tuy va on dinh: chay lai voi ket qua da co thi tra ve mang rong.
function buildRoster({ weekStart, doctors, leaves = [], existing = [], now = Date.now(), leadMs = MIN_LEAD_MS, target = TARGET_BLOCKS }) {
  const days = ROSTER_WEEKDAYS.map((wd) => addDaysStr(weekStart, (wd + 6) % 7));
  const blocks = [];
  for (const date of days) for (const t of SHIFT_TEMPLATES) blocks.push({ date, tpl: t.key, start: t.start, end: t.end, key: blockKey(date, t.key), idx: blocks.length, startAt: localDate(date, t.start).getTime(), weekday: new Date(`${date}T00:00:00`).getDay() });
  const tplOf = (k) => SHIFT_TEMPLATES.find((t) => t.key === k);
  const ex = existing.filter((s) => (s.status || 'APPROVED') === 'APPROVED' && days.includes(s.date));
  const bySpec = new Map();
  for (const d of [...doctors].sort((a, b) => (a.id < b.id ? -1 : 1))) { if (!bySpec.has(d.specialty)) bySpec.set(d.specialty, []); bySpec.get(d.specialty).push(d); }
  const out = [];
  for (const [spec, docs] of bySpec) {
    const cover = new Map(blocks.map((b) => [b.key, 0]));
    for (const s of ex) if (s.specialty === spec) cover.set(blockKey(s.date, s.template), (cover.get(blockKey(s.date, s.template)) || 0) + 1);
    docs.forEach((doc, di) => {
      const have = new Set(); const dayCnt = new Map(); const dayShifts = new Map();
      const addMine = (date, tpl) => { have.add(blockKey(date, tpl)); dayCnt.set(date, (dayCnt.get(date) || 0) + 1); const t = tplOf(tpl); dayShifts.set(date, [...(dayShifts.get(date) || []), { start_time: t.start, end_time: t.end }]); };
      for (const s of ex) if (s.doctor_id === doc.id) addMine(s.date, s.template);
      const myLeaves = leaves.filter((l) => l.doctor_id === doc.id);
      for (let need = target - have.size; need > 0; need--) {
        let best = null; let bestScore = null;
        for (const b of blocks) {
          if (have.has(b.key) || b.startAt - now < leadMs) continue;
          if (myLeaves.some((l) => b.date >= l.from_date && b.date <= l.to_date)) continue;
          if (checkShiftRules({ doctorStatus: 'active', shift: { weekday: b.weekday, startTime: b.start, endTime: b.end, startDate: b.date }, sameDay: dayShifts.get(b.date) || [], now: 0 })) continue;
          const score = [cover.get(b.key) || 0, dayCnt.get(b.date) || 0, (b.idx + di * 5) % blocks.length];
          if (!best || score[0] < bestScore[0] || (score[0] === bestScore[0] && (score[1] < bestScore[1] || (score[1] === bestScore[1] && score[2] < bestScore[2])))) { best = b; bestScore = score; }
        }
        if (!best) break;
        addMine(best.date, best.tpl); cover.set(best.key, (cover.get(best.key) || 0) + 1);
        out.push({ doctorId: doc.id, specialty: spec, date: best.date, template: best.tpl, weekday: best.weekday, startTime: best.start, endTime: best.end });
      }
    });
  }
  return out;
}

// Chon bac si cho benh nhan khi khong tu chon: it lich nhat trong ngay duoc xet truoc, hoa thi theo id cho on dinh.
// cands: cac slot AVAILABLE cung gio cua cac bac si cung chuyen khoa; load: Map doctor_id -> so lich trong ngay.
const rankDoctors = (cands, load = new Map()) => [...cands].sort((a, b) => (load.get(a.doctor_id) || 0) - (load.get(b.doctor_id) || 0) || (a.doctor_id < b.doctor_id ? -1 : a.doctor_id > b.doctor_id ? 1 : 0));

// ----- Bao ban dot xuat co ly do chinh dang -----
const EXCUSE_LIMIT = 2;                                   // so lan bao ban dot xuat duoc mien trong cua so duoi day
const EXCUSE_WINDOW_DAYS = 30;
const EXCUSE_REASONS = ['EMERGENCY', 'SICK', 'FAMILY', 'OTHER'];
// `priorExcused` lan da bao trong cua so 30 ngay. Du luot mien thi EXCUSED (khong tinh vang);
// het luot van duoc huy hoac chuyen lich va hoan tien cho benh nhan nhung tinh nhu mot lan vang (COUNTED).
const excuseDecision = (priorExcused, limit = EXCUSE_LIMIT) => (priorExcused < limit ? 'EXCUSED' : 'COUNTED');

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
  MIN_WEEKLY_MIN, SHIFT_TEMPLATES, ROSTER_WEEKDAYS, SLOT_MINUTES, TARGET_BLOCKS, FEE_BY_SPECIALTY, DEFAULT_FEE, feeFor, weeklyMinutes, addDaysStr, mondayOf, rosterWeeks, blockKey, buildRoster, rankDoctors,
  EXCUSE_LIMIT, EXCUSE_WINDOW_DAYS, EXCUSE_REASONS, excuseDecision };