(() => {
"use strict";

/* Sabitler */
const API_URL = "/api/analyze";
const DATA_URL = "./universiteler.json";
const TYPES = [["say", "SAY"], ["ea", "EA"], ["soz", "SÖZ"], ["dil", "DİL"]];
const STEPS = ["1. Puan ve sıralama", "2. Bölüm", "3. Tercihler", "Karşılaştırma"];
// Oran = programın 2027 tahmini sırası / adayın sırası. 1 ve üstü: aday tahmini tabanın içinde.
const LIMIT = { reach: 0.85, safe: 1.25 };
const TARGET_YEAR = 2027;
const DATA_YEARS = ["2023", "2024", "2025", "2026"];
// Tahmin katsayıları. Gerçek veriyle sınanmadı, makul başlangıç varsayımlarıdır.
const MODEL = {
  damping: 0.5,        // geçmiş eğilimin ne kadarı ileri taşınır
  maxTrend: 0.30,      // eğilim etkisinin logaritmik üst sınırı (yaklaşık %35)
  quotaMomentum: 0.30, // son yılki kontenjan değişiminin etkisi
  quotaAccel: 0.10,    // kontenjan değişimindeki ivmenin etkisi
  maxQuota: 0.15
};

/* Yardımcılar */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fold = s => String(s ?? "").toLocaleLowerCase("tr").replace(/[çğıöşüâîû]/g, c => ({ ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u", â: "a", î: "i", û: "u" }[c]));
const toNum = v => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const d = String(v ?? "").replace(/[.\s]/g, "");
  return /^\d+$/.test(d) ? Number(d) : null;
};
const fmt = n => n == null ? "-" : n.toLocaleString("tr-TR");
const clamp = (v, limit) => Math.max(-limit, Math.min(limit, v));
const trSort = (a, b) => a.localeCompare(b, "tr");
// "Tıp (İngilizce) (Burslu)" -> "Tıp". İç içe parantezler de temizlenir.
const baseName = name => {
  let s = String(name), prev;
  do { prev = s; s = s.replace(/\([^()]*\)/g, " "); } while (s !== prev);
  return s.replace(/\s+/g, " ").trim() || String(name);
};
/* Tema: seçim localStorage'da saklanır, kayıt yoksa sistem tercihi kullanılır. */
const THEME_KEY = "yks.theme";
const ICON = 'width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const ICONS = {
  sun: `<svg ${ICON}><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`,
  moon: `<svg ${ICON}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`
};
const themeStore = {
  get() { try { return localStorage.getItem(THEME_KEY); } catch { return null; } },
  set(v) { try { localStorage.setItem(THEME_KEY, v); } catch { /* depolama kapalıysa yalnızca bu oturumda geçerli */ } }
};
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const currentTheme = () => { const s = themeStore.get(); return s === "dark" || s === "light" ? s : darkQuery.matches ? "dark" : "light"; };
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  const btn = $("themeBtn"), label = t === "dark" ? "Açık temaya geç" : "Koyu temaya geç";
  btn.innerHTML = t === "dark" ? ICONS.sun : ICONS.moon;
  btn.setAttribute("aria-label", label);
  btn.title = label;
}
$("themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  themeStore.set(next);
  applyTheme(next);
});
darkQuery.addEventListener?.("change", () => { if (!themeStore.get()) applyTheme(currentTheme()); });
applyTheme(currentTheme());

/* Durum */
let data = [], years = [];
let step = 0, results = [], resultNote = "", analysisRun = 0, controller = null;
let mode = "wizard", resultsVersion = 0, renderedVersion = -1;
const cache = new Map();
const pick = { types: new Set(), ranks: {}, dept: new Set(), city: new Set(), burs: new Set(), lang: new Set() };
const search = {};

/* Veri */
function prepare(raw) {
  const arr = Array.isArray(raw) ? raw : Object.values(raw || {}).find(Array.isArray);
  if (!arr) throw new Error("Dosyada program listesi (dizi) bulunamadı.");
  const ys = new Set(), out = [];
  arr.forEach((p, i) => {
    if (!p || !p.bolum || !p.universite) return;
    const y = {};
    for (const [k, v] of Object.entries(p.yillar || {})) {
      ys.add(k);
      y[k] = { k: toNum(v?.kontenjan), y: toNum(v?.yerlesen), s: toNum(v?.taban_siralama) || null };
    }
    out.push({
      id: i, code: String(p.yop_kodu ?? ""), uni: String(p.universite), faculty: p.fakulte || "",
      name: String(p.bolum), dept: baseName(p.bolum), city: p.sehir || "Belirtilmemiş", uniType: p.universite_turu || "",
      type: fold(p.puan_turu), typeLabel: p.puan_turu || "", burs: p.burs_durumu || "Belirtilmemiş",
      lang: p.ogretim_dili || "Belirtilmemiş", y
    });
  });
  if (!out.length) throw new Error("Kayıtlarda 'universite' ve 'bolum' alanları bulunamadı.");
  return { out, ys: [...ys].sort() };
}

function load(raw) {
  const { out, ys } = prepare(raw);
  data = out;
  // 2023-2026 her zaman gösterilir; veride başka geçmiş yıl varsa o da eklenir.
  years = [...new Set([...DATA_YEARS, ...ys.filter(y => Number(y) < TARGET_YEAR)])].sort();
  for (const program of data) program.forecast = predict2027(program);
  $("notice").hidden = true;
  render();
  atlasInit();
}

/* 2027 tahmini
   1) Taban sırasının logaritmasına, yakın yıllara daha çok ağırlık veren doğrusal eğilim uydurulur.
   2) Eğilim sönümlenerek son bilinen sıradan 2027'ye taşınır.
   3) Ardışık yılların kontenjan değişimi ve ivmesi ile düzeltilir. Kontenjan artışı sıra numarasını büyütür. */
function predict2027(p) {
  const points = Object.keys(p.y).filter(y => Number(y) < TARGET_YEAR && p.y[y].s)
    .map(y => ({ x: Number(y), v: Math.log(p.y[y].s) })).sort((a, b) => a.x - b.x);
  if (!points.length) return null;
  const last = points.at(-1);

  let slope = 0, spread = 0;
  if (points.length > 1) {
    const w = points.map((_, i) => i + 1), total = w.reduce((a, b) => a + b, 0);
    const mx = points.reduce((s, q, i) => s + w[i] * q.x, 0) / total;
    const mv = points.reduce((s, q, i) => s + w[i] * q.v, 0) / total;
    slope = points.reduce((s, q, i) => s + w[i] * (q.x - mx) * (q.v - mv), 0) /
            points.reduce((s, q, i) => s + w[i] * (q.x - mx) ** 2, 0);
    spread = Math.sqrt(points.reduce((s, q, i) => s + w[i] * (q.v - mv - slope * (q.x - mx)) ** 2, 0) / total);
  }
  const trend = clamp(slope * (TARGET_YEAR - last.x) * MODEL.damping, MODEL.maxTrend);

  const quota = y => p.y[String(y)]?.k || null;
  const change = y => quota(y) && quota(y - 1) ? Math.log(quota(y) / quota(y - 1)) : null;
  const now = change(TARGET_YEAR - 1), before = change(TARGET_YEAR - 2);
  const quotaEffect = now == null ? 0
    : clamp(MODEL.quotaMomentum * now + (before == null ? 0 : MODEL.quotaAccel * (now - before)), MODEL.maxQuota);

  const stale = last.x < TARGET_YEAR - 1;
  const confidence = points.length >= 3 && spread < 0.15 && !stale ? "Orta"
    : points.length >= 2 && spread < 0.35 && !stale ? "Düşük" : "Çok düşük";
  return {
    rank: Math.max(1, Math.round(Math.exp(last.v + trend + quotaEffect))),
    baseYear: String(last.x), baseRank: p.y[String(last.x)].s,
    points: points.length, usedQuota: now != null, confidence
  };
}

/* Sihirbaz havuzları: her adım bir öncekini daraltır */
const typePool = () => data.filter(p => pick.types.has(p.type));
const deptPool = () => typePool().filter(p => pick.dept.has(p.dept));
// Boş seçim "hepsi" anlamına gelir. skip ile o grubun kendi seçimi sayım dışında tutulur.
const prefPool = skip => deptPool().filter(p => ["city", "burs", "lang"].every(k => k === skip || !pick[k].size || pick[k].has(p[k])));

/* Öneri algoritması */
function recommend() {
  const matched = prefPool();
  const scored = matched.map(p => {
    const f = p.forecast;
    if (!f) return null;
    const mine = pick.ranks[p.type], ratio = f.rank / mine;
    const band = ratio < LIMIT.reach ? null : ratio < 1 ? "Hedef" : ratio < LIMIT.safe ? "Dengeli" : "Güvenli";
    return { p, predicted: f.rank, forecast: f, mine, ratio, band };
  }).filter(Boolean);
  const eligible = scored.filter(x => x.band);

  // Hedefte sıralamaya en yakın olan, diğerlerinde tabanı en yüksek başarı isteyen önce gelir.
  const bands = {
    Hedef: eligible.filter(x => x.band === "Hedef").sort((a, b) => b.ratio - a.ratio),
    Dengeli: eligible.filter(x => x.band === "Dengeli").sort((a, b) => a.ratio - b.ratio),
    "Güvenli": eligible.filter(x => x.band === "Güvenli").sort((a, b) => a.ratio - b.ratio)
  };
  const chosen = [];
  const take = (band, count, newUniOnly) => {
    for (const x of bands[band]) {
      if (count <= 0 || chosen.length >= 4) return;
      if (chosen.includes(x) || (newUniOnly && chosen.some(c => c.p.uni === x.p.uni))) continue;
      chosen.push(x); count--;
    }
  };
  take("Dengeli", 2, true); take("Hedef", 1, true); take("Güvenli", 1, true);
  for (const unique of [true, false]) for (const band of ["Dengeli", "Güvenli", "Hedef"]) take(band, 4, unique);

  const noData = matched.length - scored.length;
  const parts = [`Tercihlerinize uyan ${fmt(matched.length)} programdan ${chosen.length} tanesi seçildi.`];
  if (noData) parts.push(`${fmt(noData)} programda taban sıralaması verisi olmadığı için tahmin yapılamadı.`);
  if (chosen.length < 4) parts.push("Dörtten az program uygun bulundu. Bölüm veya şehir seçimini genişletebilirsiniz.");
  return { list: chosen.sort((a, b) => a.predicted - b.predicted), note: parts.join(" "), matched: matched.length, noData };
}

/* Yerel yedek analiz: verideki sayılar ve genel geçer uyarılar. Kuruma özel iddia üretmez. */
const BIG_CITIES = ["istanbul", "ankara", "izmir"];
function ruleAnalysis(x) {
  const { p, predicted, forecast, mine } = x, pros = [], cons = [];
  const add = (list, tag, text) => list.push({ tag, text });
  const diff = Math.abs(predicted - mine);

  if (mine <= predicted) add(pros, "Sıralama", `Sıralamanız 2027 tahmininin ${fmt(diff)} sıra içinde.`);
  else add(cons, "Sıralama", `Sıralamanız 2027 tahmininin ${fmt(diff)} sıra dışında.`);

  const withQuota = years.filter(y => p.y[y]?.k != null);
  if (withQuota.length) {
    const y = withQuota.at(-1), q = p.y[y].k, placed = p.y[y].y;
    const old = withQuota.length > 1 ? p.y[withQuota.at(-2)].k : null;
    if (old != null && q > old) add(pros, "Kontenjan", `Kontenjan ${fmt(old)} → ${fmt(q)} artmış; yerleşme rekabeti hafifleyebilir.`);
    if (old != null && q < old) add(cons, "Kontenjan", `Kontenjan ${fmt(old)} → ${fmt(q)} azalmış; rekabet sertleşebilir.`);
    if (q <= 10) add(cons, "Kontenjan", `Kontenjan yalnızca ${fmt(q)}; taban bir yıldan diğerine sert değişebilir.`);
    if (placed != null && placed < q) add(cons, "Talep", `${y} yılında kontenjan dolmamış (${fmt(placed)} / ${fmt(q)}).`);
    else if (placed != null) add(pros, "Talep", `${y} kontenjanının tamamı dolmuş.`);
  }

  const ranked = years.filter(y => p.y[y]?.s);
  if (ranked.length > 1) {
    const first = p.y[ranked[0]].s, end = p.y[ranked.at(-1)].s, change = (end - first) / first;
    if (change < -0.05) add(pros, "Talep", `Taban ${fmt(first)} → ${fmt(end)} yükselmiş; programa ilgi artıyor.`);
    if (change > 0.05) add(cons, "Talep", `Taban ${fmt(first)} → ${fmt(end)} gerilemiş; ilginin nedenini araştırın.`);
  }
  if (forecast.confidence !== "Orta") add(cons, "Tahmin", `2027 tahmininin güveni ${forecast.confidence.toLocaleLowerCase("tr")}; ${forecast.points} yıllık veriye dayanıyor.`);

  const burs = fold(p.burs);
  if (burs.includes("%100") || burs.includes("ucretsiz")) {
    add(pros, "Burs", `${p.burs}: öğrenim ücreti yükü düşük.`);
    if (burs.includes("burs")) add(cons, "Burs", "Bursun süresini ve kesilme koşullarını kılavuzdan kontrol edin.");
  } else if (burs.includes("ucretli") || burs.includes("indirim") || /%\d/.test(burs)) {
    add(cons, "Burs", `${p.burs}: ücret ve yıllık artış oranı bütçeyi zorlayabilir.`);
  }

  if (fold(p.lang).includes("ingilizce")) {
    add(pros, "Dil", "İngilizce öğretim, yabancı kaynak, değişim programı ve yurt dışı başvurularında avantaj sağlayabilir.");
    add(cons, "Dil", "Yeterlik sınavı geçilemezse hazırlık yılı eğitim süresini uzatabilir.");
  } else if (fold(p.lang).includes("turkce")) {
    add(pros, "Dil", "Türkçe öğretim derslere uyumu kolaylaştırır.");
    add(cons, "Dil", "Mesleki yabancı dili ayrıca geliştirmeniz gerekebilir.");
  }

  if (BIG_CITIES.includes(fold(p.city))) {
    add(pros, "Şehir", `${p.city}: staj, yarı zamanlı iş ve etkinlik seçenekleri geniş.`);
    add(cons, "Şehir", `${p.city}: barınma ve ulaşım giderleri yüksek olabilir.`);
  } else {
    add(cons, "Şehir", `${p.city}: staj olanaklarını ve yurt kapasitesini önceden araştırın.`);
  }
  if (fold(p.uniType).includes("devlet")) add(pros, "Kurum", "Devlet üniversitesi; harç yükü genellikle sınırlıdır.");

  // Her listede en az üç madde olsun diye, doğrulanması gereken konular eklenir.
  const checksPro = [["Kontrol", "Çift ana dal, yan dal ve değişim anlaşmaları varsa değerlendirin."], ["Kontrol", "Tanıtım günleri ve mezun görüşmeleriyle programı yerinde tanıyabilirsiniz."], ["Kontrol", "Akreditasyon varsa programın kalite güvencesi açısından artıdır."]];
  const checksCon = [["Kadro", "Kadro ve laboratuvar bilgisi veride yok; fakülte sayfasından kontrol edin."], ["İtibar", "Akademik itibar ve mezun istihdamı veride yok; ayrıca araştırın."], ["Barınma", "Kampüsün konumu ve yurt ücretleri veride yok; ayrıca öğrenin."]];
  for (const [list, checks] of [[pros, checksPro], [cons, checksCon]]) {
    for (const [tag, text] of checks) if (list.length < 3) add(list, tag, text);
  }
  return { pros: pros.slice(0, 4), cons: cons.slice(0, 4) };
}

/* Yapay zekâ analizi: sunucudaki /api/analyze üzerinden. Anahtar tarayıcıya hiç gelmez. */
function analysisPayload() {
  return {
    programs: results.map(x => ({
      universite: x.p.uni, fakulte: x.p.faculty, bolum: x.p.name, sehir: x.p.city, universite_turu: x.p.uniType,
      puan_turu: x.p.typeLabel, burs_durumu: x.p.burs, ogretim_dili: x.p.lang,
      adayin_siralamasi: x.mine, tahmini_2027_taban_siralamasi: x.predicted, tahmin_guveni: x.forecast.confidence,
      yillar: Object.fromEntries(years.map(y => [y, { kontenjan: x.p.y[y]?.k ?? null, yerlesen: x.p.y[y]?.y ?? null, taban_siralama: x.p.y[y]?.s ?? null }]))
    }))
  };
}

async function requestAnalysis(signal) {
  const res = await fetch(API_URL, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(analysisPayload()), signal
  });
  if (!res.ok) throw new Error(res.status === 429 ? "Yapay zekâ analizi şu an yoğun. Biraz sonra tekrar deneyin." : "Yapay zekâ analizine şu an ulaşılamıyor.");
  const json = await res.json();
  const strip = s => String(s ?? "").replace(/\p{Extended_Pictographic}/gu, "").trim();
  const clean = items => (Array.isArray(items) ? items : []).map(m => ({ tag: strip(m?.baslik), text: strip(m?.metin) })).filter(m => m.text).slice(0, 4);
  const byIndex = [];
  for (const item of json.analyses || []) byIndex[item.sira_no] = { pros: clean(item.arti), cons: clean(item.eksi) };
  if (!results.every((_, i) => byIndex[i]?.pros.length && byIndex[i]?.cons.length)) throw new Error("Yapay zekâ yanıtı eksik geldi.");
  return { model: json.model, byIndex };
}

