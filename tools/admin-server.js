#!/usr/bin/env node
// ============================================================
// Drive Deals — Local Admin Server
// Provides a web UI to add/edit/delete items & banner entries:
//   1. Saves uploaded image to assets/<category>/ or banner/assets/
//   2. Updates source.xlsx or banner/source.xlsx
//   3. Automatically rebuilds data.json or banner/data.json
//
// Usage: npm run admin (or node tools/admin-server.js)
// ============================================================

"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const XLSX = require("xlsx");
const {
  convertWorkbook,
  convertCategorySheet,
  isMultiCategoryWorkbook,
} = require("./excel-to-json");

const ROOT = path.join(__dirname, "..");
const SOURCE_XLSX = path.join(ROOT, "source.xlsx");
const DATA_JSON = path.join(ROOT, "data.json");
const BANNER_XLSX = path.join(ROOT, "banner", "source.xlsx");
const BANNER_JSON = path.join(ROOT, "banner", "data.json");
const ADMIN_HTML = path.join(__dirname, "admin.html");

// Site assets use a ?v=<version> query so a fresh deploy bypasses the
// GitHub Pages CDN cache (max-age=600). The publish button bumps it for us.
const CACHE_VERSION_FILES = ["index.html", "item.html", "script.js", "item.js"];
const CACHE_VERSION_RE = /(\?v=)\d+/g;

const PORT = Number(process.env.ADMIN_PORT || 3002);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("حجم الملف أو البيانات أكبر من المسموح (25 ميجا)."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error("بيانات JSON غير صالحة."));
      }
    });
    req.on("error", reject);
  });
}

function sanitizeImageName(name) {
  const base = path.basename(String(name || "").trim());
  if (!base || base === "." || base === "..") return "";
  return base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

// The Admin UI converts .ico/.png/.webp uploads to JPEG in the browser before
// sending them. Keep the on-disk extension consistent with the bytes even if
// the name field was edited by hand after the conversion.
function normalizeImageName(imageName, imageBase64) {
  const name = sanitizeImageName(imageName);
  if (/\.(ico|png|webp)$/i.test(name) && /^data:image\/jpeg[;,]/i.test(String(imageBase64 || ""))) {
    return name.replace(/\.(ico|png|webp)$/i, ".jpg");
  }
  return name;
}

function decodeBase64DataUrl(dataUrl) {
  const str = String(dataUrl || "");
  const match = str.match(/^data:[^;]+;base64,(.+)$/);
  const b64 = match ? match[1] : str;
  return Buffer.from(b64, "base64");
}

function getColumnIndices(headerRow) {
  const normalize = (c) =>
    String(c == null ? "" : c)
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "");
  const header = (headerRow || []).map(normalize);
  return {
    titleIdx: header.indexOf("title"),
    imgIdx: header.indexOf("image"),
    sizeIdx: header.indexOf("sizegb"),
  };
}

function rebuildLibraryJson(workbook) {
  if (!isMultiCategoryWorkbook(workbook)) {
    throw new Error("ملف source.xlsx لا يحتوي على شيت categories.");
  }
  const result = convertWorkbook(workbook, { sort: true });
  if (result.categories.length === 0) {
    throw new Error("لم يتم العثور على أقسام صالحة في source.xlsx.");
  }
  const outputJson = { categories: result.categories };
  fs.writeFileSync(DATA_JSON, JSON.stringify(outputJson, null, 2) + "\n");
  const total = result.categories.reduce((n, c) => n + c.items.length, 0);
  return {
    categoriesCount: result.categories.length,
    totalItems: total,
    warnings: result.warnings,
  };
}

function rebuildBannerJson(workbook) {
  const sheetName = workbook.SheetNames.includes("banner")
    ? "banner"
    : workbook.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
    header: 1,
    defval: null,
  });
  const parsed = convertCategorySheet(rows);
  const outputJson = {
    items: parsed.items.map((it) => ({
      title: it.title,
      image: it.image,
      sizeGB: it.sizeGB,
    })),
  };
  fs.writeFileSync(BANNER_JSON, JSON.stringify(outputJson, null, 2) + "\n");
  return {
    totalItems: outputJson.items.length,
    warnings: parsed.warnings,
  };
}

