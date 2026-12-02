'use strict';
// Transactional outbox: su kien duoc ghi ben vung vao collection `outbox` cua chinh database service truoc,
function createOutbox({ col, send, log = () => {}, batch = 100, now = () => new Date().toISOString(), scrub = null }) {
  let last = 0, flushing = false, again = false;
  const nextSeq = () => (last = Math.max(last + 1, Date.now() * 1000)); // tang dan trong tien trinh: giu thu tu gui

  async function flush() {
    if (flushing) { again = true; return; }
    flushing = true;
    try {
      do {
        again = false;
        const list = await col.all({ sent: false }, { sort: { seq: 1 }, limit: batch });
        for (const o of list) {
          try { await send(o.msg); }
          catch (e) { log(`outbox: gui ${o.msg.type} loi, se thu lai (${e.message})`); await col.update({ id: o.id }, { $inc: { attempts: 1 } }).catch(() => {}); again = false; return; }
          await col.set({ id: o.id }, { sent: true, sent_at: now(), ...(scrub ? { msg: scrub(o.msg) } : {}) });
        }
        if (list.length === batch) again = true;
      } while (again);
    } finally { flushing = false; }
  }

  // Ghi su kien vao outbox roi kich hoat relay (khong cho gui xong).
  async function add(msg) {
    await col.insert({ id: msg.id, seq: nextSeq(), sent: false, attempts: 0, created_at: now(), msg });
    flush().catch((e) => log(`outbox: ${e.message}`));
  }

  // Don cac ban ghi da gui cu hon `olderThanMs` (mac dinh 1 ngay) de collection khong phinh to.
  const cleanup = (olderThanMs = 864e5) => col.del({ sent: true, sent_at: { $lt: new Date(Date.now() - olderThanMs).toISOString() } });
  return { add, flush, cleanup };
}
module.exports = { createOutbox };