const itemsHtml = items => items.map(m => `<li><span>${m.tag ? `<b>${esc(m.tag)}:</b> ` : ""}${esc(m.text)}</span></li>`).join("");
const analysisHtml = (a, source) => `
  <div class="analysis-head"><h4>Artı / Eksi Analizi</h4><span class="source ${source === "Gemini AI" ? "ai" : ""}">${source}</span></div>
  <div class="pros"><h4>Artıları (+)</h4><ul>${itemsHtml(a.pros)}</ul></div>
  <div class="cons"><h4>Eksileri (−)</h4><ul>${itemsHtml(a.cons)}</ul></div>`;

function showAnalysis(list, source, status, retry) {
  list.forEach((a, i) => { const el = $("analysis" + i); if (el) el.innerHTML = analysisHtml(a, source); });
  const el = $("aiStatus");
  if (el) el.innerHTML = `<span>${esc(status)}</span>${retry ? ' <button type="button" class="small" data-action="retry">Tekrar dene</button>' : ""}`;
}

function stopAnalysis() { analysisRun++; controller?.abort(); controller = null; }

async function runAnalysis() {
  stopAnalysis();
  const run = analysisRun, rules = results.map(ruleAnalysis);

  const cacheKey = JSON.stringify(results.map(x => [x.p.id, x.mine]));
  const done = r => showAnalysis(r.byIndex, "Gemini AI", `Model: ${r.model}. Akademik olanak ve şehir yorumları modelin genel bilgisine dayanır ve yanlış olabilir; resmî kaynaklardan doğrulayın.`);
  if (cache.has(cacheKey)) return done(cache.get(cacheKey));

  showAnalysis(rules, "Yerel Yedek Analiz", "Yapay zekâ analizi hazırlanıyor. Şimdilik yerel analiz gösteriliyor.");
  controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller?.abort(); }, 60000);
  try {
    const response = await requestAnalysis(controller.signal);
    if (run !== analysisRun) return;
    cache.set(cacheKey, response);
    done(response);
  } catch (err) {
    if (run !== analysisRun) return;
    const reason = timedOut ? "Yapay zekâ 60 saniyede yanıt vermedi."
      : err instanceof TypeError ? "Sunucuya bağlanılamadı. İnternet bağlantınızı kontrol edin."
      : err instanceof SyntaxError ? "Yapay zekâ yanıtı okunamadı." : err.message;
    showAnalysis(rules, "Yerel Yedek Analiz", `${reason} Yerel analiz gösteriliyor.`, true);
  } finally {
    clearTimeout(timer);
  }
}

