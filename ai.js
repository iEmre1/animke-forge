// Animke Yapay Çeviri: İngilizce ASS altyazıyı Türkçeye çevirir.
// Model anahtarı bu bilgisayarda değil sitededir: Forge satırları parça parça /api/worker/translate'e
// gönderir. Sıra: seri sözlüğü → çeviri → editör turu. Stiller, zamanlar ve satır başı etiketleri
// (konum, renk vb.) korunur; yalnızca konuşma metni değişir.
const fs = require("node:fs");

const CHUNK = 40;
const PREV = 10;
const NEXT = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** ASS dosyasındaki çevrilecek satırlar. */
function parseAss(raw) {
  const rows = raw.replace(/^﻿/, "").split(/\r?\n/);
  let inEvents = false;
  let fields = 10;
  const entries = []; // { row, prefix, lead, clean }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (/^\s*\[events\]/i.test(row)) {
      inEvents = true;
      continue;
    }
    if (/^\s*\[/.test(row)) inEvents = false;
    if (!inEvents) continue;
    if (/^format\s*:/i.test(row)) {
      fields = row.slice(row.indexOf(":") + 1).split(",").length;
      continue;
    }
    if (!/^dialogue\s*:/i.test(row)) continue;
    // Metin son alandır ve içinde virgül olabilir: ilk (alan sayısı - 1) virgülden sonrası metin.
    let cut = row.indexOf(":") + 1;
    for (let k = 0; k < fields - 1; k++) {
      cut = row.indexOf(",", cut) + 1;
      if (cut === 0) break;
    }
    if (cut === 0) continue;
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
    // Karaoke zamanlaması çeviride anlamını yitirir; satır düz metin olarak çevrilir.
    const leadClean = lead.replace(/\\[kK][fo]?\d+/g, "").replace(/\{\}/g, "");
    entries.push({ row: i, prefix: row.slice(0, cut), lead: leadClean, clean });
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

  async call(body) {
    for (let attempt = 1; ; attempt++) {
      if (this.signal.aborted) throw new Error("İptal edildi.");
      try {
        return await this.engine.api.translate({ jobId: this.job.id, ...body }, this.signal);
      } catch (err) {
        // Sınır, bakiye, yetki, iptal: tekrar denemek işe yaramaz.
        if (this.signal.aborted || [400, 402, 403, 404, 409, 429].includes(err.status) || attempt >= 3) throw err;
        this.engine.log(`Yapay çeviri isteği başarısız (${err.message}); ${attempt * 20} sn sonra yeniden.`);
        await sleep(attempt * 20_000);
      }
    }
  }

  /** inFile (İngilizce ASS) → outFile (Türkçe ASS). */
  async run(inFile, outFile) {
    const { rows, entries } = parseAss(fs.readFileSync(inFile, "utf8"));
    if (entries.length < 20) throw new Error(`İngilizce altyazıda çevrilecek yeterli satır yok (${entries.length}).`);
    // Aynı metin birden çok satırda olabilir (tabelalarda katmanlar): bir kez çevrilir.
    const units = [...new Set(entries.map((e) => e.clean))];
    const chunks = Math.ceil(units.length / CHUNK);
    const total = 1 + chunks * 2;
    let done = 0;
    const step = (label) => this.onProgress(done / total, `Yapay çeviri: ${label}`);
    this.engine.log(`Yapay çeviri: ${entries.length} satır (${units.length} farklı metin), ${total} istek.`);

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
