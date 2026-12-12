// Ekransız (VDS) Forge'un kendi kendini güncellemesi. Masaüstü sürümü electron-updater ile güncellenir;
// sunucudaki `node headless.js` için bu dosya aynı işi görür:
//   - 6 saatte bir GitHub'daki son sürüme bakar (iEmre1/animke-forge, herkese açık).
//   - Yeni sürüm varsa ve o an iş yapılmıyorsa kodu günceller: klasör git ile kurulduysa o etikete geçer,
//     değilse sürümün arşivini indirip klasöre açar (.env ve node_modules'a dokunulmaz).
//   - Paket listesi değiştiyse `npm install --omit=dev` çalıştırır.
//   - Sonra kendini kapatır; systemd (Restart=always) yeni sürümle yeniden başlatır.
// Kapatmak için: ANIMKE_AUTO_UPDATE=0
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const REPO = "iEmre1/animke-forge";
const CHECK_MS = 6 * 60 * 60 * 1000;
const BUSY_RETRY_MS = 10 * 60 * 1000;
const DIR = __dirname;

const run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: DIR, timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")}: ${(stderr || err.message).trim().slice(-400)}`));
      else resolve(stdout);
    });
  });

/** "2.3.10" > "2.3.9" */
function newer(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

const currentVersion = () => JSON.parse(fs.readFileSync(path.join(DIR, "package.json"), "utf8")).version;
const depsOf = () => JSON.stringify(JSON.parse(fs.readFileSync(path.join(DIR, "package.json"), "utf8")).dependencies || {});

async function latestTag() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "animke-forge-headless" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  const tag = String((await res.json()).tag_name || "");
  return /^v\d+\.\d+\.\d+$/.test(tag) ? tag : null;
}

async function applyTag(tag) {
  if (fs.existsSync(path.join(DIR, ".git"))) {
    await run("git", ["fetch", "--tags", "--force", "origin"]);
    await run("git", ["-c", "advice.detachedHead=false", "checkout", "--force", tag]);
    return;
  }
  // Git yoksa: sürüm arşivi indirilip klasörün üstüne açılır (depoda olmayan .env, node_modules kalır).
  const file = path.join(os.tmpdir(), `animke-forge-${tag}.tar.gz`);
  const res = await fetch(`https://codeload.github.com/${REPO}/tar.gz/refs/tags/${tag}`, {
    headers: { "User-Agent": "animke-forge-headless" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`Arşiv indirilemedi (${res.status})`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  try {
    await run("tar", ["-xzf", file, "-C", DIR, "--strip-components=1"]);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * engine: çalışan Engine (iş sürerken güncellenmez). stop(): Forge'u düzgün kapatan fonksiyon
 * (süren iş varsa sıraya bırakır); güncelleme sonrası çağrılır, süreç kodu 0 ile biter.
 */
function startSelfUpdate(engine, stop) {
  if (process.env.ANIMKE_AUTO_UPDATE === "0") {
    console.log("Otomatik güncelleme kapalı (ANIMKE_AUTO_UPDATE=0).");
    return;
  }
  let busy = false;
  const check = async () => {
    if (busy) return;
    busy = true;
    let next = CHECK_MS;
    try {
      const tag = await latestTag();
      const version = currentVersion();
      if (!tag || !newer(tag.slice(1), version)) return;
      if (engine.current) {
        // İş bitince denenir.
        next = BUSY_RETRY_MS;
        return;
      }
      console.log(`Yeni sürüm bulundu: ${version} → ${tag.slice(1)}. Güncelleniyor…`);
      const before = depsOf();
      await applyTag(tag);
      if (depsOf() !== before) {
        console.log("Paketler değişti, kuruluyor (npm install --omit=dev)…");
        await run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { shell: process.platform === "win32" });
      }
      console.log(`Güncellendi: ${tag.slice(1)}. Yeniden başlatılıyor (systemd açar)…`);
      await stop();
      process.exit(0);
    } catch (err) {
      console.error(`Otomatik güncelleme başarısız: ${err.message}. (Klasör yazılabilir mi? Kapatmak için ANIMKE_AUTO_UPDATE=0)`);
    } finally {
      busy = false;
      setTimeout(check, next).unref();
    }
  };
  // Açılıştan 2 dakika sonra ilk kontrol (bağlantı ve ilk iş alımı önce otursun).
  setTimeout(check, 2 * 60 * 1000).unref();
}

module.exports = { startSelfUpdate, newer };