/* Arayüz */
function optionsFor(key) {
  const pool = key === "dept" ? typePool() : prefPool(key);
  const counts = new Map();
  for (const p of pool) counts.set(p[key], (counts.get(p[key]) || 0) + 1);
  for (const v of pick[key]) if (!counts.has(v)) counts.set(v, 0);
  return [...counts].sort((a, b) => trSort(a[0], b[0]));
}

function optionList(key) {
  const q = fold(search[key] || "");
  const items = optionsFor(key).filter(([v]) => fold(v).includes(q));
  return items.map(([v, n]) => `<label class="option"><input type="checkbox" data-key="${key}" value="${esc(v)}" ${pick[key].has(v) ? "checked" : ""}><span>${esc(v)}</span><span class="num">${fmt(n)}</span></label>`).join("")
    || '<div class="option">Eşleşen seçenek yok.</div>';
}

const pickedChips = key => [...pick[key]].sort(trSort).map(v => `<button type="button" data-unpick="${key}" data-value="${esc(v)}" aria-label="${esc(v)} seçimini kaldır">${esc(v)} ×</button>`).join("");

function picker(key, title, tall) {
  return `<div class="picker">
    <label for="search-${key}">${title}</label>
    <input type="search" id="search-${key}" data-search="${key}" placeholder="Listede ara" value="${esc(search[key] || "")}">
    <div class="picked" id="picked-${key}">${pickedChips(key)}</div>
    <div class="options ${tall ? "tall" : ""}" id="options-${key}">${optionList(key)}</div>
  </div>`;
}

const nav = (back, label, action) => `<div class="nav">
  ${back ? '<button type="button" data-action="back">Geri</button>' : "<span></span>"}
  <button type="button" class="primary" data-action="${action}">${label}</button></div>
  <p class="error" id="error" role="alert"></p>`;

function stepOne() {
  const chosen = TYPES.filter(([k]) => pick.types.has(k));
  return `<div class="panel stack">
    <div><h2>Puan türü ve sıralamanız</h2><p class="meta">Birden fazla puan türü seçebilirsiniz. Her puan türünde sıralamanız farklı olduğu için ayrı ayrı girilir.</p></div>
    <div class="chips" role="group" aria-label="Puan türü">${TYPES.map(([k, l]) => `<button type="button" data-type="${k}" aria-pressed="${pick.types.has(k)}">${l}</button>`).join("")}</div>
    <div class="ranks">${chosen.map(([k, l]) => `<div><label for="rank-${k}">${l} başarı sıralamanız</label><input class="num" type="text" inputmode="numeric" id="rank-${k}" data-rank="${k}" placeholder="örn. 45.000" value="${pick.ranks[k] ? fmt(pick.ranks[k]) : ""}"></div>`).join("")}</div>
    <div>${nav(false, "Devam", "next")}</div></div>`;
}

