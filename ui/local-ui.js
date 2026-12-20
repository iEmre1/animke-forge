// Yükle (sürükle-bırak, izlenen klasör), Önizleme (opening/ending işaretleme) ve klasör ayarları.
// app.js'ten sonra yüklenir; $, esc, size, show, toast, lastState, I oradan gelir.
(() => {
  const api = window.isleyici;
  $("dz-icon").innerHTML = I.upload;
  $("ai-dz-icon").innerHTML = I.ai;

  /** "1:30", "90", "1:02:03" → saniye; boş → undefined; geçersiz → NaN */
  const parseT = (raw) => {
    const s = String(raw || "").trim().replace(",", ".");
    if (!s) return undefined;
    if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(s)) return NaN;
    return s.split(":").reduce((sum, p) => sum * 60 + Number(p), 0);
  };
  /** saniye → "1:30" (gerekirse "1:30.5") */
  const fmtT = (sec) => {
    if (sec === undefined || !Number.isFinite(sec)) return "";
    const m = Math.floor(sec / 60);
    const r = Math.round((sec - m * 60) * 10) / 10;
    return `${m}:${String(Math.floor(r)).padStart(2, "0")}${r % 1 ? `.${Math.round((r % 1) * 10)}` : ""}`;
  };
  /** İki alanlı opening/ending girişlerinden liste; hata varsa { error } */
  const readSkips = (get) => {
    const out = [];
    for (const [type, label] of [["op", "Opening"], ["ed", "Ending"]]) {
      const a = parseT(get(`${type}-start`));
      const b = parseT(get(`${type}-end`));
      if (a === undefined && b === undefined) continue;
      if (a === undefined || b === undefined) return { error: `${label} için başını ve sonunu yaz (ya da ikisini de boş bırak).` };
      if (Number.isNaN(a) || Number.isNaN(b)) return { error: `${label} zamanı "1:30" ya da "90" gibi olmalı.` };
      if (b - a < 5) return { error: `${label} sonu başından en az 5 sn sonra olmalı.` };
      if (b - a > 360) return { error: `${label} 6 dakikadan uzun olamaz.` };
      out.push({ type, start: a, end: b });
    }
    return { skips: out };
  };
  const fmt = (t) => {
    if (!Number.isFinite(t)) return "—";
    const s = Math.max(0, Math.round(t));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const STATUS = {
    confirm: ["Onay bekliyor", "warn"],
    ready: ["Sırada", ""],
    processing: ["Hazırlanıyor", "info"],
    preview: ["Önizleme bekliyor", "warn"],
    offloading: ["Sunucuya gönderiliyor", "info"],
    remote: ["Sunucuda", "info"],
    done: ["Yayında", "ok"],
    failed: ["Hata", "bad"],
    canceled: ["Vazgeçildi", ""],
  };

  // --- sürükle-bırak ----------------------------------------------------------------
  // Yapay Çeviri sekmesi açıkken bırakılan dosyalar yapay çeviriye gider.
  const addPaths = async (paths) => {
    if (!paths.length) return;
    const ai = view === "ai";
    const res = await api.localAdd(paths, ai);
    if (res?.errors?.length) toast(res.errors[0]);
    show(ai ? "ai" : "upload");
  };
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files") || document.body.classList.contains("logged-out")) return;
    e.preventDefault();
    dragDepth++;
    $("drop-overlay").classList.remove("hidden");
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $("drop-overlay").classList.add("hidden");
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    $("drop-overlay").classList.add("hidden");
    if (document.body.classList.contains("logged-out")) return;
    const paths = [...(e.dataTransfer?.files || [])].map((f) => api.pathOf(f)).filter(Boolean);
    const subs = paths.filter((p) => /\.(ass|ssa|srt)$/i.test(p));
    const videos = paths.filter((p) => !/\.(ass|ssa|srt)$/i.test(p));
    if (subs.length) {
      // Altyazı: üzerine bırakılan karta; değilse onay bekleyen tek dosya varsa ona.
      const card = e.target.closest?.(".lcard.confirm");
      const waiting = (lastState?.local || []).filter((i) => i.status === "confirm");
      const target = card?.dataset.id || (waiting.length === 1 ? waiting[0].id : "");
      if (target) void api.localSubtitle(target, subs[0]).then((r) => r?.error && toast(r.error));
      else toast("Altyazıyı hangi bölüme eklemek istiyorsan onun kartının üzerine bırak.");
    }
    void addPaths(videos);
  });
  $("pick-files").addEventListener("click", async () => {
    const res = await api.localPickFiles(false);
    if (res?.errors?.length) toast(res.errors[0]);
  });
  $("ai-pick").addEventListener("click", async () => {
    const res = await api.localPickFiles(true);
    if (res?.errors?.length) toast(res.errors[0]);
  });
  $("local-clear").addEventListener("click", () => api.localClear());
  $("ai-clear").addEventListener("click", () => api.localClear());

  // --- dosya kartları ---------------------------------------------------------------
  const cards = new Map(); // id -> { el, status, sig }
  const drafts = new Map(); // id -> { anilistId, animeTitle, cover }

  function confirmCard(item) {
    const d = drafts.get(item.id) || { anilistId: item.form.anilistId, animeTitle: item.form.animeTitle, cover: item.form.cover };
    drafts.set(item.id, d);
    const p = item.parsed || {};
    return `
      <div class="lc-head">
        <div class="min0"><div class="li-title">${esc(item.name)}</div>
        <div class="note">${esc(size(item.size))}${p.episode !== null && p.episode !== undefined ? ` · dosya adından: "${esc(p.title || "?")}"${p.season ? ` S${p.season}` : ""} B${p.episode}` : ""}</div></div>
        <span class="st warn">Onay bekliyor</span>
      </div>
      <div class="lc-grid">
        <div class="lc-anime">
          <div class="picked" data-picked>${pickedHtml(d)}</div>
          <input type="text" data-q placeholder="Anime adını yaz… (orijinal ya da İngilizce adı)" value="" />
          <div class="cands" data-cands>${candsHtml(item.candidates, d.anilistId)}</div>
          <div class="subbox" data-sub>${subHtml(item)}</div>
        </div>
        <div class="lc-fields">
          <label class="field"><span>Sezon</span><input type="number" min="1" max="100" data-f="season" value="${esc(item.form.season || 1)}" /></label>
          <label class="field"><span>Bölüm</span><input type="number" min="0" max="5000" data-f="episode" value="${item.form.episode ?? ""}" placeholder="ör. 5" /></label>
          ${item.ai ? `<p class="muted small">Altyazı Türkçeye çevrilir; bölüm AnimkeAI adına yayına girer.</p>` : `<label class="switch"><input type="checkbox" data-f="dubbing" ${item.form.dubbing ? "checked" : ""} /><i></i><span>Türkçe dublaj</span></label>
          <label class="field"><span>Emeği geçenler <small class="muted">(isteğe bağlı)</small></span><input type="text" data-f="credits" maxlength="200" value="${esc(item.form.credits || "")}" placeholder="Çeviri: … · Encode: …" /></label>`}
        </div>
      </div>
      <div class="lc-skips">
        <div class="lc-skips-head"><span>Opening / Ending <small class="muted">(isteğe bağlı)</small></span>${
          item.lastSkips?.length ? `<button class="link" data-act="prev-skips" type="button">Önceki bölümdekini kullan</button>` : ""
        }</div>
        <div class="lc-skips-grid">
          <label><span>Opening başı</span><input type="text" data-k="op-start" placeholder="ör. 1:30" /></label>
          <label><span>Opening sonu</span><input type="text" data-k="op-end" placeholder="ör. 3:00" /></label>
          <label><span>Ending başı</span><input type="text" data-k="ed-start" placeholder="ör. 21:40" /></label>
          <label><span>Ending sonu</span><input type="text" data-k="ed-end" placeholder="ör. 23:10" /></label>
        </div>
        <p class="muted small">Dakika:saniye olarak yaz. İzleyiciler opening ve ending'i tek tıkla atlayabilir.</p>
      </div>
      <p class="error" data-err>${esc(item.error || "")}</p>
      <div class="row end">
        <button class="btn" data-act="remove" type="button">Kaldır</button>
        <button class="btn primary" data-act="confirm" type="button">${item.ai ? "Çevir ve yükle" : "Yükle"}</button>
      </div>`;
  }
  const subHtml = (item) =>
    item.subtitle
      ? `<div class="sub-on">${I.check}<div class="min0"><div class="li-title">${esc(item.subtitle)}</div><div class="note">${item.ai ? "Bu İngilizce altyazı çevrilecek" : item.subtitleManual ? "Seçtiğin altyazı kullanılacak" : "Videonun yanında bulundu, bu kullanılacak"}</div></div><button class="link" data-act="sub-clear" type="button">Kaldır</button></div>`
      : item.ai
        ? `<button class="subdrop" data-act="sub-pick" type="button"><b>+ İngilizce altyazı ekle (.ass / .srt)</b><span>İsteğe bağlı. Eklemezsen MKV'nin içindeki İngilizce altyazı çevrilir.</span></button>`
        : `<button class="subdrop" data-act="sub-pick" type="button"><b>+ Altyazı ekle (.ass / .srt)</b><span>Tıkla ya da altyazı dosyasını buraya sürükle. Eklemezsen MKV'nin içindeki altyazı kullanılır.</span></button>`;
  const pickedHtml = (d) =>
    d.anilistId
      ? `${d.cover ? `<img src="${esc(d.cover)}" alt="" />` : ""}<div class="min0"><div class="li-title">${esc(d.animeTitle || `#${d.anilistId}`)}</div><div class="note">AniList #${d.anilistId}</div></div>`
      : `<span class="muted">Anime seçilmedi — aşağıdan ara ve seç</span>`;
  const candsHtml = (list, selected) =>
    (list || [])
      .map(
        (c) =>
          `<button type="button" class="cand ${c.id === selected ? "on" : ""}" data-cand='${esc(JSON.stringify({ id: c.id, title: c.title, cover: c.cover }))}'>${c.cover ? `<img src="${esc(c.cover)}" alt="" />` : ""}<span><b>${esc(c.title)}</b><small>${[c.year, c.format, c.episodes ? `${c.episodes} bölüm` : ""].filter(Boolean).join(" · ")}</small></span></button>`,
      )
      .join("");

  let aiInfo = { ready: false, message: "" };
  const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }) : "");
  const aiWait = () => (aiInfo.ready ? "" : `${aiInfo.message || "Sitenin onayı bekleniyor"}${aiInfo.until ? ` · ${hhmm(aiInfo.until)} sonrası başlar` : ""}`);

  function statusCard(item) {
    let [label, tone] = STATUS[item.status] || [item.status, ""];
    if (item.ai && item.status === "ready" && !aiInfo.ready) [label, tone] = ["Bekliyor", "warn"];
    const f = item.form || {};
    const what = f.anilistId ? `${esc(f.animeTitle || "")} · S${f.season} B${f.episode}${f.dubbing ? " · Dublaj" : ""}` : "";
    return `
      <div class="lc-head">
        ${f.cover ? `<img class="lc-cover" src="${esc(f.cover)}" alt="" />` : `<span class="lc-cover ph">${I.film}</span>`}
        <div class="min0"><div class="li-title">${what || esc(item.name)}</div><div class="note">${esc(item.name)}${item.source === "watch" ? " · izlenen klasör" : ""}</div></div>
        <span class="st ${tone}">${label}</span>
      </div>
      ${item.ai && item.status === "ready" && aiWait() ? `<div class="note">${esc(aiWait())}</div>` : ""}
      ${item.status === "processing" ? `<div class="bar"><div data-w="${item.progress}"></div></div><div class="note">${esc(item.stage)} · %${item.progress}</div>` : ""}
      ${item.status === "preview" ? `<div class="row end"><button class="btn primary" data-act="open-preview" type="button">Önizlemeyi aç</button></div>` : ""}
      ${item.status === "failed" ? `<p class="error">${esc(item.error)}</p>` : ""}
      ${["failed", "canceled", "ready", "done"].includes(item.status) ? `<div class="row end">${item.status === "failed" || item.status === "canceled" ? `<button class="btn" data-act="retry" type="button">Tekrar dene</button>` : ""}${item.status !== "done" ? `<button class="btn" data-act="remove" type="button">Kaldır</button>` : ""}</div>` : ""}`;
  }

  function renderLocal(s) {
    const items = s.local || [];
    aiInfo = s.ai || aiInfo;
    $("local-blocked").classList.toggle("hidden", !s.device || s.canLocal);
    for (const [dot, ai] of [["upload-dot", false], ["ai-dot", true]]) {
      const waiting = items.filter((i) => !!i.ai === ai && (i.status === "confirm" || i.status === "preview")).length;
      $(dot).textContent = String(waiting);
      $(dot).classList.toggle("hidden", !waiting);
    }
    const seen = new Set();
      for (const item of items) {
      seen.add(item.id);
      let c = cards.get(item.id);
      if (!c) {
        const el = document.createElement("li");
        el.className = "lcard";
        el.dataset.id = item.id;
        $(item.ai ? "ai-list" : "local-list").prepend(el);
        c = { el, status: "", sig: "" };
        cards.set(item.id, c);
      }
      if (item.status === "confirm") {
        // Kullanıcı yazarken kart yeniden çizilmez; yalnızca adaylar ve hata güncellenir.
        if (c.status !== "confirm") {
          c.el.innerHTML = confirmCard(item);
          c.subSig = `${item.subtitle}|${item.subtitleManual}`;
        } else {
          const sig = JSON.stringify(item.candidates.map((x) => x.id)) + item.form.anilistId;
          if (sig !== c.sig) {
            const d = drafts.get(item.id);
            if (d && !d.touched && item.form.anilistId && !d.anilistId) Object.assign(d, { anilistId: item.form.anilistId, animeTitle: item.form.animeTitle, cover: item.form.cover });
            c.el.querySelector("[data-cands]").innerHTML = candsHtml(item.candidates, d?.anilistId);
            c.el.querySelector("[data-picked]").innerHTML = pickedHtml(d || {});
          }
          const subSig = `${item.subtitle}|${item.subtitleManual}`;
          if (c.subSig !== subSig) c.el.querySelector("[data-sub]").innerHTML = subHtml(item);
          c.subSig = subSig;
          c.el.querySelector("[data-err]").textContent = item.error || "";
        }
        c.sig = JSON.stringify(item.candidates.map((x) => x.id)) + item.form.anilistId;
      } else {
        const sig = `${item.status}|${item.progress}|${item.stage}|${item.error}|${item.ai ? aiWait() : ""}`;
        if (sig !== c.sig) {
          c.el.innerHTML = statusCard(item);
          // CSP satır içi stile izin vermez: genişlik JS ile.
          const bar = c.el.querySelector("[data-w]");
          if (bar) bar.style.width = `${bar.dataset.w}%`;
        }
        c.sig = sig;
      }
      c.el.className = `lcard ${item.status}`;
      c.status = item.status;
    }
    for (const [id, c] of cards) {
      if (!seen.has(id)) {
        c.el.remove();
        cards.delete(id);
        drafts.delete(id);
      }
    }
    for (const [id, ai] of [["local-list", false], ["ai-list", true]]) {
      const list = $(id);
      const has = items.some((i) => !!i.ai === ai);
      if (!has && !list.querySelector(".empty")) list.innerHTML = `<li class="empty">Henüz dosya yok. Yukarıya sürükle ya da "Dosya seç".</li>`;
      if (has) list.querySelector(".empty")?.remove();
    }
    $("ai-status").innerHTML = `${I.ai}<span>${aiInfo.ready ? "Yapay çeviri hazır: sıradaki bölümler hemen çevrilir." : esc(aiWait())}</span>`;

    // İzlenen klasör satırı
    const st = window.__settings || {};
    $("watch-line").innerHTML = st.watchEnabled && st.watchDir
      ? `${I.folder}<span>İzlenen klasör: <b>${esc(st.watchDir)}</b> — içine atılan bölümler kendiliğinden yüklenir.</span><button class="link" data-open="${esc(st.watchDir)}" type="button">Klasörü aç</button>`
      : `${I.folder}<span>İzlenen klasör kapalı. Bölümleri bir klasöre atınca kendiliğinden yüklensin istersen Ayarlar → Klasörler.</span><button class="link" data-goto2="settings" type="button">Ayarla</button>`;
  }

  // Kart içi tıklamalar (olay delegasyonu)
  let searchTimer = 0;
  const onLists = (type, fn) => {
    $("local-list").addEventListener(type, fn);
    $("ai-list").addEventListener(type, fn);
  };
  onLists("input", (e) => {
    const card = e.target.closest(".lcard");
    if (!card || !e.target.matches("[data-q]")) return;
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    if (q.length < 2) return;
    searchTimer = setTimeout(async () => {
      const list = await api.localSearch(card.dataset.id, q);
      const d = drafts.get(card.dataset.id) || {};
      card.querySelector("[data-cands]").innerHTML = candsHtml(list, d.anilistId);
    }, 400);
  });
  onLists("click", async (e) => {
    const card = e.target.closest(".lcard");
    if (!card) return;
    const id = card.dataset.id;
    const cand = e.target.closest("[data-cand]");
    if (cand) {
      const c = JSON.parse(cand.dataset.cand);
      const d = { anilistId: c.id, animeTitle: c.title, cover: c.cover, touched: true };
      drafts.set(id, d);
      card.querySelector("[data-picked]").innerHTML = pickedHtml(d);
      for (const b of card.querySelectorAll("[data-cand]")) b.classList.toggle("on", b === cand);
      return;
    }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "sub-pick") {
      const r = await api.localSubtitle(id);
      if (r?.error) toast(r.error);
      return;
    }
    if (act === "sub-clear") api.localSubtitleClear(id);
    if (act === "prev-skips") {
      const item = (lastState?.local || []).find((i) => i.id === id);
      for (const s of item?.lastSkips || []) {
        card.querySelector(`[data-k="${s.type}-start"]`).value = fmtT(s.start);
        card.querySelector(`[data-k="${s.type}-end"]`).value = fmtT(s.end);
      }
      return;
    }
    if (act === "remove") api.localRemove(id);
    if (act === "open-preview") show("preview");
    if (act === "retry") {
      const item = (lastState?.local || []).find((i) => i.id === id);
      if (item) await api.localConfirm(id, item.form).then((r) => r?.error && toast(r.error));
    }
    if (act === "confirm") {
      const d = drafts.get(id) || {};
      const val = (f) => card.querySelector(`[data-f="${f}"]`);
      const sk = readSkips((k) => card.querySelector(`[data-k="${k}"]`).value);
      if (sk.error) {
        card.querySelector("[data-err]").textContent = sk.error;
        return;
      }
      const res = await api.localConfirm(id, {
        skips: sk.skips,
        anilistId: d.anilistId,
        animeTitle: d.animeTitle,
        cover: d.cover,
        season: Number(val("season")?.value),
        episode: !val("episode") || val("episode").value === "" ? NaN : Number(val("episode").value),
        dubbing: !!val("dubbing")?.checked, // yapay çeviri kartında dublaj/emek alanı yok
        credits: val("credits")?.value.trim() || "",
      });
      if (res?.error) card.querySelector("[data-err]").textContent = res.error;
    }
  });
  $("watch-line").addEventListener("click", (e) => {
    const open = e.target.closest("[data-open]");
    if (open) api.openFolder(open.dataset.open);
    if (e.target.closest("[data-goto2]")) show("settings");
  });

  // --- önizleme ---------------------------------------------------------------------
  let pv = null; // { jobId, marks: { op: {start,end}, ed: {start,end} } }
  const video = $("pv-video");
  function renderMarks() {
    for (const t of ["op", "ed"]) {
      const m = pv?.marks[t] || {};
      document.querySelector(`[data-in="${t}-start"]`).value = fmtT(m.start);
      document.querySelector(`[data-in="${t}-end"]`).value = fmtT(m.end);
    }
  }
  document.querySelector(".marks").addEventListener("input", (e) => {
    const key = e.target.dataset?.in;
    if (!pv || !key) return;
    const [t, which] = key.split("-");
    const v = parseT(e.target.value);
    pv.marks[t][which] = Number.isFinite(v) ? v : undefined;
  });
  function renderPreview(s) {
    const p = s.preview;
    $("preview-empty").classList.toggle("hidden", !!p);
    $("preview-body").classList.toggle("hidden", !p);
    if (!p) {
      if (pv) {
        pv = null;
        video.removeAttribute("src");
        video.load();
      }
      return;
    }
    if (pv?.jobId === p.jobId) return;
    pv = { jobId: p.jobId, itemId: p.itemId, marks: { op: {}, ed: {} }, suggest: p.suggest };
    for (const s of p.initial || []) pv.marks[s.type] = { start: s.start, end: s.end };
    $("pv-title").textContent = p.title;
    $("pv-frames").innerHTML = p.frames.length
      ? p.frames.map((f) => `<figure><img src="${f.src}" alt="" data-t="${f.time}" /><figcaption>${fmt(f.time)}</figcaption></figure>`).join("")
      : `<p class="muted">Kare çıkarılamadı; videodan kontrol edebilirsin.</p>`;
    video.src = p.videoUrl;
    $("pv-suggest").classList.toggle("hidden", !p.suggest?.length);
    $("pv-note").textContent = "";
    renderMarks();
    show("preview");
  }
  const backView = () => ((lastState?.local || []).find((i) => i.id === pv?.itemId)?.ai ? "ai" : "upload");
  $("pv-frames").addEventListener("click", (e) => {
    const t = Number(e.target.closest("img")?.dataset.t);
    if (Number.isFinite(t)) {
      video.currentTime = t;
      void video.play().catch(() => {});
    }
  });
  document.querySelector(".marks").addEventListener("click", (e) => {
    if (!pv) return;
    const set = e.target.closest("[data-set]")?.dataset.set;
    const clear = e.target.closest("[data-clear]")?.dataset.clear;
    if (set) {
      const [t, which] = set.split("-");
      pv.marks[t][which] = Math.round(video.currentTime * 10) / 10;
      // Başı işaretlenince, önceki bölümdeki uzunluk biliniyorsa sonu önerilir.
      if (which === "start" && pv.marks[t].end === undefined) {
        const prev = (pv.suggest || []).find((x) => x.type === t);
        if (prev) pv.marks[t].end = Math.round((pv.marks[t].start + (prev.end - prev.start)) * 10) / 10;
      }
    }
    if (clear) pv.marks[clear] = {};
    renderMarks();
  });
  $("pv-suggest").addEventListener("click", () => {
    if (!pv?.suggest) return;
    for (const s of pv.suggest) pv.marks[s.type] = { start: s.start, end: s.end };
    renderMarks();
    toast("Önceki bölümün zamanları dolduruldu; videodan kontrol et.");
  });
  $("pv-approve").addEventListener("click", () => {
    if (!pv) return;
    const sk = readSkips((k) => document.querySelector(`[data-in="${k}"]`).value);
    if (sk.error) {
      $("pv-note").textContent = sk.error;
      return;
    }
    const skips = sk.skips;
    video.pause();
    const back = backView();
    api.previewDecision({ approve: true, skips });
    toast("Yayına alınıyor…");
    show(back);
  });
  $("pv-cancel").addEventListener("click", () => {
    video.pause();
    const back = backView();
    api.previewDecision({ approve: false });
    show(back);
  });

  // --- ayarlar: klasör seçme, hatırlanan seriler --------------------------------------
  for (const btn of document.querySelectorAll("[data-pick]")) {
    btn.addEventListener("click", async () => {
      const p = await api.pickFolder(btn.dataset.pick === "s-watchdir" ? "İzlenecek klasörü seç" : "Çalışma klasörünü seç");
      if (p) $(btn.dataset.pick).value = p;
    });
  }
  window.renderMappings = async () => {
    const list = await api.localMappings();
    $("s-mappings").innerHTML = list.length
      ? list
          .map(
            (m) =>
              `<li><div class="min0"><div class="li-title">${esc(m.title || `#${m.anilistId}`)} · S${m.season}${m.dubbing ? " · Dublaj" : ""}</div><div class="note">dosya adı: ${esc(m.key.split("|")[0])}${m.lastSkips?.length ? " · opening/ending hatırlanıyor" : ""}</div></div><button class="link" data-forget="${esc(m.key)}" type="button">Unut</button></li>`,
          )
          .join("")
      : `<li class="empty">Henüz hatırlanan seri yok. Bir dosyayı onaylayınca burada görünür.</li>`;
  };
  $("s-mappings").addEventListener("click", (e) => {
    const key = e.target.closest("[data-forget]")?.dataset.forget;
    if (key) {
      api.localForget(key);
      setTimeout(() => window.renderMappings(), 100);
    }
  });

  // Ayarları izlenen klasör satırı için önbellekte tut.
  const refreshSettings = async () => (window.__settings = await api.getSettings());
  void refreshSettings();
  $("view-settings").addEventListener("submit", () => setTimeout(refreshSettings, 300));

  api.onState((s) => {
    renderLocal(s);
    renderPreview(s);
  });
})();