function getDetailsFilePath(categoryId) {
  return path.join(ROOT, "details", `${categoryId}.json`);
}

function loadDetailsMap(categoryId) {
  const filePath = getDetailsFilePath(categoryId);
  if (!fs.existsSync(filePath)) {
    return {
      _meta: { version: 1, collection: categoryId, method: "manual-admin" },
      items: {},
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed.items || typeof parsed.items !== "object") parsed.items = {};
    return parsed;
  } catch (err) {
    return {
      _meta: { version: 1, collection: categoryId, method: "manual-admin" },
      items: {},
    };
  }
}

function extractYearFromDetailsOrTitle(det, title) {
  if (det) {
    for (const val of [det.releaseDate, det.year]) {
      if (val) {
        const m = String(val).match(/\b(19\d\d|20\d\d)\b/);
        if (m) return parseInt(m[1], 10);
      }
    }
  }
  const m = String(title || "").match(/\b(19\d\d|20\d\d)\b/);
  return m ? parseInt(m[1], 10) : null;
}

function splitListField(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  if (typeof val === "string") {
    return val
      .split(/[,،\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function buildCleanDetailsEntry(categoryId, title, year, detailsInput, existingEntry) {
  const d = detailsInput && typeof detailsInput === "object" ? detailsInput : {};
  const releaseDate = String(d.releaseDate || year || "").trim();
  const hasAnyManual =
    Boolean(releaseDate) ||
    Boolean(String(d.summaryAr || "").trim()) ||
    Boolean(String(d.developer || "").trim()) ||
    Boolean(String(d.publisher || "").trim()) ||
    Boolean(String(d.director || "").trim()) ||
    Boolean(String(d.rating || "").trim()) ||
    Boolean(String(d.duration || "").trim()) ||
    Boolean(String(d.seasons || "").trim()) ||
    Boolean(String(d.episodes || "").trim()) ||
    splitListField(d.genres).length > 0 ||
    splitListField(d.platforms).length > 0 ||
    splitListField(d.modes).length > 0 ||
    splitListField(d.cast).length > 0 ||
    (d.requirements && (d.requirements.minimum || d.requirements.recommended));

  if (!hasAnyManual && !existingEntry) return null;

  const entry = Object.assign({}, existingEntry || {}, {
    title,
    type: categoryId === "games" ? "game" : categoryId.includes("series") ? "series" : "film",
  });

  if (releaseDate) entry.releaseDate = releaseDate;
  else if (d.releaseDate === "" && !year) delete entry.releaseDate;

  const setText = (key, val) => {
    const s = String(val == null ? "" : val).trim();
    if (s) entry[key] = s;
    else if (val !== undefined) delete entry[key];
  };
  const setList = (key, val) => {
    if (val === undefined) return;
    const arr = splitListField(val);
    if (arr.length) entry[key] = arr;
    else delete entry[key];
  };

  setText("summaryAr", d.summaryAr);
  setText("developer", d.developer);
  setText("publisher", d.publisher);
  setText("director", d.director);
  setText("rating", d.rating);
  setText("duration", d.duration);
  setText("seasons", d.seasons);
  setText("episodes", d.episodes);
  setList("genres", d.genres);
  setList("platforms", d.platforms);
  setList("modes", d.modes);
  setList("cast", d.cast);

  if (d.requirements && typeof d.requirements === "object") {
    const cleanTier = (tier) => {
      if (!tier || typeof tier !== "object") return null;
      const out = {};
      for (const k of ["os", "cpu", "ram", "gpu", "storage"]) {
        const v = String(tier[k] || "").trim();
        if (v) out[k] = v;
      }
      return Object.keys(out).length ? out : null;
    };
    const min = cleanTier(d.requirements.minimum);
    const rec = cleanTier(d.requirements.recommended);
    if (min || rec) {
      entry.requirements = {};
      if (min) entry.requirements.minimum = min;
      if (rec) entry.requirements.recommended = rec;
    } else {
      delete entry.requirements;
    }
  }

  return entry;
}

function saveDetailsEntry(categoryId, imageName, title, year, detailsInput, oldImageName) {
  const doc = loadDetailsMap(categoryId);
  const newKey = `${categoryId}/${imageName}`;
  const oldKey = oldImageName ? `${categoryId}/${oldImageName}` : null;
  const existing = (oldKey && doc.items[oldKey]) || doc.items[newKey] || null;

  const entry = buildCleanDetailsEntry(categoryId, title, year, detailsInput, existing);
  if (oldKey && oldKey !== newKey && doc.items[oldKey]) {
    delete doc.items[oldKey];
  }
  if (entry) {
    doc.items[newKey] = entry;
    fs.mkdirSync(path.dirname(getDetailsFilePath(categoryId)), { recursive: true });
    fs.writeFileSync(getDetailsFilePath(categoryId), JSON.stringify(doc, null, 2) + "\n");
  } else if (oldKey && doc.items[oldKey] === undefined) {
    fs.writeFileSync(getDetailsFilePath(categoryId), JSON.stringify(doc, null, 2) + "\n");
  }
}

function deleteDetailsEntry(categoryId, imageName) {
  const filePath = getDetailsFilePath(categoryId);
  if (!fs.existsSync(filePath)) return;
  const doc = loadDetailsMap(categoryId);
  const key = `${categoryId}/${imageName}`;
  if (doc.items[key]) {
    delete doc.items[key];
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + "\n");
  }
}

function loadAllData() {
  const wb = XLSX.readFile(SOURCE_XLSX);
  const catRows = XLSX.utils.sheet_to_json(wb.Sheets["categories"], {
    header: 1,
    defval: null,
  });
  const categories = [];
  for (let r = 1; r < catRows.length; r++) {
    const row = catRows[r];
    if (!row || !row[0]) continue;
    const id = String(row[0]).trim();
    const name = String(row[1] || id).trim();
    const sheet = wb.Sheets[id];
    const detailsDoc = loadDetailsMap(id);
    const items = [];
    if (sheet) {
      const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });
      const { titleIdx, imgIdx, sizeIdx } = getColumnIndices(rows[0]);
      if (titleIdx !== -1 && imgIdx !== -1 && sizeIdx !== -1) {
        for (let i = 1; i < rows.length; i++) {
          const itemRow = rows[i];
          if (!itemRow || itemRow.every((c) => c == null || String(c).trim() === "")) {
            continue;
          }
          const image = String(itemRow[imgIdx] || "").trim();
          const title = String(itemRow[titleIdx] || image).trim();
          const sizeGB = Number(itemRow[sizeIdx]);
          if (!image) continue;
          const imgPath = path.join(ROOT, "assets", id, image);
          const det = detailsDoc.items[`${id}/${image}`] || null;
          const year = extractYearFromDetailsOrTitle(det, title);
          items.push({
            rowIndex: i,
            title,
            image,
            sizeGB: Number.isFinite(sizeGB) ? sizeGB : 0,
            hasImage: fs.existsSync(imgPath),
            year,
            details: det,
          });
        }
      }
    }
    categories.push({ id, name, items });
  }

  let bannerItems = [];
  if (fs.existsSync(BANNER_XLSX)) {
    const bwb = XLSX.readFile(BANNER_XLSX);
    const sheetName = bwb.SheetNames.includes("banner")
      ? "banner"
      : bwb.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json(bwb.Sheets[sheetName], {
      header: 1,
      defval: null,
    });
    const { titleIdx, imgIdx, sizeIdx } = getColumnIndices(rows[0]);
    if (titleIdx !== -1 && imgIdx !== -1 && sizeIdx !== -1) {
      for (let i = 1; i < rows.length; i++) {
        const itemRow = rows[i];
        if (!itemRow || itemRow.every((c) => c == null || String(c).trim() === "")) {
          continue;
        }
        const image = String(itemRow[imgIdx] || "").trim();
        const title = String(itemRow[titleIdx] || image).trim();
        const sizeGB = Number(itemRow[sizeIdx]);
        if (!image) continue;
        const imgPath = path.join(ROOT, "banner", "assets", image);
        bannerItems.push({
          rowIndex: i,
          title,
          image,
          sizeGB: Number.isFinite(sizeGB) ? sizeGB : 0,
          hasImage: fs.existsSync(imgPath),
        });
      }
    }
  }

  return { categories, bannerItems };
}

function saveImageFile(target, categoryId, imageName, imageBase64) {
  const dir =
    target === "banner"
      ? path.join(ROOT, "banner", "assets")
      : path.join(ROOT, "assets", categoryId);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, imageName);
  const buf = decodeBase64DataUrl(imageBase64);
  if (!buf.length) {
    throw new Error("ملف الصورة فارغ أو غير صالح.");
  }
  fs.writeFileSync(dest, buf);
  return dest;
}