const stepTwo = () => `<div class="panel">
  <h2>İstediğiniz bölümler</h2><p class="meta">Dil, burs ve öğretim türü ekleri ana bölüm adı altında birleştirildi. Sayılar program sayısıdır.</p>
  ${picker("dept", "Bölüm", true)}${nav(true, "Devam", "next")}</div>`;

const stepThree = () => `<div class="panel">
  <h2>Tercihleriniz</h2><p class="meta">Bir grupta hiçbir şey seçmezseniz o grubun tamamı değerlendirilir.</p>
  <div class="columns">${picker("city", "Şehir")}${picker("burs", "Burs durumu")}${picker("lang", "Öğretim dili")}</div>
  ${nav(true, "Uygun Üniversiteleri Bul", "find")}</div>`;

// Dört program, dört ayrı renk. Aynı renk kartta, göstergede ve grafikte kullanılır.
const COLORS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)"], LETTER = "ABCD";

function chartModel() {
  const labels = [...years, String(TARGET_YEAR)];
  const series = results.map(x => [...years.map(y => x.p.y[y]?.s ?? null), x.predicted]);
  const all = series.flat().filter(Boolean);
  let lo = Math.min(...all), hi = Math.max(...all);
  const log = hi / lo > 20, t = v => log ? Math.log10(v) : v;
  if (lo === hi) { lo = Math.max(1, lo - 1); hi += 1; }
  const W = 860, H = 340, L = 76, R = 30, T = 16, B = 32;
  const X = i => L + i * (W - L - R) / (labels.length - 1);
  const Y = v => T + (t(v) - t(lo)) / (t(hi) - t(lo)) * (H - T - B);
  const ticks = [...new Set([0, .25, .5, .75, 1].map(f => Math.round(log ? 10 ** (t(lo) + f * (t(hi) - t(lo))) : lo + f * (hi - lo))))];
  return { labels, series, ticks, log, W, H, L, R, T, B, X, Y };
}

function chart() {
  const { labels, series, ticks, log, W, H, L, R, T, B, X, Y } = chartModel();
  const n = labels.length - 1, step = (W - L - R) / n;
  let s = ticks.map(v => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${L - 10}" y="${Y(v) + 4}" text-anchor="end">${fmt(v)}</text>`).join("");
  s += labels.map((y, i) => `<text x="${X(i)}" y="${H - 8}" text-anchor="middle">${esc(y)}${i === n ? " T" : ""}</text>`).join("");
  s += `<line id="cursor" class="cursor" y1="${T}" y2="${H - B}" stroke-dasharray="2 3" visibility="hidden"/>`;
  series.forEach((values, k) => {
    let d = "", pen = false, previous = null;
    values.slice(0, n).forEach((v, i) => {
      if (!v) { pen = false; return; }
      d += `${pen ? "L" : "M"}${X(i)} ${Y(v)}`; pen = true; previous = i;
    });
    s += `<path d="${d}" fill="none" style="stroke:${COLORS[k]}" stroke-width="2.5" stroke-linejoin="round"/>`;
    // Tahmin parçası kesikli çizilir.
    if (previous != null) s += `<line x1="${X(previous)}" y1="${Y(values[previous])}" x2="${X(n)}" y2="${Y(values[n])}" style="stroke:${COLORS[k]}" stroke-width="2" stroke-dasharray="5 5"/>`;
    values.forEach((v, i) => { if (v) s += `<circle cx="${X(i)}" cy="${Y(v)}" r="4" style="fill:${i === n ? "var(--panel)" : COLORS[k]};stroke:${COLORS[k]}" stroke-width="2"/>`; });
  });
  s += labels.map((y, i) => `<rect class="hit" data-year="${i}" x="${X(i) - step / 2}" y="0" width="${step}" height="${H}" fill="transparent" tabindex="0" aria-label="${esc(tooltipText(i))}"/>`).join("");

  const legend = results.map((x, k) => `<li><i style="background:${COLORS[k]}"></i><span><b>${LETTER[k]} · ${esc(x.p.uni)}</b><small>${esc(x.p.name)} · ${esc(x.p.typeLabel)}</small></span></li>`).join("");
  return `<ul class="legend">${legend}</ul>
    <div class="plot"><div class="scroll"><svg viewBox="0 0 ${W} ${H}" role="group" aria-label="Yıllara göre taban sıralaması">${s}</svg></div>
    <div class="tooltip" id="tooltip" hidden></div></div>
    <p class="meta">Bir yılın üzerine gelin veya dokunun. Yukarısı daha yüksek başarı sırasıdır.${log ? " Dikey eksen logaritmiktir." : ""} ${TARGET_YEAR} T ve kesikli çizgi tahmindir.</p>`;
}

function tooltipText(i) {
  const label = i === years.length ? `${TARGET_YEAR} tahmini` : years[i];
  return `${label}. ` + results.map(x => `${x.p.uni}, ${x.p.name}: ${fmt(i === years.length ? x.predicted : x.p.y[years[i]]?.s ?? null)}`).join(". ");
}

function showTooltip(i) {
  const tip = $("tooltip");
  if (!tip) return;
  const { labels, W, X } = chartModel(), predicted = i === years.length;
  tip.innerHTML = `<strong>${esc(labels[i])}${predicted ? " tahmini" : ""} taban sıralaması</strong>` + results.map((x, k) =>
    `<div class="row"><i style="background:${COLORS[k]}"></i><span>${esc(x.p.uni)}<small>${esc(x.p.name)}</small></span><span class="num">${fmt(predicted ? x.predicted : x.p.y[years[i]]?.s ?? null)}</span></div>`).join("");
  tip.hidden = false;
  const plot = tip.parentElement, svg = plot.querySelector("svg"), cursor = $("cursor");
  cursor.setAttribute("x1", X(i)); cursor.setAttribute("x2", X(i)); cursor.setAttribute("visibility", "visible");
  // Kutu imlecin yanında açılır, grafiğin dışına taşmaz.
  const px = svg.getBoundingClientRect().left - plot.getBoundingClientRect().left + X(i) / W * svg.getBoundingClientRect().width;
  let left = px + 14;
  if (left + tip.offsetWidth > plot.clientWidth) left = px - tip.offsetWidth - 14;
  tip.style.left = Math.max(0, Math.min(left, plot.clientWidth - tip.offsetWidth)) + "px";
}

function hideTooltip() {
  if ($("tooltip")) $("tooltip").hidden = true;
  $("cursor")?.setAttribute("visibility", "hidden");
}

function card(x, i) {
  const p = x.p, f = x.forecast, diff = x.predicted - x.mine;
  return `<article class="card" style="border-top-color:${COLORS[i]}">
    <div class="card-top"><span class="tag"><i style="background:${COLORS[i]}"></i>${LETTER[i]} · ${x.band}</span><button type="button" class="small" data-action="remove" data-i="${i}" aria-label="Karşılaştırmadan çıkar: ${esc(p.name)}, ${esc(p.uni)}">Çıkar</button></div>
    <div><h3>${esc(p.name)}</h3><div>${esc(p.uni)}</div><div class="meta">${esc(p.faculty)}</div></div>
    <div class="forecast"><div class="meta">${TARGET_YEAR} Tahmini taban sıralaması</div><div class="big num">${fmt(x.predicted)}</div>
      <div class="meta">${diff === 0 ? "Sıralamanızla aynı" : `Sıralamanız ${fmt(Math.abs(diff))} sıra ${diff > 0 ? "içinde" : "dışında"}`}</div>
      <div class="meta">Güven: ${f.confidence}. ${f.points} yıllık sıra verisi${f.usedQuota ? " ve kontenjan değişimi" : ", kontenjan etkisi hesaba katılamadı"}.</div></div>
    <dl><dt>Şehir</dt><dd>${esc(p.city)}</dd><dt>Tür</dt><dd>${esc(p.uniType || "-")}</dd><dt>Puan</dt><dd>${esc(p.typeLabel)}</dd>
      <dt>Burs</dt><dd>${esc(p.burs)}</dd><dt>Dil</dt><dd>${esc(p.lang)}</dd><dt>YÖP kodu</dt><dd class="num">${esc(p.code || "-")}</dd></dl>
    <table><thead><tr><th>Yıl</th><th>Taban</th><th>Kont.</th><th>Yerl.</th></tr></thead><tbody>
      ${years.map(y => `<tr><td class="num">${esc(y)}</td><td class="num">${fmt(p.y[y]?.s ?? null)}</td><td class="num">${fmt(p.y[y]?.k ?? null)}</td><td class="num">${fmt(p.y[y]?.y ?? null)}</td></tr>`).join("")}
      <tr class="predicted"><td>${TARGET_YEAR} Tahmini</td><td class="num">${fmt(x.predicted)}</td><td class="num">-</td><td class="num">-</td></tr>
    </tbody></table>
    <div class="analysis" id="analysis${i}"></div></article>`;
}

function comparison() {
  const mixed = new Set(results.map(x => x.p.type)).size > 1;
  return `<div class="bar"><div><h2>Sizin için seçilen programlar</h2><p class="meta">${esc(resultNote)}</p></div>
      <button type="button" data-action="edit">Tercihleri değiştir</button></div>
    <p class="meta">Seçim ${TARGET_YEAR} tahminine göre yapılır. Hedef: tahmin sıralamanızın biraz üstünde (en çok yüzde 15). Dengeli: sıralamanız tahminin içinde, pay yüzde 25'ten az. Güvenli: pay yüzde 25 veya daha fazla. Zor: tahmin sıralamanızın yüzde 15'ten fazla üstünde (tablodan elle eklenen programlarda görünebilir). Tahmin ve etiketler yerleşme garantisi değildir.</p>
    <p class="meta" id="aiStatus" aria-live="polite"></p>
    <div class="cards">${results.map(card).join("")}</div>
    <div class="panel chart"><h2>Taban sıralaması eğilimi</h2>
      ${mixed ? '<p class="meta">Farklı puan türlerinin sıralamaları birbiriyle karşılaştırılamaz.</p>' : ""}${chart()}</div>`;
}

function render() {
  $("steps").innerHTML = STEPS.map((label, i) => `<li><button type="button" data-step="${i}" class="${i < step ? "done" : ""}" ${i === step ? 'aria-current="step"' : ""} ${i > step ? "disabled" : ""}>${label}</button></li>`).join("");
  $("main").innerHTML = [stepOne, stepTwo, stepThree, comparison][step]();
  renderedVersion = resultsVersion;
  if (step === 3) runAnalysis(); else stopAnalysis();
}

function goTo(n) { step = n; render(); window.scrollTo(0, 0); }

function next() {
  const error = t => { $("error").textContent = t; };
  if (step === 0) {
    if (!pick.types.size) return error("En az bir puan türü seçin.");
    const missing = TYPES.find(([k]) => pick.types.has(k) && !(pick.ranks[k] > 0));
    if (missing) return error(`${missing[1]} sıralamanızı girin.`);
    if (!typePool().length) return error("Yüklü veride bu puan türünde program yok.");
    const valid = new Set(typePool().map(p => p.dept));
    for (const d of pick.dept) if (!valid.has(d)) pick.dept.delete(d);
  }
  if (step === 1) {
    if (!pick.dept.size) return error("En az bir bölüm seçin.");
    for (const k of ["city", "burs", "lang"]) {
      const valid = new Set(deptPool().map(p => p[k]));
      for (const v of pick[k]) if (!valid.has(v)) pick[k].delete(v);
    }
  }
  goTo(step + 1);
}

function find() {
  const r = recommend();
  if (!r.list.length) {
    $("error").textContent = !r.matched ? "Bu tercihlere uyan program yok. Bir seçimi kaldırıp tekrar deneyin."
      : r.noData === r.matched ? "Uyan programlarda taban sıralaması verisi yok."
      : "Sıralamanıza yakın program bulunamadı. Uyan programların tabanları sıralamanızdan belirgin biçimde yüksek başarı istiyor. Bölüm veya şehir seçimini genişletin.";
    return;
  }
  results = r.list; resultNote = r.note;
  resultsVersion++;
  refreshAddButtons();
  goTo(3);
}

/* Olaylar */
document.addEventListener("click", e => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.type) {
    pick.types.has(d.type) ? pick.types.delete(d.type) : pick.types.add(d.type);
    render();
    document.querySelector(`[data-type="${d.type}"]`).focus();
  } else if (d.step !== undefined) goTo(Number(d.step));
  else if (d.unpick) { pick[d.unpick].delete(d.value); refreshPickers(); }
  else if (d.action === "next") next();
  else if (d.action === "back") goTo(step - 1);
  else if (d.action === "find") find();
  else if (d.action === "edit") goTo(2);
  else if (d.action === "retry") runAnalysis();
  else if (d.action === "reload") loadData();
});

