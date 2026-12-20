// İş döngüsü: siteden sıradaki işi alır (/api/worker/claim), işler, yükler, bitirir.
// İşleyici veritabanına ya da depoya doğrudan erişmez; site yalnızca üstlenilen işe izin verir.
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { Api, putFile, VERSION } = require("./api");
const { downloadSource } = require("./download");
const media = require("./media");
const { missingFonts, findSystemFonts } = require("./fontcheck");
const { ReelCompressor } = require("./reels");
const preview = require("./preview");
const { AiTranslator } = require("./ai");
const { Offloader } = require("./offload");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * Boşta "iş var mı?" sorma aralığı. Bu istek sitede "çevrimiçiyim" yerine de geçer, boşta ayrıca
 * heartbeat gönderilmez. (Eskiden 15 sn + 25 sn'de bir istek: sürekli açık tek bir bilgisayar
 * sitenin aylık sunucu kotasının yarısını yiyordu.) Dosya sürüklenince / ayar değişince beklemeden sorulur.
 */
const IDLE_POLL_MS = 90_000;
/** İş yokken (duraklatıldı, çalışma saati dışı) sitenin "çevrimiçi" görmesi için haber verme aralığı. */
const IDLE_BEAT_MS = 120_000;
class CanceledError extends Error {}

// Genel ilerleme: indirme %0-30, encode %30-85, yükleme %85-100
const WEIGHTS = { downloading: [0, 30], encoding: [30, 85], uploading: [85, 100] };
const overall = (status, fraction) => {
  const [a, b] = WEIGHTS[status] || [0, 100];
  return Math.round(a + (b - a) * Math.max(0, Math.min(1, fraction)));
};
const mb = (n) => `${Math.round(n / 1024 / 1024)} MB`;
const safeName = (s) => String(s).replace(/[^\w.\- ]+/g, "_").slice(0, 100);

/** Şu an çalışma saatleri içinde miyiz? (ör. 01:00-09:00, gece yarısını geçebilir) */
function inSchedule(schedule, now = new Date()) {
  if (!schedule?.enabled) return true;
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const cur = now.getHours() * 60 + now.getMinutes();
  const from = toMin(schedule.from);
  const to = toMin(schedule.to);
  if (from === to) return true;
  return from < to ? cur >= from && cur < to : cur >= from || cur < to;
}

