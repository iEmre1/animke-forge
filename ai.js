// Animke Yapay Çeviri: İngilizce ASS altyazıyı Türkçeye çevirir.
// Model anahtarı bu bilgisayarda değil sitededir.
//
// Site 2.4+ (arka plan hattı): bütün satırlar konuşan kişi, stil ve süre bilgisiyle tek istekte
// gönderilir, çeviri sitede arka planda yürür, Forge birkaç saniyede bir durumu sorar. Hiçbir istek
// uzun sürmediği için Cloudflare'in 100 saniye sınırına (HTTP 524) takılmaz.
// Eski site: satırlar parça parça gönderilir (sözlük → çeviri → editör).
// Stiller, zamanlar ve satır başı etiketleri (konum, renk vb.) korunur; yalnızca konuşma metni değişir.
const fs = require("node:fs");

const CHUNK = 40;
const PREV = 10;
const NEXT = 5;
const POLL_MS = 5000;
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/** "0:01:02.50" → saniye */
function assTime(v) {
  const m = /^\s*(\d+):(\d+):(\d+(?:\.\d+)?)\s*$/.exec(String(v || ""));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}

/** ASS dosyasındaki çevrilecek satırlar (konuşan, stil, süre ve etiket bilgisiyle). */
function parseAss(raw) {
  const rows = raw.replace(/^﻿/, "").split(/\r?\n/);
  let inEvents = false;
  let names = ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
  const entries = []; // { row, prefix, lead, clean, who, style, karaoke, pos, dur }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (/^\s*\[events\]/i.test(row)) {
      inEvents = true;
      continue;
    }
    if (/^\s*\[/.test(row)) inEvents = false;
    if (!inEvents) continue;
    if (/^format\s*:/i.test(row)) {
      names = row
        .slice(row.indexOf(":") + 1)
        .split(",")
        .map((s) => s.trim().toLowerCase());
      continue;
    }
    if (!/^dialogue\s*:/i.test(row)) continue;
    // Metin son alandır ve içinde virgül olabilir: ilk (alan sayısı - 1) virgülden sonrası metin.
    const values = [];
    let cut = row.indexOf(":") + 1;
    for (let k = 0; k < names.length - 1; k++) {
      const next = row.indexOf(",", cut);
      if (next === -1) {
        cut = 0;
        break;
      }
      values.push(row.slice(cut, next).trim());
      cut = next + 1;
    }
    if (cut === 0) continue;
    const field = (name) => {
      const idx = names.indexOf(name);
      return idx >= 0 && idx < values.length ? values[idx] : "";
    };
    const text = row.slice(cut);
    if (/\\p[1-9]/.test(text)) continue; // çizim (şekil), metin değil
    const lead = (text.match(/^(\{[^}]*\})+/) || [""])[0];
    const clean = text
      .slice(lead.length)
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\[Nn]/g, " ")
      .replace(/\\h/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean || !/[a-z]/i.test(clean)) continue;
    const tags = (text.match(/\{[^}]*\}/g) || []).join("");
    const start = assTime(field("start"));
    const end = assTime(field("end"));
    // Karaoke zamanlaması çeviride anlamını yitirir; satır düz metin olarak çevrilir.
    const leadClean = lead.replace(/\\[kK][fo]?\d+/g, "").replace(/\{\}/g, "");
    entries.push({
      row: i,
      prefix: row.slice(0, cut),
      lead: leadClean,
      clean,
      who: field("name") || field("actor"),
      style: field("style"),
      karaoke: /\\[kK][fo]?\d/.test(tags),
      pos: /\\(pos|move)\(/.test(tags),
      dur: end > start ? Math.round((end - start) * 100) / 100 : 0,
    });
  }
  return { rows, entries };
}

class AiTranslator {
  constructor(engine, job, signal, onProgress) {
    this.engine = engine;
    this.job = job;
    this.signal = signal;
    this.onProgress = onProgress;
  }

  /** Eski site için: tek bir uzun istek (başarısızsa 20/40 sn sonra yeniden). */
  async call(body) {
    for (let attempt = 1; ; attempt++) {
      if (this.signal.aborted) throw new Error("İptal edildi.");
      try {
        return await this.engine.api.translate({ jobId: this.job.id, ...body }, this.signal);
      } catch (err) {
        // Sınır, bakiye, yetki, iptal: tekrar denemek işe yaramaz.
        if (this.signal.aborted || [400, 402, 403, 404, 409, 429].includes(err.status) || attempt >= 3) throw err;
        this.engine.log(`Yapay çeviri isteği başarısız (${err.message}); ${attempt * 20} sn sonra yeniden.`);
        await sleep(attempt * 20_000, this.signal);
      }
    }
  }