function refreshPickers() {
  for (const key of ["dept", "city", "burs", "lang"]) {
    const list = $("options-" + key);
    if (!list) continue;
    const top = list.scrollTop;
    list.innerHTML = optionList(key);
    list.scrollTop = top;
    $("picked-" + key).innerHTML = pickedChips(key);
  }
  if ($("error")) $("error").textContent = "";
}

$("main").addEventListener("input", e => {
  const d = e.target.dataset;
  if (d.rank) pick.ranks[d.rank] = toNum(e.target.value);
  if (d.search) { search[d.search] = e.target.value; $("options-" + d.search).innerHTML = optionList(d.search); }
});
$("main").addEventListener("change", e => {
  const key = e.target.dataset.key;
  if (!key) return;
  const value = e.target.value;
  e.target.checked ? pick[key].add(value) : pick[key].delete(value);
  refreshPickers();
  [...$("options-" + key).querySelectorAll("input")].find(i => i.value === value)?.focus({ preventScroll: true });
});
$("main").addEventListener("keydown", e => { if (e.key === "Enter" && e.target.dataset.rank) next(); });

/* Grafik bilgi kutusu: fare, dokunma ve klavye */
for (const name of ["pointerover", "click", "focusin"]) {
  $("main").addEventListener(name, e => { const year = e.target.dataset?.year; if (year !== undefined) showTooltip(Number(year)); });
}
$("main").addEventListener("pointerout", e => { if (e.pointerType === "mouse" && e.target.closest("svg") && !e.relatedTarget?.closest?.(".plot svg")) hideTooltip(); });
$("main").addEventListener("focusout", e => { if (e.target.dataset?.year !== undefined) hideTooltip(); });
document.addEventListener("keydown", e => { if (e.key === "Escape") hideTooltip(); });


/* 2027 Tüm Bölümler: YÖK Atlas tarzı liste. Sihirbaza dokunmaz; yalnızca data, predict2027 sonuçlarını ve karşılaştırma listesini (results) kullanır. */
const ATLAS_PAGE = 50;
const ATLAS_YEARS = ["2024", "2025", "2026"];
const RANGE_PCT = 0.25;      // "Sıralamam" kutusunun otomatik aralığı: ±%25
const MAX_COMPARE = 4;
const COMBO_LIMIT = 50;
const DASH = "—";
const fmtD = n => n == null ? DASH : fmt(n);
const collator = new Intl.Collator("tr");
const atlas = { sort: { k: "forecast", d: 1 }, shown: ATLAS_PAGE, rows: [], timer: 0, dept: null, depts: [], auto: null, byId: new Map(), matches: [], active: -1 };

