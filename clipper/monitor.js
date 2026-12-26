// monitor.js — the pipeline's watchdog, one process: a local status dashboard + the disk guard.
// Both only READ state off disk (no DB); the guard's optional prune is the one thing that deletes.
//
//   node monitor.js      dashboard on http://localhost:PORT (default 8787) + disk check every N min
//   start-dashboard.bat  same, with crash-restart via _supervise.bat (start-clipper/-longform call it)
//
// Disk guard. ALERT (always on): Telegram when free space on the Videos drive drops below warnGB,
// and again when it recovers. PRUNE (config.diskGuard.prune.enabled, OFF by default): under floorGB,
// hard-deletes the OLDEST *confirmed-posted* outputs until free climbs back to targetGB. "Confirmed
// posted" = a sidecar upload with status "success" AND a real 11-char videoId (long-form: source
// marker "done" + the cut's sidecar has one). It NEVER touches unposted / held / awaiting footage,
// so a stubbed account (which can't produce a videoId) can never cause a deletion.
//
// Sections: 1 shared reads · 2 dashboard data · 3 dashboard page + server · 4 disk guard · 5 start
const fs   = require("fs");
const path = require("path");
const http = require("http");
const config = require("./config");
const { labelDirs, notify, readJson, writeJson, posNum, channelOutputDir } = require("./common");

const VIDEOS_ROOT = path.join(require("os").homedir(), "Videos").replace(/\\/g, "/");   // forward slashes: /thumb compares against normalized paths
const PORT = (config.dashboard && config.dashboard.port) || 8787;

// ── 1. shared reads ───────────────────────────────────────────────────────────
const listMp4 = dir => { try { return fs.readdirSync(dir).filter(f => /\.mp4$/i.test(f)); } catch { return []; } };
const metaFor = (dir, f) => readJson(path.join(dir, f.replace(/\.mp4$/i, ".json")), {});
const byNewest = (a, b) => new Date(b.at || 0) - new Date(a.at || 0);

// Free / total GB on the Videos drive, or null when it can't be read.
function disk() {
  try {
    if (typeof fs.statfsSync === "function") {
      const s = fs.statfsSync(VIDEOS_ROOT);
      return { free: s.bavail * s.bsize / 1e9, total: s.blocks * s.bsize / 1e9 };
    }
  } catch {}
  return null;
}
const freeGB = () => disk()?.free ?? null;

// Every long-form marker (<vod>.longform.json) next to the source VODs in the Horizontal watch path.
function longformMarkers() {
  const watch = (config.watchPaths || []).find(p => /Horizontal/i.test(p));
  const out = [];
  try {
    for (const dir of labelDirs(watch, Object.keys(config.channels || {})))
      for (const f of fs.readdirSync(dir)) if (/\.longform\.json$/i.test(f)) out.push({ f, m: readJson(path.join(dir, f), {}) });
  } catch {}
  return out;
}

// ── 2. dashboard data ─────────────────────────────────────────────────────────
function holdReason(meta) {
  return (meta.qc && meta.qc.reason) || meta.reason || (meta.hold && meta.hold.reason) || (meta.gate && meta.gate.reason) || "held";
}

const POSTED_LEDGER = path.join(__dirname, "..", "uploader", "state", "posted-sources.json");   // post times, by source
// Per channel: QC-hold, per-brand queue, recently posted.
function shortformChannel(channel) {
  const out = channelOutputDir(channel);
  if (!out) return { channel, out: null, held: [], queues: [], postedCount: 0, posted: [] };
  const holdD = path.join(out, "QC-hold"), postD = path.join(out, "_posted");
  const held = listMp4(holdD).map(f => { const m = metaFor(holdD, f); return { title: m.title || f, reason: holdReason(m), file: f }; });
  const queues = Object.entries(config.brands || {}).filter(([, b]) => b && b.channel === channel).map(([slug]) => {
    const q = path.join(out, slug, "upload-queue");
    const items = listMp4(q).map(f => ({ title: metaFor(q, f).title || f, file: f }));
    return { brand: slug, count: items.length, items: items.slice(0, 12) };
  });
  // The poster deletes a clip's video once it has posted and keeps its .json, so count those.
  const ledger = readJson(POSTED_LEDGER, {});
  let records = []; try { records = fs.readdirSync(postD).filter(f => /\.json$/i.test(f)); } catch {}
  const posted = records.map(f => ({ f, m: readJson(path.join(postD, f), {}) || {} }))
    .filter(({ m }) => Object.values(m.uploads || {}).some(u => u?.status === "success"))
    .map(({ f, m }) => {
      let at = ledger[String(m.source?.filename || "").trim().toLowerCase()]?.at || null;
      if (!at) { try { at = fs.statSync(path.join(postD, f)).mtime.toISOString(); } catch {} }
      return { title: m.title || f, brand: m.routing?.brand || null, at, file: f };
    })
    .sort(byNewest);
  return { channel, out, held, queues, postedCount: posted.length, posted: posted.slice(0, 8) };
}