async function handleAddItem(req, res) {
  const body = await readJsonBody(req);
  const target = body.target === "banner" ? "banner" : "library";
  const categoryId = String(body.categoryId || "").trim();
  const title = String(body.title || "").trim();
  const sizeGB = Number(body.sizeGB);
  const imageName = normalizeImageName(body.imageName, body.imageBase64);
  const imageBase64 = body.imageBase64;
  const allowOverwrite = Boolean(body.overwrite);

  if (!title) return sendJson(res, 400, { error: "اكتب اسم العنصر أو اللعبة." });
  if (!Number.isFinite(sizeGB) || sizeGB < 0) {
    return sendJson(res, 400, { error: "الحجم بالجيجابايت لازم يكون رقم صحيح." });
  }
  if (!imageName) {
    return sendJson(res, 400, { error: "اسم ملف الصورة مطلوب." });
  }
  if (target === "library" && !categoryId) {
    return sendJson(res, 400, { error: "اختر القسم المناسب." });
  }

  const xlsxPath = target === "banner" ? BANNER_XLSX : SOURCE_XLSX;
  const wb = XLSX.readFile(xlsxPath);
  const sheetName =
    target === "banner"
      ? wb.SheetNames.includes("banner")
        ? "banner"
        : wb.SheetNames[0]
      : categoryId;

  if (!wb.Sheets[sheetName]) {
    return sendJson(res, 400, { error: `الشيت "${sheetName}" غير موجود في ملف الإكسيل.` });
  }

  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
    header: 1,
    defval: null,
  });
  const { titleIdx, imgIdx, sizeIdx } = getColumnIndices(rows[0]);
  if (titleIdx === -1 || imgIdx === -1 || sizeIdx === -1) {
    return sendJson(res, 500, { error: "أعمدة الشيت غير مطابقة (title | image | sizeGB)." });
  }

  const lowerImg = imageName.toLowerCase();
  const existingIdx = rows.findIndex(
    (r, idx) => idx > 0 && r && String(r[imgIdx] || "").trim().toLowerCase() === lowerImg
  );

  if (existingIdx !== -1 && !allowOverwrite) {
    return sendJson(res, 409, {
      error: `في عنصر تاني بنفس اسم الصورة "${imageName}". غير اسم الصورة أو فعّل الاستبدال.`,
    });
  }

  if (imageBase64) {
    saveImageFile(target, categoryId, imageName, imageBase64);
  }

  const newRow = [];
  newRow[titleIdx] = title;
  newRow[imgIdx] = imageName;
  newRow[sizeIdx] = sizeGB;

  if (existingIdx !== -1) {
    rows[existingIdx] = newRow;
  } else {
    rows.push(newRow);
  }

  wb.Sheets[sheetName] = XLSX.utils.aoa_to_sheet(rows);
  XLSX.writeFile(wb, xlsxPath);

  if (target === "library") {
    saveDetailsEntry(categoryId, imageName, title, body.year, body.details, null);
  }

  const rebuildInfo =
    target === "banner" ? rebuildBannerJson(wb) : rebuildLibraryJson(wb);

  return sendJson(res, 200, {
    ok: true,
    message:
      target === "banner"
        ? `تمت إضافة "${title}" للبانر وتحديث banner/data.json بنجاح.`
        : `تمت إضافة "${title}" لقسم ${categoryId} وتحديث data.json بنجاح.`,
    rebuildInfo,
  });
}