/* Öğretim dili: yalnızca üç dil seçilebilir. Metinde ilk geçen dil esas alınır. */
const LANGS = [["turkce", "Türkçe"], ["ingilizce", "İngilizce"], ["almanca", "Almanca"]];
function langOf(text) {
  const f = fold(text);
  let best = null, pos = Infinity;
  for (const [stem, label] of LANGS) { const i = f.indexOf(stem); if (i >= 0 && i < pos) { pos = i; best = label; } }
  return best;
}

/* Burs / ücret: universite_turu ve burs_durumu birlikte değerlendirilir.
   free: devlet, ücretsiz | full: %100 / burslu | p50, p25: indirim oranı | paid: ücretli | other: diğer oranlar (yalnızca "Tümü"nde görünür) */
function feeOf(p) {
  const b = fold(p.burs), t = fold(p.uniType);
  if (/%\s*50(?!\d)|yuzde\s*50(?!\d)/.test(b)) return "p50";
  if (/%\s*25(?!\d)|yuzde\s*25(?!\d)/.test(b)) return "p25";
  if (/%\s*100(?!\d)|burslu|tam burs/.test(b)) return "full";
  if (/%\s*\d|indirim/.test(b)) return "other";
  if (t.includes("devlet")) return b.includes("ucretli") ? "paid" : "free";
  return "paid";
}

// Programın veri bulunan en son kontenjanı (0 ve boş değerler "yok" sayılır)
const quotaOf = p => {
  for (let i = years.length - 1; i >= 0; i--) { const k = p.y[years[i]]?.k; if (k > 0) return { value: k, year: years[i] }; }
  return null;
};
const ATLAS_COLS = [
  { key: "no", label: "Sıra No", cls: "r" },
  { key: "uni", label: "Üniversite & Fakülte", get: p => p.uni + " " + p.faculty },
  { key: "name", label: "Bölüm", get: p => p.name },
  { key: "city", label: "Şehir", get: p => p.city },
  { key: "kind", label: "Tür / Burs", get: p => p.uniType + " " + p.burs },
  { key: "lang", label: "Öğretim Dili", get: p => p.lang },
  ...ATLAS_YEARS.map(y => ({ key: "y" + y, label: y + " Taban", cls: "r", get: p => p.y[y]?.s ?? null })),
  { key: "forecast", label: TARGET_YEAR + " Tahmini Taban", cls: "r hl", get: p => p.forecast?.rank ?? null },
  { key: "quota", label: "Kontenjan", cls: "r", get: p => quotaOf(p)?.value ?? null },
  { key: "act", label: "Karşılaştır", cls: "act" }
];

function fillSelect(id, values, allLabel) {
  const el = $(id), old = el.value;
  el.innerHTML = `<option value="">${allLabel}</option>` + values.map(v => `<option>${esc(v)}</option>`).join("");
  if (values.includes(old)) el.value = old;
}
const uniqueSorted = key => [...new Set(data.map(p => p[key]).filter(Boolean))].sort(trSort);

function atlasInit() {
  const counts = new Map();
  for (const p of data) {
    p.hay = fold(p.name); p.langKey = langOf(p.lang); p.fee = feeOf(p);
    counts.set(p.dept, (counts.get(p.dept) || 0) + 1);
  }
  atlas.depts = [...counts].map(([name, count]) => ({ name, key: fold(name), count })).sort((a, b) => collator.compare(a.name, b.name));
  atlas.byId = new Map(data.map(p => [p.id, p]));
  atlas.dept = null; atlas.auto = null;
  fillSelect("aType", uniqueSorted("typeLabel"), "Tümü");
  fillSelect("aCity", uniqueSorted("city"), "Tümü");
  fillSelect("aUni", uniqueSorted("uniType"), "Tümü");
  atlasUpdate();
}

/* ---- Aranabilir bölüm listesi (combobox) ---- */
function comboMatches() {
  const words = fold($("aName").value).split(/\s+/).filter(Boolean);
  const list = atlas.depts.filter(d => words.every(w => d.key.includes(w)));
  if (words.length) list.sort((a, b) => (b.key.startsWith(words[0]) - a.key.startsWith(words[0])) || collator.compare(a.name, b.name));
  return { list, shown: list.slice(0, COMBO_LIMIT) };
}
function comboOpen() {
  const { list, shown } = comboMatches();
  atlas.matches = shown; atlas.active = -1;
  $("aList").innerHTML = shown.map((d, i) => `<li role="option" id="aOpt${i}" data-i="${i}" aria-selected="false"><span>${esc(d.name)}</span><span class="num meta">${fmt(d.count)}</span></li>`).join("")
    + (list.length > shown.length ? `<li class="hint" role="presentation">${fmt(list.length - shown.length)} bölüm daha var. Aramayı daraltmak için yazmaya devam edin.</li>` : "")
    || '<li class="hint" role="presentation">Eşleşen bölüm yok. Yazdığınız metin bölüm adında aranır.</li>';
  $("aList").hidden = false;
  $("aName").setAttribute("aria-expanded", "true");
  $("aName").removeAttribute("aria-activedescendant");
}
function comboClose() {
  $("aList").hidden = true;
  $("aName").setAttribute("aria-expanded", "false");
  $("aName").removeAttribute("aria-activedescendant");
  atlas.active = -1;
}
function comboMove(i) {
  const opts = [...$("aList").querySelectorAll('[role="option"]')];
  if (!opts.length) return;
  atlas.active = Math.max(0, Math.min(opts.length - 1, i));
  opts.forEach((o, k) => o.setAttribute("aria-selected", String(k === atlas.active)));
  $("aName").setAttribute("aria-activedescendant", opts[atlas.active].id);
  opts[atlas.active].scrollIntoView({ block: "nearest" });
}
function comboPick(i) {
  const d = atlas.matches[i];
  if (!d) return;
  $("aName").value = d.name;
  atlas.dept = d.name;          // listeden seçilince tam bölüm eşleşmesi aranır
  $("aNameClear").hidden = false;
  comboClose();
  atlasUpdate();
}
const aName = $("aName");
aName.addEventListener("focus", comboOpen);
aName.addEventListener("click", () => { if ($("aList").hidden) comboOpen(); });
aName.addEventListener("input", () => { atlas.dept = null; $("aNameClear").hidden = !aName.value; comboOpen(); });
aName.addEventListener("keydown", e => {
  const open = !$("aList").hidden;
  if (e.key === "ArrowDown") { e.preventDefault(); if (!open) comboOpen(); comboMove(atlas.active + 1); }
  else if (e.key === "ArrowUp" && open) { e.preventDefault(); comboMove(atlas.active - 1); }
  else if (e.key === "Enter" && open && atlas.active >= 0) { e.preventDefault(); comboPick(atlas.active); }
  else if (e.key === "Escape" && open) { e.preventDefault(); comboClose(); }
  else if (e.key === "Tab") comboClose();
});
$("aList").addEventListener("mousedown", e => e.preventDefault());   // girdi odağını korur
$("aList").addEventListener("click", e => { const li = e.target.closest('li[role="option"]'); if (li) comboPick(Number(li.dataset.i)); });
aName.closest(".combo-box").addEventListener("focusout", e => { if (!e.currentTarget.contains(e.relatedTarget)) comboClose(); });
$("aNameClear").addEventListener("click", () => {
  aName.value = ""; atlas.dept = null; $("aNameClear").hidden = true;
  comboClose(); atlasUpdate(); aName.focus();
});