// Long-form: counts by marker status + the 24 most recent, with thumbnails where they exist.
function longform() {
  const byStatus = {}, recent = [];
  for (const { f, m } of longformMarkers()) {
    const st = m.status || "unknown";
    byStatus[st] = (byStatus[st] || 0) + 1;
    const thumb = m.output ? m.output.replace(/\.mp4$/i, ".thumb.jpg") : null;
    recent.push({
      status: st,
      title: m.title || f.replace(/\.longform\.json$/i, ""),
      brand: m.brand || null,
      thumb: (thumb && fs.existsSync(thumb)) ? thumb : null,
      at: m.processedAt || m.at || null,
    });
  }
  return { byStatus, recent: recent.sort(byNewest).slice(0, 24) };
}

function aggregate() {
  const d = disk();
  return {
    at: new Date().toISOString(),
    infra: { disk: d && { freeGB: +d.free.toFixed(1), totalGB: +d.total.toFixed(1) } },
    longform: longform(),
    shortform: Object.keys(config.channels).map(shortformChannel),
  };
}

// ── 3. dashboard page + server ────────────────────────────────────────────────
// Static page; the client fetches /api/status every 10 s and renders.
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Clipper Status</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{--bg:#0e1116;--card:#171b22;--edge:#262c36;--fg:#e6e9ef;--dim:#8b93a1;--grn:#3fb950;--yel:#d29922;--red:#f85149;--blu:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;align-items:center;gap:14px;padding:14px 20px;border-bottom:1px solid var(--edge)}
h1{font-size:16px;margin:0;font-weight:600}.upd{color:var(--dim);font-size:12px;margin-left:auto}
.wrap{padding:18px 20px;max-width:1200px;margin:0 auto}
.strip{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:20px}
.pill{background:var(--card);border:1px solid var(--edge);border-radius:10px;padding:10px 14px;min-width:150px}
.pill .k{color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.04em}
.pill .v{font-size:19px;font-weight:600;margin-top:3px}
.sec{margin:22px 0}.sec h2{font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--dim);margin:0 0 10px}
.badges{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.badge{border-radius:20px;padding:3px 11px;font-size:12px;font-weight:600;border:1px solid var(--edge);background:var(--card)}
.b-done{color:var(--grn)}.b-await{color:var(--yel)}.b-held{color:var(--red)}.b-other{color:var(--blu)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px}
.tile{background:var(--card);border:1px solid var(--edge);border-radius:10px;overflow:hidden}
.tile img{width:100%;height:107px;object-fit:cover;display:block;background:#000}
.tile .no{height:107px;display:flex;align-items:center;justify-content:center;color:var(--dim);font-size:12px}
.tile .m{padding:8px 10px}.tile .t{font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tile .s{font-size:11px;color:var(--dim);margin-top:3px}
.lanes{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.lane{background:var(--card);border:1px solid var(--edge);border-radius:12px;padding:14px}
.lane h3{margin:0 0 10px;font-size:14px;text-transform:capitalize}
.row{display:flex;justify-content:space-between;padding:4px 0;border-top:1px solid var(--edge)}
.row:first-of-type{border-top:0}.muted{color:var(--dim)}
.hold{color:var(--red)}.holdlist{margin:8px 0 0;padding:0;list-style:none}
.holdlist li{font-size:12px;padding:3px 0;color:var(--fg)}.holdlist .why{color:var(--red)}
.empty{color:var(--dim);font-size:12px;padding:6px 0}
</style></head><body>
<header><h1>Clipper Status</h1><span class="upd" id="upd">loading…</span></header>
<div class="wrap" id="root"></div>
<script>
const stC = s => ({done:'b-done',posted:'b-done','awaiting-upload':'b-await',held:'b-held',duplicate:'b-other',review:'b-other'}[s]||'b-other');
const esc = s => String(s==null?'':s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const when = s => s ? new Date(s).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}) : '';
function tile(x){
  const img = x.thumb ? '<img loading="lazy" src="/thumb?f='+encodeURIComponent(x.thumb)+'">' : '<div class="no">no thumbnail</div>';
  return '<div class="tile">'+img+'<div class="m"><div class="t" title="'+esc(x.title)+'">'+esc(x.title)+'</div><div class="s"><span class="badge '+stC(x.status)+'">'+esc(x.status)+'</span> '+esc(x.brand||'')+'</div></div></div>';
}
function lane(l){
  const qTotal = l.queues.reduce((a,q)=>a+q.count,0);
  const qRows = l.queues.map(q=>'<div class="row"><span class="muted">queue · '+esc(q.brand)+'</span><span>'+q.count+'</span></div>').join('');
  const holds = l.held.length
    ? '<ul class="holdlist">'+l.held.map(h=>'<li>'+esc(h.title)+' <span class="why">— '+esc(h.reason)+'</span></li>').join('')+'</ul>'
    : '<div class="empty">no holds</div>';
  return '<div class="lane"><h3>'+esc(l.channel)+'</h3>'
    +'<div class="row"><span class="hold">QC-hold</span><span class="hold">'+l.held.length+'</span></div>'+holds
    +'<div class="row"><span class="muted">pending in queues</span><span>'+qTotal+'</span></div>'+qRows
    +'<div class="row"><span class="muted">recently posted</span><span>'+l.postedCount+' total</span></div>'
    +(l.posted.length
      ? '<ul class="holdlist">'+l.posted.map(p=>'<li>'+esc(p.title)+' <span class="muted">— '+esc(p.brand||'')+', '+esc(when(p.at))+'</span></li>').join('')+'</ul>'
      : '<div class="empty">nothing posted yet</div>')
    +'</div>';
}
async function refresh(){
  try{
    const d = await (await fetch('/api/status',{cache:'no-store'})).json();
    const i = d.infra;
    const disk = i.disk ? (i.disk.freeGB+' GB free') : 'n/a';
    const strip = '<div class="strip">'
      +'<div class="pill"><div class="k">Disk (Videos)</div><div class="v">'+esc(disk)+'</div></div></div>';
    const lf = d.longform;
    const lfBadges = Object.keys(lf.byStatus).length
      ? '<div class="badges">'+Object.entries(lf.byStatus).map(([s,n])=>'<span class="badge '+stC(s)+'">'+esc(s)+': '+n+'</span>').join('')+'</div>'
      : '<div class="empty">no long-form VODs processed yet</div>';
    const lfGrid = lf.recent.length ? '<div class="grid">'+lf.recent.map(tile).join('')+'</div>' : '';
    const lanes = '<div class="lanes">'+d.shortform.map(lane).join('')+'</div>';
    document.getElementById('root').innerHTML =
      strip
      +'<div class="sec"><h2>Long-form</h2>'+lfBadges+lfGrid+'</div>'
      +'<div class="sec"><h2>Short-form</h2>'+lanes+'</div>';
    document.getElementById('upd').textContent = 'updated '+new Date(d.at).toLocaleTimeString();
  }catch(e){ document.getElementById('upd').textContent = 'error: '+e.message; }
}
refresh(); setInterval(refresh, 10000);
</script></body></html>`;

function startServer() {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    if (u.pathname === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      try { res.end(JSON.stringify(aggregate())); } catch (e) { res.end(JSON.stringify({ error: e.message })); }
      return;
    }
    if (u.pathname === "/thumb") {   // only images under the Videos folder
      const f = path.normalize(u.searchParams.get("f") || "").replace(/\\/g, "/");
      if (!f.startsWith(VIDEOS_ROOT) || !/\.(jpe?g|png)$/i.test(f) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "Content-Type": /png$/i.test(f) ? "image/png" : "image/jpeg", "Cache-Control": "max-age=60" });
      return fs.createReadStream(f).pipe(res);
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  srv.listen(PORT, () => console.log(`[status] dashboard on http://localhost:${PORT}  (Ctrl+C to stop)`));
}

// ── 4. disk guard ─────────────────────────────────────────────────────────────
const DG        = config.diskGuard || {};
const CHECK_MIN = posNum(DG.checkMinutes, 5);
const WARN_GB   = posNum(DG.warnGB, 50);
const PRUNE     = DG.prune || {};
const PRUNE_ON  = PRUNE.enabled === true;
const FLOOR_GB  = posNum(PRUNE.floorGB, 20);
const TARGET_GB = posNum(PRUNE.targetGB, Math.max(FLOOR_GB + 10, 40));
const DRY_RUN   = PRUNE.dryRun === true;
const GUARD_STATE = path.join(__dirname, "state", "disk-guard.json");

// Real YouTube video ids are exactly 11 chars of [A-Za-z0-9_-]. Requiring that shape (and rejecting
// anything containing "stub") means a fake/stub success like "stub-yt-id" never looks posted.
const realVideoId = id => typeof id === "string" && !/stub/i.test(id) && /^[A-Za-z0-9_-]{11}$/.test(id);
const sidecarPosted = meta => Object.values((meta && meta.uploads) || {}).some(u => u && u.status === "success" && realVideoId(u.videoId));

// Confirmed-posted, deletable files, oldest first: { mp4, extras[], bytes, mtime, why }.
function prunable() {
  const out = [];
  const add = (mp4, why) => {
    try {
      const st = fs.statSync(mp4);
      const base = mp4.replace(/\.mp4$/i, "");
      const extras = [".json", ".srt", ".txt", ".thumb.jpg"].map(x => base + x).filter(p => fs.existsSync(p));
      let bytes = st.size;
      for (const e of extras) { try { bytes += fs.statSync(e).size; } catch {} }
      out.push({ mp4, extras, bytes, mtime: st.mtimeMs, why });
    } catch {}
  };
  // 1) posted short-form archives (<channel>/_posted)
  for (const channel of Object.keys(config.channels || {})) {
    const dir = path.join(channelOutputDir(channel) || "", "_posted");
    for (const f of listMp4(dir)) if (sidecarPosted(metaFor(dir, f))) add(path.join(dir, f), `_posted/${channel}`);
  }
  // 2) long-form cuts whose source marker is "done" AND whose sidecar carries a videoId
  for (const { m } of longformMarkers()) {
    if (m.status !== "done" || !m.output) continue;
    if (sidecarPosted(readJson(m.output.replace(/\.mp4$/i, ".json"), {})) && fs.existsSync(m.output)) add(m.output, "longform-done");
  }
  return out.sort((a, b) => a.mtime - b.mtime);
}

async function prune(free) {
  const list = prunable();
  if (!list.length) { console.log("[diskguard] prune: nothing confirmed-posted is eligible."); return; }
  const targetBytes = (TARGET_GB - free) * 1e9;
  let freed = 0, deleted = 0;
  for (const e of list) {
    if (freed >= targetBytes) break;
    if (DRY_RUN) console.log(`[diskguard] DRY-RUN would delete ${path.basename(e.mp4)} (${(e.bytes / 1e9).toFixed(2)}GB, ${e.why})`);
    else for (const p of [e.mp4, ...e.extras]) { try { fs.unlinkSync(p); } catch {} }
    freed += e.bytes; deleted++;
  }
  const gb = (freed / 1e9).toFixed(1);
  const verb = DRY_RUN ? "would free" : "freed";
  console.log(`[diskguard] prune: ${verb} ~${gb}GB across ${deleted} posted item(s).`);
  await notify.info(`Disk guard ${DRY_RUN ? "(dry-run) " : ""}pruned ${deleted} confirmed-posted item(s), ${verb} ~${gb}GB.`);
}

async function check() {
  const free = freeGB();
  if (free == null) { console.warn("[diskguard] can't read free space (fs.statfsSync unavailable)"); return; }
  const s = readJson(GUARD_STATE, { status: "ok" });
  const save = st => { try { writeJson(GUARD_STATE, st); } catch {} };
  if (free < WARN_GB) {
    if (s.status !== "low") {
      await notify.failure(`Low disk: ~${free.toFixed(0)}GB free on Videos (warn < ${WARN_GB}GB).${PRUNE_ON ? "" : " Auto-prune is OFF."}`);
      console.warn(`[diskguard] LOW (${free.toFixed(0)}GB) - alert sent`);
    }
    save({ status: "low", since: (s.status === "low" ? s.since : new Date().toISOString()) });
  } else {
    if (s.status === "low") { await notify.info(`Disk recovered: ~${free.toFixed(0)}GB free on Videos.`); console.log(`[diskguard] recovered (${free.toFixed(0)}GB)`); }
    save({ status: "ok", since: s.since || null });
  }
  if (PRUNE_ON && free < FLOOR_GB) {
    console.warn(`[diskguard] under floor (${free.toFixed(0)}GB < ${FLOOR_GB}GB) - pruning${DRY_RUN ? " (dry-run)" : ""} ...`);
    await prune(free);
  }
}

// ── 5. start ──────────────────────────────────────────────────────────────────
function start() {
  startServer();
  console.log(`[diskguard] watching ${VIDEOS_ROOT}: warn < ${WARN_GB}GB; prune ${PRUNE_ON ? `ON (floor ${FLOOR_GB}GB -> target ${TARGET_GB}GB${DRY_RUN ? ", DRY-RUN" : ""})` : "OFF"}; every ${CHECK_MIN}m.`);
  check();
  setInterval(check, CHECK_MIN * 60000);
}

module.exports = { aggregate, check, freeGB, prunable, sidecarPosted };

if (require.main === module) start();