  /** Site 2.4+: satırları tek seferde gönderir, çeviri bitene kadar durumu sorar. Eski sitede null döner. */
  async runServer(units, meta) {
    const lines = units.map((en, i) => {
      const e = meta.get(en) || {};
      return {
        n: i + 1,
        en,
        ...(e.who ? { who: e.who } : {}),
        ...(e.style ? { style: e.style } : {}),
        ...(e.karaoke ? { karaoke: true } : {}),
        ...(e.pos ? { pos: true } : {}),
        ...(e.dur ? { dur: e.dur } : {}),
      };
    });
    this.onProgress(0, "Yapay çeviri: başlıyor");
    let st;
    try {
      st = await this.engine.api.translate({ jobId: this.job.id, step: "start", lines }, this.signal);
    } catch (err) {
      // Eski site "start" adımını bilmez: adım adım yönteme dön.
      if (err.status === 404 && /bilinmeyen/i.test(err.message)) return null;
      throw err;
    }
    let failures = 0;
    for (;;) {
      if (this.signal.aborted) throw new Error("İptal edildi.");
      if (st?.status === "done" && st.out) break;
      if (st?.status === "error") throw new Error(`Yapay çeviri başarısız: ${st.error || "bilinmeyen hata"}`);
      const f = st?.total ? Math.min(1, st.done / st.total) : 0;
      this.onProgress(f, `Yapay çeviri: ${st?.stage || "sürüyor"} %${Math.round(f * 100)}`);
      await sleep(POLL_MS, this.signal);
      try {
        st = await this.engine.api.translateStatus(this.job.id, this.signal);
        failures = 0;
      } catch (err) {
        if (this.signal.aborted || [403, 409].includes(err.status)) throw err;
        // Ağ kesintisi ya da sitenin yeniden başlaması: çeviri sitede sürer, tekrar sorulur.
        if (++failures >= 24) throw err;
      }
    }
    const u = st.usage;
    if (u) this.engine.log(`Yapay çeviri: ${u.calls} model çağrısı, girdi ${u.prompt} token (önbellekten ${u.cacheHit}), çıktı ${u.completion}.`);
    return units.map((_, i) => String(st.out[i + 1] ?? ""));
  }

  /** Eski site: sözlük → çeviri → editör, her parça ayrı istek. */
  async runLegacy(units) {
    const chunks = Math.ceil(units.length / CHUNK);
    const total = 1 + chunks * 2;
    let done = 0;
    const step = (label) => this.onProgress(done / total, `Yapay çeviri: ${label}`);
    this.engine.log(`Yapay çeviri (eski yöntem): ${units.length} farklı metin, ${total} istek.`);

    step("seri sözlüğü");
    const { glossary } = await this.call({ step: "glossary", lines: units });
    done++;

    const tr = new Array(units.length).fill("");
    for (let c = 0; c < chunks; c++) {
      step(`çeviri ${c + 1}/${chunks}`);
      const from = c * CHUNK;
      const to = Math.min(from + CHUNK, units.length);
      const rowsOf = (a, b) => units.slice(a, b).map((en, k) => ({ n: a + k + 1, en }));
      const prevFrom = Math.max(0, from - PREV);
      const { out } = await this.call({
        step: "translate",
        glossary,
        rows: rowsOf(from, to),
        prev: rowsOf(prevFrom, from).map((r) => ({ ...r, tr: tr[r.n - 1] })),
        next: rowsOf(to, Math.min(to + NEXT, units.length)),
      });
      for (let n = from + 1; n <= to; n++) tr[n - 1] = String(out?.[n] ?? "");
      done++;
    }

    for (let c = 0; c < chunks; c++) {
      step(`editör ${c + 1}/${chunks}`);
      const from = c * CHUNK;
      const to = Math.min(from + CHUNK, units.length);
      const { out } = await this.call({
        step: "edit",
        glossary,
        rows: units.slice(from, to).map((en, k) => ({ n: from + k + 1, en, tr: tr[from + k] })),
      });
      for (let n = from + 1; n <= to; n++) if (out?.[n]) tr[n - 1] = String(out[n]);
      done++;
    }
    return tr;
  }

  /** inFile (İngilizce ASS) → outFile (Türkçe ASS). */
  async run(inFile, outFile) {
    const { rows, entries } = parseAss(fs.readFileSync(inFile, "utf8"));
    if (entries.length < 20) throw new Error(`İngilizce altyazıda çevrilecek yeterli satır yok (${entries.length}).`);
    // Aynı metin birden çok satırda olabilir (tabelalarda katmanlar): bir kez çevrilir.
    const meta = new Map();
    for (const e of entries) if (!meta.has(e.clean)) meta.set(e.clean, e);
    const units = [...meta.keys()];
    this.engine.log(`Yapay çeviri: ${entries.length} satır (${units.length} farklı metin).`);

    const tr = (await this.runServer(units, meta)) || (await this.runLegacy(units));

    const empty = tr.filter((t) => !t.trim()).length;
    if (empty > units.length * 0.05) throw new Error(`Yapay çeviride ${empty} satır boş kaldı.`);
    const byText = new Map(units.map((u, i) => [u, tr[i]]));
    for (const e of entries) {
      // Model metnine etiket sızmasın: süslü parantezler atılır, satır sonu ASS biçiminde.
      const text = String(byText.get(e.clean) || e.clean)
        .replace(/[{}]/g, "")
        .replace(/\r?\n|\\n/g, "\\N")
        .trim();
      rows[e.row] = `${e.prefix}${e.lead}${text}`;
    }
    fs.writeFileSync(outFile, `﻿${rows.join("\r\n")}`, "utf8");
    this.onProgress(1, "Yapay çeviri bitti");
    this.engine.log(`✓ Yapay çeviri bitti (${units.length} metin).`);
    return outFile;
  }
}

module.exports = { AiTranslator, parseAss };