/* ---- Süzme, sıralama, tablo ---- */
function atlasFilter() {
  const words = fold(aName.value).split(/\s+/).filter(Boolean);
  const type = $("aType").value, lang = $("aLang").value, city = $("aCity").value, kind = $("aUni").value, fee = $("aFee").value;
  const lo = toNum($("aMin").value), hi = toNum($("aMax").value), ranged = lo != null || hi != null;
  if (lo != null && hi != null && lo > hi) return { rows: [], badRange: true };
  const rows = data.filter(p => {
    if (type && p.typeLabel !== type) return false;
    if (lang && p.langKey !== lang) return false;
    if (city && p.city !== city) return false;
    if (kind && p.uniType !== kind) return false;
    if (fee && p.fee !== fee) return false;
    if (atlas.dept) { if (p.dept !== atlas.dept) return false; }
    else if (words.length && !words.every(w => p.hay.includes(w))) return false;
    if (ranged) {
      const r = p.forecast?.rank;
      if (r == null || (lo != null && r < lo) || (hi != null && r > hi)) return false;
    }
    return true;
  });
  return { rows };
}

function atlasSort(rows) {
  const col = ATLAS_COLS.find(c => c.key === atlas.sort.k && c.get) || ATLAS_COLS.find(c => c.key === "forecast"), dir = atlas.sort.d;
  return rows.sort((a, b) => {
    const x = col.get(a), z = col.get(b);
    if (x == null || z == null) return (x == null) - (z == null);   // boş değerler her zaman sonda
    const c = typeof x === "number" ? x - z : collator.compare(String(x), String(z));
    return c ? c * dir : a.id - b.id;
  });
}

function atlasHead() {
  $("aHead").innerHTML = "<tr>" + ATLAS_COLS.map(c => {
    if (!c.get) return `<th scope="col" class="${c.cls || ""}">${esc(c.label)}</th>`;
    const on = atlas.sort.k === c.key;
    return `<th scope="col" class="${c.cls || ""}" ${on ? `aria-sort="${atlas.sort.d > 0 ? "ascending" : "descending"}"` : ""}><button type="button" data-sort="${c.key}">${esc(c.label)}${on ? (atlas.sort.d > 0 ? " ↑" : " ↓") : ""}</button></th>`;
  }).join("") + "</tr>";
}

/* Yıl hücresi.
   Kontenjan yok veya 0 ve taban yok: bölüm o yıl açılmamış, "—".
   Kontenjan var ama taban yok, ya da yerleşen kontenjandan az: "Dolmadı".
   Taban sırası varsa kontenjan verisi eksik olsa bile gösterilir; veri olan bir yıl silinmez. */
function yearCell(p, y) {
  const e = p.y[y], k = e?.k > 0 ? e.k : 0, s = e?.s ?? null, placed = e?.y ?? null;
  const unfilled = k > 0 && (s == null || (placed != null && placed < k));
  const badge = `<div><span class="badge" title="Kontenjan ${fmt(k)}${placed != null ? `, yerleşen ${fmt(placed)}` : ""}">Dolmadı</span></div>`;
  if (s != null) return fmt(s) + (unfilled ? badge : "");
  return k > 0 ? badge : DASH;
}

function addState(p) {
  if (results.some(x => x.p.id === p.id)) return { label: "Listeden çıkar", on: true };
  if (!p.forecast) return { label: "Tahmin yok", disabled: true, title: "Taban sıralaması verisi olmadığı için tahmin yapılamıyor" };
  if (results.length >= MAX_COMPARE) return { label: "+ Karşılaştır", disabled: true, title: "Liste dolu (en fazla 4)" };
  return { label: "+ Karşılaştır" };
}
function addButton(p) {
  const s = addState(p);
  return `<button type="button" class="small add ${s.on ? "on" : ""}" data-add="${p.id}" ${s.disabled ? "disabled" : ""} ${s.title ? `title="${esc(s.title)}"` : ""} aria-label="${s.on ? "Karşılaştırmadan çıkar" : "Karşılaştırmaya ekle"}: ${esc(p.name)}, ${esc(p.uni)}">${s.label}</button>`;
}
function refreshAddButtons() {
  if (!atlas.byId.size) return;
  document.querySelectorAll("#aRows [data-add]").forEach(btn => {
    const p = atlas.byId.get(Number(btn.dataset.add));
    if (!p) return;
    const s = addState(p);
    btn.textContent = s.label;
    btn.disabled = !!s.disabled;
    btn.classList.toggle("on", !!s.on);
    if (s.title) btn.title = s.title; else btn.removeAttribute("title");
  });
}

function atlasRow(p, n) {
  const f = p.forecast, q = quotaOf(p), lastYear = years.at(-1);
  return `<tr><td class="r num no">${fmt(n)}</td>
    <td><b>${esc(p.uni)}</b><div class="meta">${esc(p.faculty)}</div></td>
    <td><b>${esc(p.name)}</b><div class="meta">${esc(p.typeLabel)} · <span class="num">${esc(p.code || "-")}</span></div></td>
    <td>${esc(p.city)}</td>
    <td>${esc(p.uniType || "-")}<div class="meta">${esc(p.burs)}</div></td>
    <td>${esc(p.lang)}</td>
    ${ATLAS_YEARS.map(y => `<td class="r num">${yearCell(p, y)}</td>`).join("")}
    <td class="r num hl">${fmtD(f?.rank ?? null)}${f ? `<div class="meta">Güven: ${esc(f.confidence)}</div>` : ""}</td>
    <td class="r num">${q ? fmt(q.value) : DASH}${q && q.year !== lastYear ? `<div class="meta">${esc(q.year)}</div>` : ""}</td>
    <td class="act">${addButton(p)}</td></tr>`;
}

function atlasFoot() {
  const total = atlas.rows.length, shown = Math.min(atlas.shown, total), left = total - shown;
  $("aFoot").innerHTML = total
    ? `<span class="meta num">${fmt(shown)} / ${fmt(total)} program gösteriliyor</span>${left ? `<button type="button" data-atlas-more>Daha Fazla Göster (${fmt(Math.min(ATLAS_PAGE, left))})</button>` : ""}` : "";
}

// Filtre veya sıralama değişince listeyi baştan kurar.
function atlasUpdate() {
  const { rows, badRange } = atlasFilter();
  atlas.rows = atlasSort(rows);
  atlas.shown = ATLAS_PAGE;
  atlasHead();
  $("aRows").innerHTML = atlas.rows.slice(0, atlas.shown).map((p, i) => atlasRow(p, i + 1)).join("")
    || `<tr><td class="empty" colspan="${ATLAS_COLS.length}">Bu filtrelerle eşleşen program yok. Bir filtreyi gevşetmeyi deneyin.</td></tr>`;
  $("aCount").innerHTML = `<b>${fmt(atlas.rows.length)}</b> program bulundu`;
  const hints = [];
  if (badRange) hints.push("En az sıralama, en çok sıralamadan büyük olamaz.");
  const noForecast = atlas.rows.filter(p => !p.forecast).length;
  if (noForecast) hints.push(`${fmt(noForecast)} programda taban sıralaması verisi olmadığı için ${TARGET_YEAR} tahmini yapılamadı; bunlar listenin sonunda.`);
  if (toNum($("aMine").value) > 0 && !$("aType").value) hints.push("Sıralamam tek bir puan türünün sıralamasıdır. Doğru sonuç için Puan türü seçin.");
  else if (new Set(atlas.rows.map(p => p.type)).size > 1) hints.push("Farklı puan türlerinin sıralamaları birbiriyle karşılaştırılamaz; tek bir puan türü seçmek daha anlamlı olur.");
  $("aHint").textContent = hints.join(" ");
  atlasFoot();
}

