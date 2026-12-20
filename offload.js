// Sunucuya gönderme: bu bilgisayar bir bölümü hazırlarken sırada en az 2 dosya bekliyorsa ve boşta
// bir sunucu (VDS: ekransız çalışan Forge) varsa, sıranın EN SONUNDAKİ dosya depoya yüklenir ve
// sunucu onu hazırlar. Bilgisayar boştayken hiçbir şey gönderilmez: öncelik her zaman bu bilgisayar.
// Yükleme başarısız olursa dosya sıraya geri döner, burada hazırlanır.
const fs = require("node:fs");
const path = require("node:path");

const CHECK_MS = 60_000;
const POLL_MS = 30_000;
const SIGN_BATCH = 10;
const MIN_WAITING = 2;

async function putPart(url, buf, signal) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { method: "PUT", body: buf, signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]) });
      if (!res.ok) throw new Error(`depo ${res.status}`);
      const etag = res.headers.get("etag");
      if (!etag) throw new Error("depo parça kimliği vermedi");
      return etag;
    } catch (err) {
      last = err;
      if (signal.aborted) throw err;
      await new Promise((r) => setTimeout(r, attempt * 5000));
    }
  }
  throw last;
}

class Offloader {
  constructor(engine) {
    this.engine = engine;
    this.sending = null; // { item, abort }
    this.checkTimer = setInterval(() => this.tick().catch(() => {}), CHECK_MS);
    this.pollTimer = setInterval(() => this.poll().catch(() => {}), POLL_MS);
  }

  stop() {
    clearInterval(this.checkTimer);
    clearInterval(this.pollTimer);
    this.sending?.abort.abort();
  }

  /** Kart kaldırılırsa ya da program kapanırsa süren gönderim durur. */
  cancel(item) {
    if (this.sending?.item === item) this.sending.abort.abort();
  }

  async tick() {
    const e = this.engine;
    const local = e.local;
    if (this.sending || e.stopped || e.cfg.offload === false || e.cfg.server || !e.device || !local) return;
    // Bilgisayar boştaysa kendisi hazırlar: yalnızca bir bölüm işlenirken gönderilir.
    if (!e.current || e.current.kind !== "job") return;
    const waiting = local.items.filter((i) => i.status === "ready" && (!i.ai || (e.device.approved && e.ai.ready)));
    if (waiting.length < MIN_WAITING) return;
    const item = waiting[waiting.length - 1];
    const st = await e.api.offloadAvailable(!!item.ai).catch(() => null);
    if (!st?.available || item.status !== "ready") return;
    await this.send(item, st.server || "sunucu");
  }

  async send(item, server) {
    const e = this.engine;
    const ai = !!item.ai;
    const abort = new AbortController();
    this.sending = { item, abort };
    item.status = "offloading";
    item.error = "";
    item.progress = 0;
    item.stage = `${server} sunucusuna gönderiliyor`;
    e.local.changed();
    e.log(`⇪ ${item.name}: bu bilgisayar meşgul, boştaki sunucuya (${server}) gönderiliyor.`);
    let up = null;
    try {
      const size = fs.statSync(item.path).size;
      up = await e.api.offload({ action: "start", fileName: item.name, size, ai });
      const parts = [];
      const fd = fs.openSync(item.path, "r");
      try {
        for (let first = 1; first <= up.partCount; first += SIGN_BATCH) {
          const nums = [];
          for (let n = first; n < Math.min(first + SIGN_BATCH, up.partCount + 1); n++) nums.push(n);
          const { urls } = await e.api.offload({ action: "sign", key: up.key, uploadId: up.uploadId, partNumbers: nums, ai });
          for (const n of nums) {
            if (abort.signal.aborted || item.status !== "offloading") throw new Error("Vazgeçildi.");
            const start = (n - 1) * up.partSize;
            const len = Math.min(up.partSize, size - start);
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, start);
            parts.push({ PartNumber: n, ETag: await putPart(urls[n], buf, abort.signal) });
            item.progress = (start + len) / size;
            item.stage = `${server} sunucusuna gönderiliyor %${Math.round(item.progress * 100)}`;
            e.local.changed();
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      const subtitle = item.subtitle && fs.existsSync(item.subtitle) ? { name: path.basename(item.subtitle), text: fs.readFileSync(item.subtitle, "utf8") } : undefined;
      const f = item.form;
      const res = await e.api.offload({
        action: "complete",
        key: up.key,
        uploadId: up.uploadId,
        parts,
        anilistId: f.anilistId,
        season: f.season,
        episode: f.episode,
        dubbing: f.dubbing,
        credits: f.credits,
        ai,
        skips: f.skips || e.local.lastSkips(item) || [],
        ...(subtitle ? { subtitle } : {}),
      });
      up = null;
      item.status = "remote";
      item.remoteJob = res.job.id;
      item.remoteServer = server;
      item.progress = 0;
      item.stage = `${server} sunucusunda sırada`;
      e.log(`✓ ${item.name} sunucuya gönderildi; ${server} hazırlayıp yayına alacak.`);
    } catch (err) {
      if (up) await e.api.offload({ action: "abort", key: up.key, uploadId: up.uploadId, ai }).catch(() => {});
      if (item.status === "offloading") {
        item.status = "ready";
        item.progress = 0;
        item.stage = "";
      }
      if (!abort.signal.aborted) e.log(`⚠ ${item.name} sunucuya gönderilemedi (${err.message}); bu bilgisayarda hazırlanacak.`);
    } finally {
      this.sending = null;
      e.local.changed();
    }
  }

  /** Sunucuya gönderilen işlerin durumu kartlara yansır. */
  async poll() {
    const e = this.engine;
    if (!e.local || !e.device) return;
    for (const item of e.local.items.filter((i) => i.status === "remote" && i.remoteJob)) {
      const st = await e.api.offloadJob(item.remoteJob).catch((err) => (err.status === 404 ? { status: "failed", error: "İş sitede bulunamadı." } : null));
      if (!st) continue;
      const where = item.remoteServer || "sunucu";
      if (st.status === "ready") {
        e.log(`✓ Yayında (${where}): ${item.name}`);
        e.local.finished(item, true, {});
        e.emit("done", { title: item.name, ok: true });
      } else if (st.status === "failed") {
        e.local.finished(item, false, { error: `${where}: ${st.error || "hata"}` });
      } else if (st.status === "canceled") {
        e.local.finished(item, false, { canceled: true });
      } else {
        item.progress = Math.max(0, Math.min(1, (Number(st.progress) || 0) / 100));
        item.stage = st.status === "queued" ? `${where} sunucusunda sırada` : `${where}: ${st.stage || "hazırlanıyor"}`;
        e.local.changed();
      }
    }
  }
}

module.exports = { Offloader };