class Engine extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.api = new Api(cfg);
    this.paused = false;
    this.stopped = false;
    this.state = "starting"; // starting | idle | working | paused | waiting | error | auth
    this.message = "Başlatılıyor…";
    this.device = null; // { name, team, approved }
    this.current = null; // { id, title, status, stage, progress }
    this.queue = [];
    this.recent = [];
    this.logs = [];
    this.stats = { done: 0, failed: 0, bytes: 0, seconds: 0 };
    this.abort = null;
    this.reels = new ReelCompressor(this);
    this.local = null; // masaüstünde: sürüklenen / izlenen klasördeki dosyalar (local.js)
    this.pendingPreview = null; // { data, resolve }
    // Yapay çeviri (onaylı cihaz): site yeni çeviriye izin veriyor mu (indirimli saat, bakiye, günlük sınır)
    this.ai = { ready: false, message: "", until: "", at: 0 };
  }

  /** Masaüstü sürümü yerel dosya sırasını bağlar (sunucuda yok). */
  attachLocal(local) {
    this.local = local;
    // Meşgulken sıradaki dosyayı boştaki sunucuya gönderme (offload.js)
    this.offloader ??= new Offloader(this);
  }
  settings() {
    return this.cfg;
  }

  // --- durum yayını ----------------------------------------------------------------
  snapshot() {
    return {
      state: this.paused && !this.current ? "paused" : this.state,
      message: this.message,
      paused: this.paused,
      current: this.current,
      queue: this.queue,
      recent: this.recent,
      logs: this.logs.slice(-120),
      device: this.device,
      stats: this.stats,
      version: VERSION,
      encoder: this.cfg.encoder,
      local: this.local ? this.local.view() : [],
      canLocal: !!this.device && Number(this.device.translatorId) > 0,
      canAi: !!this.device?.approved,
      ai: { ready: this.ai.ready, message: this.ai.message, until: this.ai.until },
      preview: this.pendingPreview ? this.pendingPreview.data : null,
    };
  }
  emitState() {
    this.emit("state", this.snapshot());
  }
  log(text) {
    const line = `${new Date().toLocaleTimeString("tr-TR")}  ${text}`;
    this.logs.push(line);
    if (this.logs.length > 400) this.logs.splice(0, this.logs.length - 400);
    this.emit("log", line);
    this.emitState();
  }
  setState(state, message) {
    this.state = state;
    this.message = message;
    this.emitState();
  }
  idleState() {
    if (this.paused) return ["paused", "Duraklatıldı"];
    if (!inSchedule(this.cfg.schedule)) return ["waiting", `Çalışma saatleri dışında (${this.cfg.schedule.from}–${this.cfg.schedule.to})`];
    return ["idle", "Yeni iş bekleniyor"];
  }

  /** Ayarlar değişince (yeniden başlatmadan). */
  updateConfig(cfg) {
    const tokenChanged = cfg.token !== this.cfg.token || cfg.siteUrl !== this.cfg.siteUrl;
    this.cfg = { ...cfg, limits: this.cfg.limits };
    this.api = new Api(this.cfg);
    if (tokenChanged) {
      this.device = null;
      this.hello().catch(() => {});
    }
    if (!this.current) this.setState(...this.idleState());
    this.wake();
  }

  /** Boşta beklemeyi kes: sıradaki iş hemen sorulsun (dosya eklendi, ayar değişti, devam edildi). */
  wake() {
    const fn = this.wakeFn;
    this.wakeFn = null;
    fn?.();
  }

  /** wake() ile erken bitebilen bekleme. */
  idleSleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.wakeFn = null;
        resolve();
      }, ms);
      this.wakeFn = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  // --- yaşam döngüsü --------------------------------------------------------------
  async start() {
    fs.mkdirSync(this.cfg.workDir, { recursive: true });
    // Bilgisayar iş ortasında kapandıysa önceki işlerden kalan klasörleri temizle.
    for (const name of fs.readdirSync(this.cfg.workDir)) {
      if (!/^[a-z0-9]{15}$/.test(name)) continue;
      fs.rmSync(path.join(this.cfg.workDir, name), { recursive: true, force: true });
    }
    await this.hello().catch(() => {});
    // İş sürerken 25 sn'de bir (iptal edildi mi kontrolü); boşta claim yeterli; duraklatılmışken 2 dakikada bir.
    this.hbTimer = setInterval(() => {
      if (this.current) return this.heartbeat();
      if (this.state !== "idle" && Date.now() - (this.lastBeat || 0) >= IDLE_BEAT_MS) this.heartbeat();
    }, 25_000);
    this.loop();
  }

  /** Anahtar geçerli mi, hangi ekip, onaylı mı. */
  async hello() {
    if (!this.cfg.token) {
      this.device = null;
      this.setState("auth", "Giriş yapılmamış. Animke hesabınla giriş yap.");
      return false;
    }
    try {
      const data = await this.api.hello();
      const first = !this.device;
      this.device = data.device;
      const l = data.limits || {};
      this.cfg.limits = {
        maxGb: l.maxGb || 4,
        maxBytes: (l.maxGb || 4) * 1024 ** 3,
        minSeconds: l.minSeconds || 30,
        maxMinutes: l.maxMinutes || 180,
      };
      if (first) {
        this.log(
          `Bağlandı: ${data.device.name} · ${data.device.team}${data.device.approved ? " · onaylı (tüm ekipler)" : " · yalnızca kendi ekibinin bölümleri"}`,
        );
      }
      if (this.state === "auth" || this.state === "starting" || this.state === "error") this.setState(...this.idleState());
      this.heartbeat();
      return true;
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        this.device = null;
        this.setState("auth", err.message || "Bu bilgisayarın bağlantısı kaldırılmış. Yeniden giriş yap.");
      } else {
        this.setState("error", err.message);
      }
      throw err;
    }
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.hbTimer);
    this.offloader?.stop();
    this.wake();
    const cur = this.current;
    this.abort?.abort();
    // Süren iş başkası alabilsin diye sıraya geri bırakılır.
    if (cur?.kind === "job" && !cur.published) await this.api.job(cur.id, "fail", { release: true }).catch(() => {});
    if (cur?.kind === "reel") await this.api.reel(cur.id, "fail", { release: true }).catch(() => {});
    await this.api.heartbeat("offline").catch(() => {});
  }

  /** Süren işi bırak (çıkış yapılırken): iş sıraya geri döner, başkası alır. */
  async releaseCurrent() {
    const cur = this.current;
    if (!cur) return;
    this.releasing = true;
    this.abort?.abort();
    if (cur.kind === "job" && !cur.published) await this.api.job(cur.id, "fail", { release: true }).catch(() => {});
    if (cur.kind === "reel") await this.api.reel(cur.id, "fail", { release: true }).catch(() => {});
  }

  setPaused(value) {
    this.paused = value;
    if (!this.current) this.setState(...this.idleState());
    this.heartbeat();
    this.wake();
    this.log(value ? "Duraklatıldı (şu anki iş bitince yenisi alınmaz)." : "Devam ediliyor.");
  }

  heartbeat() {
    if (!this.device) return;
    this.lastBeat = Date.now();
    const state = this.current ? "working" : this.idleState()[0];
    this.api
      .heartbeat(state, this.current?.kind === "job" ? this.current.id : "")
      .then((r) => {
        // İş silindi / iptal edildi / başka bilgisayara geçti: bekletmeden bırak.
        if (r?.jobValid === false && this.current?.kind === "job" && this.abort && !this.abort.signal.aborted) {
          this.log("Bu iş sitede silinmiş ya da iptal edilmiş; bırakılıyor.");
          this.abort.abort();
        }
        if (this.device && typeof r?.approved === "boolean" && r.approved !== this.device.approved) {
          this.device.approved = r.approved;
          this.log(r.approved ? "Yönetici onayladı: artık tüm ekiplerin bölümleri işlenebilir." : "Onay kaldırıldı: yalnızca kendi ekibinin bölümleri.");
        }
      })
      .catch((err) => {
        if (err.status === 401 || err.status === 403) {
          this.device = null;
          this.setState("auth", err.message || "Bu bilgisayarın bağlantısı kaldırılmış. Yeniden giriş yap.");
        }
      });
  }

  async loop() {
    while (!this.stopped) {
      let wait = 15_000;
      try {
        if (!this.device) {
          await this.hello().catch(() => {});
          await sleep(this.state === "auth" ? 10_000 : 30_000);
          continue;
        }
        const [idle, message] = this.idleState();
        if (idle !== "idle") {
          if (this.state !== idle) this.setState(idle, message);
          await sleep(5_000);
          continue;
        }
        // Önce bu bilgisayardaki dosyalar (sürüklenen / izlenen klasör), sonra sitedeki sıra.
        if (this.device.approved && this.local?.hasAiReady()) await this.refreshAi();
        const localItem = this.local?.next(this.device.approved && this.ai.ready);
        if (localItem) {
          await this.processLocal(localItem);
          continue;
        }
        const res = await this.api.claim({ help: this.cfg.help, reels: this.cfg.reels });
        this.lastBeat = Date.now();
        if (typeof res.approved === "boolean" && res.approved !== this.device.approved) {
          this.device.approved = res.approved;
          this.log(res.approved ? "Yönetici onayladı: artık tüm ekiplerin bölümleri işlenebilir." : "Onay kaldırıldı: yalnızca kendi ekibinin bölümleri.");
        }
        if (res.job) {
          await this.process(res.job);
          continue;
        }
        if (res.reel) {
          await this.reels.process(res.reel);
          continue;
        }
        this.queue = res.queue || [];
        if (this.state !== "idle" || this.message !== message) this.setState("idle", message);
        else this.emitState();
        wait = IDLE_POLL_MS;
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          this.device = null;
          this.setState("auth", err.message);
        } else if (err.status === 409) {
          // Sunucu ayarı eksik (ör. PocketBase alanı): uzun bekle.
          this.setState("error", err.message);
          wait = 60_000;
        } else {
          this.setState("error", `Bağlantı hatası: ${err.message}`);
          wait = 30_000;
        }
        this.log(`Hata: ${err.message}`);
      }
      await this.idleSleep(wait);
    }
  }

  // --- ilerleme bildirimi (iptal kontrolü dahil) -------------------------------------
  async report(job, status, fraction, stage, force = false) {
    const progress = overall(status, fraction);
    this.current = { ...this.current, status, stage, progress };
    if (job.item) {
      job.item.progress = progress;
      job.item.stage = stage;
    }
    this.emitState();
    const now = Date.now();
    if (!force && this.lastReport && now - this.lastReport < 4000 && this.lastStatus === status) return;
    this.lastReport = now;
    this.lastStatus = status;
    const res = await this.api.job(job.id, "progress", { status, stage, progress }).catch((err) => {
      // İş başka işleyiciye geçti / silindi: bırak.
      if (err.status === 409 || err.status === 404) return { canceled: true };
      return null;
    });
    if (res?.canceled) {
      this.abort?.abort();
      throw new CanceledError("Fansub işi iptal etti.");
    }
  }

  /** Yapay çeviri bölümüne başlamadan önce siteye sorar (2 dakikada bir). */
  async refreshAi(force = false) {
    if (!force && Date.now() - this.ai.at < 120_000) return;
    try {
      const r = await this.api.aiStatus();
      this.ai = { ready: !!r.ready, message: r.message || "", until: r.until || "", at: Date.now() };
    } catch (err) {
      this.ai = { ready: false, message: err.message, until: "", at: Date.now() };
    }
    this.emitState();
  }

  // --- tek bir bölüm işi ---------------------------------------------------------------
  async process(job) {
    const title = `${job.animeName} · S${job.season} B${job.episode}`;
    const dir = path.join(this.cfg.workDir, job.id);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const started = Date.now();
    this.current = { kind: "job", id: job.id, title, team: job.team, status: "downloading", stage: "İndiriliyor", progress: 0, started };
    this.setState("working", `İşleniyor: ${title}`);
    this.lastReport = 0;
    this.log(`▶ ${title} (${job.team})`);
    this.heartbeat();
    const bg = (p) =>
      p.catch((e) => {
        if (e instanceof CanceledError) this.abort?.abort();
      });
    // Yapay çeviri kodlamayla aynı anda yürür: hata verirse kodlama hemen durur ve işin hatası
    // "İptal edildi" değil, çevirinin kendi mesajı olur.
    let aiFailure = null;

    try {
      // 1) İndir: panelden yüklenen dosya (imzalı adres) ya da fansubun verdiği bağlantı.
      const src = job.source.kind === "local"
        ? { path: job.source.path, name: path.basename(job.source.path), size: fs.statSync(job.source.path).size }
        : await downloadSource(
        job.source.url,
        dir,
        (done, total) => bg(this.report(job, "downloading", total ? done / total : 0, total ? `İndiriliyor ${mb(done)} / ${mb(total)}` : `İndiriliyor ${mb(done)}`)),
        signal,
        this.cfg.limits.maxBytes,
      );
      if (signal.aborted) throw new CanceledError("İptal edildi.");
      this.log(job.source.kind === "local" ? `Yerel dosya: ${src.name} (${mb(src.size)})` : `İndirildi: ${src.name} (${mb(src.size)})`);

      // 2) Çözümle
      await this.report(job, "encoding", 0, "Dosya inceleniyor", true);
      const info = await media.probe(this.cfg, src.path);
      const picks = media.pickStreams(info);
      const { minSeconds, maxMinutes } = this.cfg.limits;
      if (!picks.duration) throw new Error("Videonun süresi okunamadı; dosya bozuk olabilir.");
      if (picks.duration < minSeconds) throw new Error(`Video çok kısa (${Math.round(picks.duration)} sn). En az ${minSeconds} saniye olmalı.`);
      if (picks.duration > maxMinutes * 60) throw new Error(`Video çok uzun (${Math.round(picks.duration / 60)} dk). En fazla ${maxMinutes} dakika olabilir.`);
      this.log(
        `Görüntü: ${picks.video.codec_name} ${picks.video.width}x${picks.video.height} ${picks.video.pix_fmt} · ses: ${picks.audio?.codec_name || "yok"} · altyazı: ${picks.subtitle?.codec_name || "yok"} · font: ${picks.fonts.length}`,
      );

      // İlerleme: yapay çeviri video kodlamasıyla AYNI ANDA yürür (altyazı videoya gömülmez, kodlama
      // onu beklemez). Çubuk ikisinin toplamıdır: çeviri %35, kodlama %65; etikette ikisi birden görünür.
      const aiProg = { f: 0, text: "" };
      const encProg = { f: 0, text: "" };
      const overallF = () => (job.ai ? 0.35 * aiProg.f + 0.65 * encProg.f : encProg.f);
      const label = () => [encProg.text, job.ai && aiProg.f < 1 ? aiProg.text : ""].filter(Boolean).join(" · ") || "Hazırlanıyor";
      const reportEnc = (f, text) => {
        encProg.f = f;
        encProg.text = text;
        return this.report(job, "encoding", overallF(), label());
      };
      const reportAi = (f, text) => {
        aiProg.f = f;
        aiProg.text = text;
        return this.report(job, "encoding", overallF(), label());
      };

      // 3) Altyazı: fansubun yüklediği dosya öncelikli, yoksa MKV içinden
      let subFile = null;
      let aiTask = null;
      if (job.ai) {
        aiTask = this.aiSubtitle(job, info, picks, src, dir, signal, reportAi);
        aiTask.catch((err) => {
          if (err instanceof CanceledError || signal.aborted) return;
          aiFailure = err;
          this.abort?.abort(); // kodlamayı boşuna sürdürme
        });
      } else if (job.localSubtitle) {
        const raw = path.join(dir, `yuklenen${path.extname(job.localSubtitle).toLowerCase()}`);
        fs.copyFileSync(job.localSubtitle, raw);
        subFile = await media.normalizeSubtitle(this.cfg, raw, path.join(dir, "altyazi.ass"), signal);
        this.log(`Altyazı: dosyanın yanındaki ${path.basename(job.localSubtitle)} kullanıldı.`);
      } else if (job.hasSubtitle) {
        const res = await this.api.subtitle(job.id, signal);
        const name = decodeURIComponent(res.headers.get("x-file-name") || "altyazi.ass");
        const raw = path.join(dir, `yuklenen${(path.extname(name) || ".ass").toLowerCase().replace(/[^.a-z]/g, "")}`);
        fs.writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
        subFile = await media.normalizeSubtitle(this.cfg, raw, path.join(dir, "altyazi.ass"), signal);
        this.log("Altyazı: fansubun yüklediği dosya kullanıldı.");
      } else if (picks.subtitle) {
        subFile = await media.extractSubtitle(this.cfg, src.path, picks.subtitle, path.join(dir, "altyazi.ass"), signal);
        this.log(`Altyazı dosyadan çıkarıldı (${picks.subtitle.codec_name}${picks.subtitle.tags?.language ? `, ${picks.subtitle.tags.language}` : ""}).`);
      } else if (job.dubbing) {
        this.log("Altyazı yok (Türkçe dublaj; altyazı gerekmiyor).");
      } else {
        throw new Error(
          picks.imageSubtitle
            ? "Altyazı görüntü biçiminde (PGS/VobSub); metne çevrilemiyor. ASS altyazılı (softsub) MKV ya da ayrıca .ass/.srt dosyası yükleyin."
            : "Altyazı bulunamadı: videoda ayrı altyazı parçası yok (altyazı görüntüye basılmış/hardsub ya da hiç yok). ASS altyazılı (softsub) MKV ya da altyazısız video + ayrıca .ass/.srt dosyası yükleyin.",
        );
      }
      const fontFiles = picks.fonts.length ? await media.dumpFonts(this.cfg, src.path, path.join(dir, "fonts"), signal) : [];

      // 3b) Font denetimi: altyazıda kullanılıp dosyada olmayan fontlar
      const warnings = [];
      const checkFonts = (subFile) => {
        let missing = missingFonts(subFile, fontFiles);
        // Bu bilgisayarda yüklü olanlar bölüme eklenir (ör. Windows'la gelen Comic Sans MS).
        if (missing.length) {
          const { found } = findSystemFonts(missing);
          if (found.length) {
            const fontsDir = path.join(dir, "fonts");
            fs.mkdirSync(fontsDir, { recursive: true });
            for (const f of found) {
              const target = path.join(fontsDir, path.basename(f.file));
              if (!fs.existsSync(target)) fs.copyFileSync(f.file, target);
              if (!fontFiles.includes(target)) fontFiles.push(target);
            }
            this.log(`Altyazıda kullanılan ama dosyada olmayan font bilgisayardan eklendi: ${found.map((f) => f.name).join(", ")}`);
            missing = missingFonts(subFile, fontFiles);
          }
        }
        if (missing.length) {
          const list = missing.slice(0, 6).join(", ") + (missing.length > 6 ? ` +${missing.length - 6}` : "");
          warnings.push(`Eksik font: ${list}`);
          this.log(`⚠ Altyazıda kullanılan ama dosyada olmayan font: ${list}. Bu yazılar sitede varsayılan yazı tipiyle görünür.`);
        }
      };
      if (subFile) checkFonts(subFile);

      // 4) Encode (yapay çeviri bu sırada arka planda sürer; çubuk ikisinin toplamı, bkz. overallF)
      const encF = (x) => x;
      // Çubuğun payları: hangi kaliteler hazırlanacaksa süreleriyle orantılı (4K en uzunu).
      const willUhd = picks.video.height > 1080 && job.source.kind === "local" && !!this.device?.approved;
      const will720 = this.cfg.quality !== "1080" && picks.video.height > 720;
      const weights = { main: 1, low: will720 ? 0.4 : 0, uhd: willUhd ? 1.6 : 0 };
      const totalW = weights.main + weights.low + weights.uhd;
      const span = (start, w) => (f) => encF((start + f * w) / totalW);
      const mainF = span(0, weights.main);
      const lowF = span(weights.main, weights.low);
      const uhdF = span(weights.main + weights.low, weights.uhd);
      const stageText = (name, f) => `${name} %${Math.round(f * 100)}`;
      const out = path.join(dir, "video.mp4");
      const enc = await media.encode(
        this.cfg,
        src.path,
        picks,
        out,
        (f) => bg(reportEnc(mainF(f), stageText(`Encode ${Math.min(picks.video.height, 1080)}p`, f))),
        signal,
        (t) => this.log(t),
      );
      if (signal.aborted) throw new CanceledError("İptal edildi.");
      const outSize = fs.statSync(out).size;
      this.log(`Encode bitti (${enc.method}): ${enc.width}x${enc.height}, ${mb(outSize)}`);

      // 4b) İkinci kalite: 720p (yavaş internet / telefon). Ayarda kapalıysa ya da kaynak zaten 720p ise yok.
      let low = null;
      if (this.cfg.quality !== "1080" && enc.height > 720) {
        const out720 = path.join(dir, "video_720.mp4");
        const picks720 = media.pickStreams(await media.probe(this.cfg, out));
        const enc720 = await media.encode(
          this.cfg,
          out,
          picks720,
          out720,
          (f) => bg(reportEnc(lowF(f), stageText("Encode 720p", f))),
          signal,
          (t) => this.log(t),
          { maxHeight: 720, forceEncode: true },
        );
        if (signal.aborted) throw new CanceledError("İptal edildi.");
        const size720 = fs.statSync(out720).size;
        if (size720 >= outSize * 0.85) {
          this.log(`720p atlandı: ${mb(size720)}, ana sürümden (${mb(outSize)}) küçük değil.`);
        } else {
          low = { path: out720, width: enc720.width, height: enc720.height, size: size720 };
          this.log(`720p hazır: ${low.width}x${low.height}, ${mb(low.size)}`);
        }
      }

      // 4b2) 4K ek kalite: kaynak 1080p'den büyükse, yalnızca onaylı Forge'un kendi dosyasında
      // (yapay çeviriyi kullanabilenler). Panelden gelen işlerde ve yardım edilen işlerde yok.
      // Başarısız olursa bölüm 1080p/720p ile yine yayına girer.
      let uhd = null;
      if (willUhd) {
        const outUhd = path.join(dir, "video_2160.mp4");
        const v = picks.video;
        const srcBps = Number(v.bit_rate) || Number(v.tags?.BPS) || Number(v.tags?.["BPS-eng"]) || (picks.duration ? (src.size * 8) / picks.duration : 0);
        try {
          const encU = await media.encodeUhd(
            this.cfg,
            src.path,
            picks,
            outUhd,
            (f) => bg(reportEnc(uhdF(f), stageText("4K hazırlanıyor", f))),
            signal,
            (t) => this.log(t),
            srcBps,
          );
          if (signal.aborted) throw new CanceledError("İptal edildi.");
          uhd = { path: outUhd, width: encU.width, height: encU.height, codec: encU.codec, size: fs.statSync(outUhd).size };
          this.log(`4K hazır (${encU.method}): ${uhd.width}x${uhd.height} ${uhd.codec}, ${mb(uhd.size)}`);
        } catch (err) {
          if (err instanceof CanceledError || signal.aborted) throw err;
          warnings.push("4K eklenemedi");
          this.log(`⚠ 4K eklenemedi, bölüm 1080p ile yayınlanacak: ${String(err?.message || err).slice(0, 200)}`);
        }
      }

      // 4b3) Yapay çeviri: kodlama bitti, çeviri sürüyorsa onu bekle (çubukta yalnızca çeviri kalır).
      if (aiTask) {
        encProg.f = 1;
        encProg.text = "";
        await bg(this.report(job, "encoding", overallF(), label(), true));
        subFile = await aiTask;
        checkFonts(subFile);
      }

      // 4c) Önizleme ve opening/ending işaretleme (Forge'a sürüklenen dosyalarda, ayar açıksa).
      let skips = job.item?.form?.skips || [];
      if (job.item && this.cfg.preview) {
        const decision = await this.runPreview(job, { dir, out, subFile, hasFonts: fontFiles.length > 0, duration: picks.duration, initial: skips });
        if (!decision.approve) throw new CanceledError("Önizlemede vazgeçildi.");
        skips = decision.skips || [];
      }

      // 5) Yükle: site her dosya için imzalı adres verir, dosya doğrudan depoya gider.
      await this.report(job, "uploading", 0, "Yükleniyor", true);
      const files = [{ path: "video.mp4", file: out }];
      if (uhd) files.push({ path: "video_2160.mp4", file: uhd.path });
      if (low) files.push({ path: "video_720.mp4", file: low.path });
      if (subFile) files.push({ path: "altyazi.ass", file: subFile });
      const fontNames = [];
      for (const f of fontFiles) {
        const name = safeName(path.basename(f));
        if (!/\.(ttf|otf|ttc|otc|woff2?)$/i.test(name) || fontNames.includes(name)) continue;
        fontNames.push(name);
        files.push({ path: `fonts/${name}`, file: f });
      }
      for (const f of files) f.size = fs.statSync(f.file).size;
      const total = files.reduce((s, f) => s + f.size, 0);
      const { uploads } = await this.api.job(job.id, "upload", { files: files.map((f) => ({ path: f.path, size: f.size })) });
      let doneBytes = 0;
      for (const f of files) {
        if (signal.aborted) throw new CanceledError("İptal edildi.");
        const u = uploads.find((x) => x.path === f.path);
        if (!u) throw new Error(`Yükleme adresi alınamadı: ${f.path}`);
        await putFile(u.url, u.headers, f.file, {
          signal,
          limitBps: this.cfg.uploadLimitBps,
          onProgress: (sent) => bg(this.report(job, "uploading", (doneBytes + sent) / total, `Yükleniyor ${mb(doneBytes + sent)} / ${mb(total)}`)),
        });
        doneBytes += f.size;
      }
      if (signal.aborted) throw new CanceledError("İptal edildi.");

      // 6) Bitir: site dosyaları kontrol edip bölümü yayına alır.
      const result = await this.api.job(job.id, "complete", {
        video: { width: enc.width, height: enc.height, duration: Math.round(picks.duration) },
        ...(low ? { low: { width: low.width, height: low.height } } : {}),
        ...(uhd ? { uhd: { width: uhd.width, height: uhd.height, codec: uhd.codec } } : {}),
        subtitle: !!subFile,
        fonts: fontNames,
        warnings,
        skips,
      });
      const secs = Math.round((Date.now() - started) / 1000);
      this.stats.done++;
      this.stats.bytes += total;
      this.stats.seconds += secs;
      this.log(`✓ Yayında: ${title} (${Math.floor(secs / 60)} dk ${secs % 60} sn)${result.existed ? " — mevcut bölüm kaydına eklendi" : " — yeni bölüm"}`);
      this.pushRecent({
        id: job.id,
        title,
        ok: true,
        note: `${uhd ? "4K + " : ""}${enc.height}p${low ? " + 720p" : ""} · ${mb(total)} · ${Math.floor(secs / 60)} dk${warnings.length ? ` · ⚠ ${warnings[0]}` : ""}`,
      });
      this.emit("done", { title, ok: true, warning: warnings[0] || "" });
      // Bölüm yayında: kart hemen "Yayında" olur (yedekleme sürerken "Hazırlanıyor %100"de kalmasın),
      // kapanırken siteye iptal gönderilmez.
      if (this.current) this.current.published = true;
      if (job.item) {
        this.local.finished(job.item, true, { skips });
        job.item.published = true;
      }
      // 7) Yedek: bölüm yayında; yayına giden dosyaların hepsi (4K, 1080p ve 720p video, altyazı,
      // fontlar) birebir sitenin arşivine yüklenir (orijinal kaynak değil). Başarısız olursa
      // bölüm etkilenmez. Site bir dosyayı tanımıyorsa (eski sürüm) onu atlar, gerisi yedeklenir.
      await this.archiveOutputs(job, files, signal);
      return { ok: true, skips };
    } catch (caught) {
      const err = aiFailure || caught;
      const canceled = !aiFailure && (err instanceof CanceledError || signal.aborted);
      if (this.stopped || this.releasing) return { ok: false, canceled: true }; // kapanıyor/çıkış: iş sıraya geri bırakıldı
      const message = canceled ? "İptal edildi." : String(err?.message || err).slice(0, 900);
      this.log(`${canceled ? "■ İptal" : "✗ Hata"}: ${title} — ${message}`);
      await this.api.job(job.id, "fail", canceled ? { canceled: true } : { error: message }).catch(() => {});
      if (!canceled) this.stats.failed++;
      this.pushRecent({ id: job.id, title, ok: false, note: message });
      if (!canceled) this.emit("done", { title, ok: false, error: message });
      return { ok: false, canceled, error: message };
    } finally {
      this.closePreview();
      fs.rmSync(dir, { recursive: true, force: true });
      this.current = null;
      this.abort = null;
      this.releasing = false;
      if (!this.stopped) this.setState(...this.idleState());
      this.heartbeat();
    }
  }

  /** Yayına alınmış bölümün dosyalarını (yayındakinin birebir kopyası) sitenin arşivine yükler. Hata işi bozmaz. */
  async archiveOutputs(job, files, signal) {
    try {
      if (!files.length || signal.aborted) return;
      const res = await this.api.job(job.id, "archive", { files: files.map((f) => ({ path: f.path, size: f.size })) });
      if (!res || res.skip || !res.uploads?.length) return;
      const total = files.reduce((n, f) => n + f.size, 0);
      const videos = files.filter((f) => /^video(_720|_2160)?\.mp4$/.test(f.path)).map((f) => (f.path === "video_2160.mp4" ? "4K" : f.path === "video_720.mp4" ? "720p" : "1080p"));
      this.log(`Yedekleniyor: ${videos.join(" + ")} video${files.some((f) => f.path === "altyazi.ass") ? " + altyazı" : ""} (${mb(total)})`);
      if (this.current) {
        this.current.stage = "Yedekleniyor";
        this.emitState();
      }
      const keys = [];
      const upTotal = res.uploads.reduce((n, u) => n + (files.find((x) => x.path === u.path)?.size || 0), 0) || 1;
      let upDone = 0;
      let shown = -1;
      const showProgress = (sent) => {
        const pct = Math.min(100, Math.floor(((upDone + sent) / upTotal) * 100));
        if (pct === shown || !this.current) return;
        shown = pct;
        this.current.stage = `Yedekleniyor %${pct}`;
        this.current.progress = 100;
        this.emitState();
      };
      for (const u of res.uploads) {
        const f = files.find((x) => x.path === u.path);
        if (!f) continue;
        await putFile(u.url, u.headers, f.file, { signal, limitBps: this.cfg.uploadLimitBps, onProgress: (sent) => showProgress(sent) });
        upDone += f.size;
        keys.push(u.key);
      }
      await this.api.job(job.id, "archived", { keys });
      this.log("✓ Yedeklendi.");
    } catch (err) {
      // Eski site sürümü (bilinmeyen işlem), bağlantı kopması vb.: bölüm yine yayında.
      this.log(`⚠ Yedeklenemedi: ${String(err?.message || err).slice(0, 200)}`);
    }
  }

  /** Bu bilgisayardaki dosya: sitede iş açılır (dosya hiçbir yere yüklenmez), burada hazırlanır. */
  async processLocal(item) {
    item.status = "processing";
    item.error = "";
    item.progress = 0;
    item.stage = "Başlıyor";
    this.emitState();
    let job;
    try {
      const f = item.form;
      const res = await this.api.createJob({
        anilistId: f.anilistId,
        season: f.season,
        episode: f.episode,
        dubbing: f.dubbing,
        credits: f.credits,
        ...(item.ai ? { ai: true } : {}),
      });
      job = res.job;
    } catch (err) {
      this.log(`✗ ${item.name}: ${err.message}`);
      this.local.finished(item, false, { error: err.message });
      return;
    }
    const result = await this.process({
      id: job.id,
      animeName: job.animeName,
      season: item.form.season,
      episode: item.form.episode,
      team: job.team,
      dubbing: item.form.dubbing,
      hasSubtitle: false,
      localSubtitle: item.subtitle,
      source: { kind: "local", path: item.path },
      item,
      ai: !!item.ai,
    });
    // Yayına girince kart zaten "Yayında" yapıldı (yedekleme ondan sonra).
    if (result && !item.published) this.local.finished(item, result.ok, result);
    delete item.published;
    // Sonraki yapay çeviri bölümünden önce bakiye/sınır yeniden sorulsun.
    if (item.ai) this.ai.at = 0;
  }

  /** Yapay çeviri: İngilizce altyazıyı bulur, sitede Türkçeye çevirtir; Türkçe ASS yolunu döndürür. */
  async aiSubtitle(job, info, picks, src, dir, signal, onProgress) {
    const enFile = path.join(dir, "ingilizce.ass");
    if (!job.localSubtitle && job.hasSubtitle) {
      // Sunucuya gönderilmiş yapay çeviri işi: kartın yanındaki İngilizce altyazı siteye yüklenmişti.
      const res = await this.api.subtitle(job.id, signal);
      const name = decodeURIComponent(res.headers.get("x-file-name") || "altyazi.ass");
      const raw = path.join(dir, `kaynak${(path.extname(name) || ".ass").toLowerCase().replace(/[^.a-z]/g, "")}`);
      fs.writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
      await media.normalizeSubtitle(this.cfg, raw, enFile, signal);
      this.log("Yapay çeviri kaynağı: gönderilen İngilizce altyazı.");
    } else if (job.localSubtitle) {
      const raw = path.join(dir, `kaynak${path.extname(job.localSubtitle).toLowerCase()}`);
      fs.copyFileSync(job.localSubtitle, raw);
      await media.normalizeSubtitle(this.cfg, raw, enFile, signal);
      this.log(`Yapay çeviri kaynağı: ${path.basename(job.localSubtitle)}`);
    } else {
      if (picks.turkish) throw new Error("Dosyada zaten Türkçe altyazı var; yapay çeviriye gerek yok. Bölümü Yükle sekmesinden normal yükle.");
      const en = media.pickEnglishSubtitle(info);
      if (!en) {
        throw new Error(
          picks.imageSubtitle
            ? "İngilizce altyazı görüntü biçiminde (PGS/VobSub); çevrilemez. ASS/SRT altyazılı dosya kullan ya da .ass/.srt dosyasını karta ekle."
            : "Dosyada İngilizce metin altyazı bulunamadı (hardsub ya da hiç yok). İngilizce .ass/.srt dosyasını karta ekleyebilirsin.",
        );
      }
      await media.extractSubtitle(this.cfg, src.path, en, enFile, signal);
      this.log(`Yapay çeviri kaynağı: dosyadaki İngilizce altyazı (${en.codec_name}${en.tags?.title ? `, ${en.tags.title}` : ""}).`);
    }
    const out = path.join(dir, "altyazi.ass");
    const translator = new AiTranslator(this, job, signal, (f, stage) =>
      onProgress(f, stage).catch((e) => {
        if (e instanceof CanceledError) this.abort?.abort();
      }),
    );
    await translator.run(enFile, out);
    return out;
  }

  /** Önizleme hazırlar ve fansubun kararını bekler (yayına al / vazgeç + opening/ending). */
  async runPreview(job, { dir, out, subFile, hasFonts, duration, initial = [] }) {
    await this.report(job, "encoding", 1, "Önizleme hazırlanıyor", true);
    const frames = await preview.frames(this.cfg, dir, out, subFile, hasFonts, duration).catch(() => []);
    const server = await preview.serveVideo(out);
    this.previewServer = server;
    const title = `${job.animeName} · S${job.season} B${job.episode}`;
    const data = {
      jobId: job.id,
      itemId: job.item?.id || "",
      title,
      frames,
      videoUrl: server.url,
      duration,
      suggest: job.item ? this.local.lastSkips(job.item) : null,
      initial,
    };
    this.log("Önizleme hazır: yayına almadan önce kontrol et.");
    this.emit("preview", data);
    // Beklerken site işi "takılı" saymasın diye arada bir haber verilir.
    const keepAlive = setInterval(() => this.report(job, "encoding", 1, "Önizleme bekleniyor", true).catch(() => {}), 120_000);
    try {
      await this.report(job, "encoding", 1, "Önizleme bekleniyor", true);
      if (job.item) job.item.status = "preview";
      return await new Promise((resolve) => {
        this.pendingPreview = { data, resolve };
        this.emitState();
      });
    } finally {
      clearInterval(keepAlive);
      if (job.item) job.item.status = "processing";
    }
  }

  /** Önizleme ekranından gelen karar. */
  decidePreview(decision) {
    const p = this.pendingPreview;
    if (!p) return;
    this.pendingPreview = null;
    this.emitState();
    p.resolve({ approve: !!decision?.approve, skips: Array.isArray(decision?.skips) ? decision.skips : [] });
  }

  closePreview() {
    if (this.pendingPreview) {
      const p = this.pendingPreview;
      this.pendingPreview = null;
      p.resolve({ approve: false });
    }
    this.previewServer?.close();
    this.previewServer = null;
  }

  pushRecent(item) {
    this.recent.unshift({ ...item, at: new Date().toISOString() });
    this.recent = this.recent.slice(0, 20);
    this.emitState();
  }
}

module.exports = { Engine, inSchedule };