function atlasMore() {
  const from = atlas.shown;
  atlas.shown += ATLAS_PAGE;
  $("aRows").insertAdjacentHTML("beforeend", atlas.rows.slice(from, atlas.shown).map((p, i) => atlasRow(p, from + i + 1)).join(""));
  atlasFoot();
  document.querySelector("[data-atlas-more]")?.focus({ preventScroll: true });
}

/* "Sıralamam": yazılınca ±%25 aralığı min/max kutularına yazılır, sonra elle değiştirilebilir. */
function syncMine() {
  const mine = toNum($("aMine").value), minEl = $("aMin"), maxEl = $("aMax"), auto = atlas.auto;
  if (mine > 0) {
    const lo = Math.max(1, Math.round(mine * (1 - RANGE_PCT))), hi = Math.round(mine * (1 + RANGE_PCT));
    minEl.value = fmt(lo); maxEl.value = fmt(hi);
    atlas.auto = { lo, hi };
    $("aRangeNote").textContent = `Sıralamanıza göre ±%${RANGE_PCT * 100} aralık dolduruldu (${fmt(lo)} – ${fmt(hi)}). Kutuları değiştirerek ince ayar yapabilirsiniz.`;
  } else {
    if (auto && toNum(minEl.value) === auto.lo) minEl.value = "";
    if (auto && toNum(maxEl.value) === auto.hi) maxEl.value = "";
    atlas.auto = null;
    $("aRangeNote").textContent = "";
  }
}

function atlasReset() {
  for (const id of ["aName", "aType", "aLang", "aCity", "aUni", "aFee", "aMine", "aMin", "aMax"]) $(id).value = "";
  atlas.dept = null; atlas.auto = null;
  $("aNameClear").hidden = true;
  $("aRangeNote").textContent = "";
  comboClose();
  atlasUpdate();
}

/* ---- Hızlı karşılaştırma: tablodan sihirbazın karşılaştırma listesine (results) ekler ---- */
const bandOf = ratio => ratio < LIMIT.reach ? "Zor" : ratio < 1 ? "Hedef" : ratio < LIMIT.safe ? "Dengeli" : "Güvenli";
// Sıralamam kutusu, seçili puan türü için geçerlidir. Başka türlerde sihirbazda girilen sıralama kullanılır.
function rankFor(p) {
  const mine = toNum($("aMine").value);
  if (mine > 0 && $("aType").value === p.typeLabel) return mine;
  return pick.ranks[p.type] > 0 ? pick.ranks[p.type] : null;
}

function trayRender(msg) {
  const tray = $("aTray"), n = results.length;
  tray.hidden = mode !== "atlas" || !(n || msg);
  document.body.classList.toggle("has-tray", !tray.hidden);
  tray.innerHTML = `<span class="num">Karşılaştırma listesi: ${n} / ${MAX_COMPARE}</span>`
    + (msg ? `<span class="tray-msg" role="alert">${esc(msg)}</span>` : "")
    + (n ? '<button type="button" class="primary" data-action="gocompare">Karşılaştırmaya git</button><button type="button" data-action="clearlist">Listeyi temizle</button>' : "");
}

function resultsChanged() {
  stopAnalysis();
  resultsVersion++;
  resultNote = `${results.length} program karşılaştırılıyor. Sihirbazın önerileri ve tablodan eklediğiniz programlar birlikte gösterilir.`;
  trayRender();
  refreshAddButtons();
}

function toggleCompare(p) {
  const i = results.findIndex(x => x.p.id === p.id);
  if (i >= 0) { results.splice(i, 1); return resultsChanged(); }
  if (!p.forecast) return trayRender("Bu programda taban sıralaması verisi olmadığı için tahmin yapılamıyor.");
  if (results.length >= MAX_COMPARE) return trayRender(`Karşılaştırma listesi dolu (en fazla ${MAX_COMPARE}). Önce bir programı listeden çıkarın.`);
  const mine = rankFor(p);
  if (!mine) return trayRender(`Eklemek için ${p.typeLabel || "puan türü"} sıralamanız gerekli. Puan türü filtresinden ${p.typeLabel || "türü"} seçip Sıralamam kutusuna yazın.`);
  const ratio = p.forecast.rank / mine;
  results.push({ p, predicted: p.forecast.rank, forecast: p.forecast, mine, ratio, band: bandOf(ratio) });
  resultsChanged();
}

function removeResult(i) {
  results.splice(i, 1);
  resultsChanged();
  if (!results.length) step = 2;
  render();
}

function goCompare() {
  step = 3;
  location.hash = "wizard";
  render();
  window.scrollTo(0, 0);
}

document.addEventListener("click", e => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.tab) location.hash = d.tab;
  else if (d.sort) {
    atlas.sort = atlas.sort.k === d.sort ? { k: d.sort, d: -atlas.sort.d } : { k: d.sort, d: 1 };
    atlasUpdate();
    document.querySelector(`[data-sort="${d.sort}"]`)?.focus({ preventScroll: true });
  } else if (d.atlasMore !== undefined) atlasMore();
  else if (d.atlasReset !== undefined) atlasReset();
  else if (d.add !== undefined) { const p = atlas.byId.get(Number(d.add)); if (p) toggleCompare(p); }
  else if (d.action === "gocompare") goCompare();
  else if (d.action === "clearlist") { results = []; resultsChanged(); }
  else if (d.action === "remove") removeResult(Number(d.i));
});
// Her tuşta binlerce kaydı süzmemek için yazı alanları kısa bir gecikmeyle işlenir.
$("atlas").addEventListener("input", e => {
  if (e.target.tagName !== "INPUT") return;
  const id = e.target.id;
  clearTimeout(atlas.timer);
  atlas.timer = setTimeout(() => { if (id === "aMine") syncMine(); atlasUpdate(); }, 150);
});
$("atlas").addEventListener("change", e => { if (e.target.tagName === "SELECT") atlasUpdate(); });

/* Sekmeler: adres çubuğundaki #wizard veya #atlas ile de açılabilir. Sihirbaz gizlenince bozulmaz; sürmekte olan analiz arka planda biter. */
function syncWizard() {
  if (!data.length) return;
  if (step === 3 && !results.length) { step = 2; render(); }
  else if (step === 3 && renderedVersion !== resultsVersion) render();   // atlas sekmesinde liste değiştiyse yenile
}
function applyMode() {
  mode = location.hash === "#atlas" ? "atlas" : "wizard";
  $("wizard").hidden = mode !== "wizard";
  $("atlas").hidden = mode !== "atlas";
  for (const [id, m] of [["tabWizard", "wizard"], ["tabAtlas", "atlas"]]) {
    if (m === mode) $(id).setAttribute("aria-current", "page"); else $(id).removeAttribute("aria-current");
  }
  if (mode === "wizard") syncWizard(); else refreshAddButtons();
  trayRender();
}
window.addEventListener("hashchange", applyMode);
applyMode();

/* Veri: sayfayla aynı dizindeki universiteler.json */
async function loadData() {
  const notice = $("notice");
  notice.hidden = false;
  notice.textContent = "Program verileri yükleniyor…";
  try {
    const res = await fetch(DATA_URL);
    if (!res.ok) throw new Error("HTTP " + res.status);
    load(await res.json());
  } catch (err) {
    console.error("Veri yüklenemedi:", err);
    notice.innerHTML = '<strong>Program verileri yüklenemedi.</strong> Sayfayı yenileyin veya <button type="button" class="small" data-action="reload">tekrar deneyin</button>.';
  }
}
loadData();
})();