async function handleUpdateItem(req, res) {
  const body = await readJsonBody(req);
  const target = body.target === "banner" ? "banner" : "library";
  const categoryId = String(body.categoryId || "").trim();
  const originalImage = String(body.originalImage || "").trim();
  const title = String(body.title || "").trim();
  const sizeGB = Number(body.sizeGB);
  const imageName = normalizeImageName(body.imageName || originalImage, body.imageBase64);
  const imageBase64 = body.imageBase64;

  if (!originalImage) return sendJson(res, 400, { error: "اسم الصورة الأصلي مطلوب." });
  if (!title) return sendJson(res, 400, { error: "الاسم مطلوب." });
  if (!Number.isFinite(sizeGB) || sizeGB < 0) {
    return sendJson(res, 400, { error: "الحجم لازم يكون رقم صحيح." });
  }

  const xlsxPath = target === "banner" ? BANNER_XLSX : SOURCE_XLSX;
  const wb = XLSX.readFile(xlsxPath);
  const sheetName =
    target === "banner"
      ? wb.SheetNames.includes("banner")
        ? "banner"
        : wb.SheetNames[0]
      : categoryId;

  const ws = wb.Sheets[sheetName];
  if (!ws) return sendJson(res, 404, { error: "القسم غير موجود." });

  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  const { titleIdx, imgIdx, sizeIdx } = getColumnIndices(rows[0]);
  const targetIdx = rows.findIndex(
    (r, idx) =>
      idx > 0 &&
      r &&
      String(r[imgIdx] || "").trim().toLowerCase() === originalImage.toLowerCase()
  );
  if (targetIdx === -1) {
    return sendJson(res, 404, { error: "العنصر غير موجود في ملف الإكسيل." });
  }

  const assetDir =
    target === "banner"
      ? path.join(ROOT, "banner", "assets")
      : path.join(ROOT, "assets", categoryId);

  if (imageBase64) {
    saveImageFile(target, categoryId, imageName, imageBase64);
    if (imageName.toLowerCase() !== originalImage.toLowerCase()) {
      const oldPath = path.join(assetDir, originalImage);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }
  } else if (imageName !== originalImage) {
    const oldPath = path.join(assetDir, originalImage);
    const newPath = path.join(assetDir, imageName);
    if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
      fs.renameSync(oldPath, newPath);
    }
  }

  rows[targetIdx][titleIdx] = title;
  rows[targetIdx][imgIdx] = imageName;
  rows[targetIdx][sizeIdx] = sizeGB;

  wb.Sheets[sheetName] = XLSX.utils.aoa_to_sheet(rows);
  XLSX.writeFile(wb, xlsxPath);

  if (target === "library") {
    saveDetailsEntry(categoryId, imageName, title, body.year, body.details, originalImage);
  }

  const rebuildInfo =
    target === "banner" ? rebuildBannerJson(wb) : rebuildLibraryJson(wb);

  return sendJson(res, 200, {
    ok: true,
    message: `تم تعديل "${title}" وتحديث البيانات بنجاح.`,
    rebuildInfo,
  });
}

async function handleDeleteItem(req, res) {
  const body = await readJsonBody(req);
  const target = body.target === "banner" ? "banner" : "library";
  const categoryId = String(body.categoryId || "").trim();
  const image = String(body.image || "").trim();
  const deleteImageFile = Boolean(body.deleteImageFile);

  if (!image) return sendJson(res, 400, { error: "اسم الصورة مطلوب للحذف." });

  const xlsxPath = target === "banner" ? BANNER_XLSX : SOURCE_XLSX;
  const wb = XLSX.readFile(xlsxPath);
  const sheetName =
    target === "banner"
      ? wb.SheetNames.includes("banner")
        ? "banner"
        : wb.SheetNames[0]
      : categoryId;

  const ws = wb.Sheets[sheetName];
  if (!ws) return sendJson(res, 404, { error: "القسم غير موجود." });

  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  const { imgIdx } = getColumnIndices(rows[0]);
  const filtered = rows.filter(
    (r, idx) =>
      idx === 0 ||
      !r ||
      String(r[imgIdx] || "").trim().toLowerCase() !== image.toLowerCase()
  );

  if (filtered.length === rows.length) {
    return sendJson(res, 404, { error: "العنصر غير موجود." });
  }

  wb.Sheets[sheetName] = XLSX.utils.aoa_to_sheet(filtered);
  XLSX.writeFile(wb, xlsxPath);

  if (deleteImageFile) {
    const imgPath =
      target === "banner"
        ? path.join(ROOT, "banner", "assets", image)
        : path.join(ROOT, "assets", categoryId, image);
    if (fs.existsSync(imgPath)) {
      fs.unlinkSync(imgPath);
    }
  }

  if (target === "library") {
    deleteDetailsEntry(categoryId, image);
  }

  const rebuildInfo =
    target === "banner" ? rebuildBannerJson(wb) : rebuildLibraryJson(wb);

  return sendJson(res, 200, {
    ok: true,
    message: `تم حذف العنصر "${image}" وتحديث البيانات بنجاح.`,
    rebuildInfo,
  });
}

async function handleBulkAddItems(req, res) {
  const body = await readJsonBody(req, 150 * 1024 * 1024);
  const target = body.target === "banner" ? "banner" : "library";
  const categoryId = String(body.categoryId || "").trim();
  const allowOverwrite = Boolean(body.overwrite);
  const items = Array.isArray(body.items) ? body.items : [];

  if (!items.length) {
    return sendJson(res, 400, { error: "أضف عنصر واحد على الأقل." });
  }
  if (target === "library" && !categoryId) {
    return sendJson(res, 400, { error: "اختر القسم المناسب." });
  }

  const xlsxPath = target === "banner" ? BANNER_XLSX : SOURCE_XLSX;
  const wb = XLSX.readFile(xlsxPath);
  const sheetName =
    target === "banner"
      ? wb.SheetNames.includes("banner")
        ? "banner"
        : wb.SheetNames[0]
      : categoryId;

  if (!wb.Sheets[sheetName]) {
    return sendJson(res, 400, { error: `الشيت "${sheetName}" غير موجود في ملف الإكسيل.` });
  }

  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
    header: 1,
    defval: null,
  });
  const { titleIdx, imgIdx, sizeIdx } = getColumnIndices(rows[0]);
  if (titleIdx === -1 || imgIdx === -1 || sizeIdx === -1) {
    return sendJson(res, 500, { error: "أعمدة الشيت غير مطابقة (title | image | sizeGB)." });
  }

  let added = 0;
  let updated = 0;
  const skipped = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const title = String(it.title || "").trim();
    const sizeGB = Number(it.sizeGB);
    const imageName = normalizeImageName(it.imageName, it.imageBase64);
    if (!title || !imageName || !Number.isFinite(sizeGB) || sizeGB < 0) {
      skipped.push(title || imageName || `عنصر #${i + 1}`);
      continue;
    }

    const lowerImg = imageName.toLowerCase();
    const existingIdx = rows.findIndex(
      (r, idx) => idx > 0 && r && String(r[imgIdx] || "").trim().toLowerCase() === lowerImg
    );

    if (existingIdx !== -1 && !allowOverwrite) {
      skipped.push(`${title} (موجود مسبقاً)`);
      continue;
    }

    if (it.imageBase64) {
      saveImageFile(target, categoryId, imageName, it.imageBase64);
    }

    const newRow = [];
    newRow[titleIdx] = title;
    newRow[imgIdx] = imageName;
    newRow[sizeIdx] = sizeGB;

    if (existingIdx !== -1) {
      rows[existingIdx] = newRow;
      updated++;
    } else {
      rows.push(newRow);
      added++;
    }

    if (target === "library") {
      saveDetailsEntry(categoryId, imageName, title, it.year, it.details, null);
    }
  }

  if (added === 0 && updated === 0) {
    return sendJson(res, 400, {
      error: `لم يتم إضافة أي عنصر. العناصر المتجاهلة: ${skipped.join("، ")}`,
    });
  }

  wb.Sheets[sheetName] = XLSX.utils.aoa_to_sheet(rows);
  XLSX.writeFile(wb, xlsxPath);

  const rebuildInfo =
    target === "banner" ? rebuildBannerJson(wb) : rebuildLibraryJson(wb);

  const skippedNote = skipped.length ? ` (تم تجاهل ${skipped.length}: ${skipped.slice(0, 3).join("، ")})` : "";
  return sendJson(res, 200, {
    ok: true,
    added,
    updated,
    skipped,
    message: `تمت إضافة ${added} وتحديث ${updated} عنصر بنجاح${skippedNote}.`,
    rebuildInfo,
  });
}

function runGit(args) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message || "").trim();
        reject(new Error(msg || `git ${args[0]} failed`));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function getGitStatus() {
  const [{ stdout: branch }, { stdout: statusOut }] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(["status", "--porcelain"]),
  ]);
  const files = statusOut
    ? statusOut.split(/\r?\n/).filter(Boolean)
    : [];
  return {
    branch: branch || "main",
    hasChanges: files.length > 0,
    changedCount: files.length,
    files,
  };
}

function bumpCacheVersion() {
  const version = String(Date.now());
  const changed = [];
  for (const rel of CACHE_VERSION_FILES) {
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, "utf8");
    const after = before.replace(CACHE_VERSION_RE, `$1${version}`);
    if (after !== before) {
      fs.writeFileSync(file, after);
      changed.push(rel);
    }
  }
  return changed;
}

async function publishToGitHub(commitMessage) {
  const status = await getGitStatus();
  if (!status.hasChanges) {
    return { ok: true, pushed: false, message: "لا توجد تغييرات جديدة للرفع على GitHub." };
  }

  // Give every published asset a new URL so the CDN cannot serve a stale copy.
  bumpCacheVersion();
  const finalStatus = await getGitStatus();

  await runGit(["add", "-A"]);
  const msg = String(commitMessage || "").trim() || "Update Drive Deals content via Admin UI";
  await runGit(["commit", "-m", msg]);
  await runGit(["push", "origin", status.branch]);
  return {
    ok: true,
    pushed: true,
    branch: status.branch,
    changedCount: finalStatus.changedCount,
    message: `تم رفع ${finalStatus.changedCount} تغيير/ملف على GitHub (${status.branch}) بنجاح!`,
  };
}

function serveStaticFile(reqPath, res) {
  const safePath = decodeURIComponent(reqPath.split("?")[0]);
  const rel = safePath === "/" ? "tools/admin.html" : safePath.replace(/^\/+/, "");
  const fullPath = path.resolve(ROOT, rel);

  if (!fullPath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=60",
  });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/") {
      const html = fs.readFileSync(ADMIN_HTML, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && urlPath === "/api/data") {
      return sendJson(res, 200, loadAllData());
    }

    if (req.method === "POST" && urlPath === "/api/items") {
      return await handleAddItem(req, res);
    }

    if (req.method === "POST" && urlPath === "/api/items/bulk") {
      return await handleBulkAddItems(req, res);
    }

    if (req.method === "PUT" && urlPath === "/api/items") {
      return await handleUpdateItem(req, res);
    }

    if (req.method === "DELETE" && urlPath === "/api/items") {
      return await handleDeleteItem(req, res);
    }

    if (req.method === "POST" && urlPath === "/api/rebuild") {
      const wb = XLSX.readFile(SOURCE_XLSX);
      const lib = rebuildLibraryJson(wb);
      let banner = null;
      if (fs.existsSync(BANNER_XLSX)) {
        banner = rebuildBannerJson(XLSX.readFile(BANNER_XLSX));
      }
      return sendJson(res, 200, {
        ok: true,
        message: "تم إعادة بناء ملفات JSON بنجاح.",
        lib,
        banner,
      });
    }

    if (req.method === "GET" && urlPath === "/api/git-status") {
      return sendJson(res, 200, await getGitStatus());
    }

    if (req.method === "POST" && urlPath === "/api/git-publish") {
      const body = await readJsonBody(req);
      const result = await publishToGitHub(body.message);
      return sendJson(res, 200, result);
    }

    if (req.method === "GET") {
      return serveStaticFile(req.url, res);
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    console.error("[admin-server]", err);
    sendJson(res, 500, { error: err.message || "حدث خطأ غير متوقع." });
  }
});

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`\n🚗 Drive Deals Admin UI running at: http://localhost:${PORT}`);
    console.log(`🌐 Preview main site at:          http://localhost:${PORT}/index.html\n`);
  });
}

module.exports = {
  server,
  loadAllData,
  rebuildLibraryJson,
  rebuildBannerJson,
  bumpCacheVersion,
};
