'use strict';
/*
 * نظام إدارة المستخلصات والإنتاجية — خادم VPS
 * Node.js + Express, تخزين ملفات JSON ذري (بدون قاعدة بيانات خارجية)
 * المصادقة: JWT + bcrypt، والصلاحيات تُفرض على مستوى الخادم.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// تحميل ملف .env إن وجد (بدون مكتبات خارجية) — متغيرات البيئة الفعلية لها الأولوية
(function loadEnv(){
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return;
  fs.readFileSync(envFile, 'utf8').split('\n').forEach(line => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined && m[2] !== '') {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  });
})();

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const PRICEDB_DIR = path.join(DATA_DIR, 'pricedb');
const CONTRACTORS_DIR = path.join(DATA_DIR, 'contractors');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const COMPANIES_FILE = path.join(DATA_DIR, 'companies.json');
const INTEGRATIONS_FILE = path.join(DATA_DIR, 'integrations.json');
const WHATSAPP_FILE = path.join(DATA_DIR, 'whatsapp.json');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const SECRET_FILE = path.join(DATA_DIR, '.jwt-secret');

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(PRICEDB_DIR, { recursive: true });
fs.mkdirSync(CONTRACTORS_DIR, { recursive: true });

// ---------- أدوات تخزين ذرية ----------
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJSON(file, obj) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

// ---------- سر JWT ----------
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  if (fs.existsSync(SECRET_FILE)) JWT_SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim();
  else { JWT_SECRET = crypto.randomBytes(48).toString('hex'); fs.writeFileSync(SECRET_FILE, JWT_SECRET, { mode: 0o600 }); }
}

// ---------- المستخدمون والشركات ----------
// الأدوار: admin (أدمن النظام - كل شيء) | client (العميل - كل صلاحيات شركته)
//          pmo (مدير المشاريع - كل مشاريع شركته تشغيلياً) | pm (مدير مشروع - مشروعه المعيّن فقط)
const ROLES = ['admin', 'client', 'pmo', 'pm', 'finance'];
function loadUsers() { return readJSON(USERS_FILE, []); }
function saveUsers(users) { writeJSON(USERS_FILE, users); }
function loadCompanies() { return readJSON(COMPANIES_FILE, []); }
function saveCompanies(c) { writeJSON(COMPANIES_FILE, c); }

// ---------- التكاملات الخارجية (Bassir ERP ... ) ----------
// تُخزّن على الخادم فقط ولا يُرسل المفتاح للواجهة. الهيكل: { "<companyId>": { bassir: {...} } }
function loadIntegrations() { return readJSON(INTEGRATIONS_FILE, {}); }
function saveIntegrations(o) { writeJSON(INTEGRATIONS_FILE, o); }
function companyIntegration(companyId) {
  const all = loadIntegrations();
  return (all[companyId] && all[companyId].bassir) || { enabled: false, url: '', apiKey: '', authHeader: 'Authorization', authPrefix: 'Bearer ', lastStatus: '', lastAt: '' };
}
// نسخة آمنة للواجهة: بدون المفتاح، فقط هل هو مُعيّن
function redactIntegration(cfg) {
  return { enabled: !!cfg.enabled, url: cfg.url || '', apiKeySet: !!cfg.apiKey, authHeader: cfg.authHeader || 'Authorization', authPrefix: cfg.authPrefix !== undefined ? cfg.authPrefix : 'Bearer ', lastStatus: cfg.lastStatus || '', lastAt: cfg.lastAt || '' };
}
function setIntegrationStatus(companyId, status) {
  const all = loadIntegrations();
  if (!all[companyId]) all[companyId] = { bassir: {} };
  if (!all[companyId].bassir) all[companyId].bassir = {};
  all[companyId].bassir.lastStatus = status;
  all[companyId].bassir.lastAt = new Date().toISOString();
  saveIntegrations(all);
}

// ---------- تذكير واتساب يومي لمدراء المشاريع (بوابة UltraMsg برقم الشركة) ----------
function loadWhatsapp() {
  return readJSON(WHATSAPP_FILE, { enabled: false, provider: 'ultramsg', base: 'https://api.ultramsg.com', instanceId: '', token: '', senderNumber: '0558338548', hour: 15, lastRunDay: '', lastStatus: '', log: [] });
}
function saveWhatsapp(o) { writeJSON(WHATSAPP_FILE, o); }
function redactWhatsapp(c) {
  return { enabled: !!c.enabled, provider: c.provider || 'ultramsg', base: c.base || 'https://api.ultramsg.com', instanceId: c.instanceId || '', tokenSet: !!c.token, senderNumber: c.senderNumber || '', hour: (c.hour != null ? c.hour : 15), lastStatus: c.lastStatus || '', lastRunDay: c.lastRunDay || '', log: (c.log || []).slice(-30) };
}
// توحيد الرقم لصيغة دولية بدون + (السعودية 966 افتراضياً)
function normalizePhone(p) {
  let d = String(p || '').replace(/[^0-9]/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '966' + d.slice(1);
  else if (!d.startsWith('966') && d.length <= 9) d = '966' + d;
  return d;
}
function reminderBody(projectName) {
  return 'تذكير 📋\nهل قمت برفع وتحديث الإنتاجية اليومية لمشروعك' + (projectName ? '؛ ' + projectName : '') + '؟\n\nمع تحيات فريق نظام زمام — مُقدَّم من شركة بصير التقنية';
}
async function sendWhatsappMessage(cfg, to, body) {
  const num = normalizePhone(to);
  if (!num) return { ok: false, error: 'رقم غير صالح', to };
  if (!cfg.instanceId || !cfg.token) return { ok: false, error: 'إعداد UltraMsg ناقص', to: num };
  const url = (cfg.base || 'https://api.ultramsg.com').replace(/\/+$/, '') + '/' + encodeURIComponent(cfg.instanceId) + '/messages/chat';
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: cfg.token, to: num, body }), signal: ctrl.signal });
    clearTimeout(t);
    let d = {}; try { d = await r.json(); } catch (e) { /* */ }
    const ok = r.ok && (d.sent === true || d.sent === 'true' || d.message === 'ok' || (d.id && !d.error));
    return { ok: !!ok, status: r.status, resp: d, to: num };
  } catch (e) { clearTimeout(t); return { ok: false, error: (e && e.message) || 'خطأ', to: num }; }
}
// إرسال التذكير لكل مدير مشروع لديه رقم
async function runDailyReminders(reason) {
  const cfg = loadWhatsapp();
  if (!cfg.enabled) return { ok: false, error: 'التذكير غير مُفعّل' };
  if (!cfg.instanceId || !cfg.token) return { ok: false, error: 'إعداد UltraMsg ناقص' };
  const byId = new Map(loadUsers().map(u => [u.id, u]));
  const results = [];
  for (const p of listProjects()) {
    const mgr = p.managerUserId ? byId.get(p.managerUserId) : null;
    if (!mgr || !mgr.phone) continue;
    const r = await sendWhatsappMessage(cfg, mgr.phone, reminderBody(p.info && p.info.name));
    results.push({ project: (p.info && p.info.name) || '', name: mgr.name, to: r.to, ok: r.ok, status: r.status || null, error: r.error || null, at: new Date().toISOString() });
  }
  const fresh = loadWhatsapp();
  fresh.lastStatus = reason + ': ' + results.filter(x => x.ok).length + '/' + results.length + ' أُرسلت @ ' + new Date().toISOString();
  fresh.log = [...(fresh.log || []), ...results].slice(-100);
  saveWhatsapp(fresh);
  return { ok: true, sent: results.filter(x => x.ok).length, total: results.length, results };
}
// المجدوِل: كل دقيقة يفحص توقيت الرياض (UTC+3، بلا توقيت صيفي) ويُرسل مرة واحدة يومياً عند الساعة المحددة
setInterval(() => {
  try {
    const cfg = loadWhatsapp();
    if (!cfg.enabled) return;
    const hour = cfg.hour != null ? Number(cfg.hour) : 15;
    const riyadh = new Date(Date.now() + 3 * 3600 * 1000);
    const day = riyadh.toISOString().slice(0, 10);
    if (riyadh.getUTCHours() === hour && cfg.lastRunDay !== day) {
      const fresh = loadWhatsapp(); fresh.lastRunDay = day; saveWhatsapp(fresh); // حجز اليوم أولاً لمنع التكرار
      runDailyReminders('المجدول اليومي');
    }
  } catch (e) { /* لا يوقف الخادم */ }
}, 60 * 1000);

// إرسال المستخلص المُنشأ إلى Bassir ERP (إن كان التكامل مفعّلاً). لا يوقف حفظ المستخلص عند الفشل.
async function pushMustakhlasToBassir(companyId, project, mus) {
  const cfg = companyIntegration(companyId);
  if (!cfg.enabled || !cfg.url) return;
  const payload = {
    event: 'mustakhlas.created',
    source: 'azoom-project-tracking',
    sentAt: new Date().toISOString(),
    project: { id: project.id, name: (project.info || {}).name || '', client: (project.info || {}).client || '' },
    mustakhlas: { no: mus.no, date: mus.date, gross: mus.gross, vat: mus.vat, net: mus.net, by: mus.by || '', status: 'delivered_to_consultant_became_mustakhlas' },
    // البنود التي سُلّمت للاستشاري وصارت مستخلص
    items: (mus.lines || []).map(l => ({
      code: l.itemId, description: l.desc, unit: l.unit, rate: l.rate,
      previousQty: l.prevQty, deliveredQty: l.currQty, cumulativeQty: l.cumQty, amount: l.amount,
      status: 'delivered_to_consultant'
    }))
  };
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers[cfg.authHeader || 'Authorization'] = (cfg.authPrefix !== undefined ? cfg.authPrefix : 'Bearer ') + cfg.apiKey;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(cfg.url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal });
    clearTimeout(t);
    setIntegrationStatus(companyId, r.ok ? ('success — ' + mus.no + ' (HTTP ' + r.status + ')') : ('failed — HTTP ' + r.status));
  } catch (e) {
    setIntegrationStatus(companyId, 'send failed: ' + (e && e.message ? e.message : 'connection error'));
  }
}

function bootstrapAdmin() {
  const users = loadUsers();
  if (users.length) return;
  const username = process.env.ADMIN_USER || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  users.push({ id: 1, username, name: 'أدمن النظام', role: 'admin', companyId: null, hash: bcrypt.hashSync(password, 10) });
  saveUsers(users);
  const meta = readJSON(META_FILE, { nextId: 100 });
  writeJSON(META_FILE, meta);
  console.log('==============================================');
  console.log('تم إنشاء حساب أدمن النظام:');
  console.log('  اسم المستخدم: ' + username);
  console.log('  كلمة المرور : ' + password);
  if (!process.env.ADMIN_PASSWORD) console.log('  ⚠️  غيّر كلمة المرور فوراً من داخل النظام أو عيّن ADMIN_PASSWORD في .env');
  console.log('==============================================');
}
bootstrapAdmin();

// ترقية البيانات القديمة: owner→admin، وإنشاء شركة افتراضية وربط المشاريع والمستخدمين بها
function migrateData() {
  let companies = loadCompanies();
  const users = loadUsers();
  let changedUsers = false;
  const needsCompany = users.some(u => u.role !== 'admin' && !u.companyId) ||
    listProjects().some(p => !p.companyId);
  if (!companies.length && (needsCompany || users.length)) {
    companies = [{ id: 1, name: 'الشركة الرئيسية' }];
    saveCompanies(companies);
  }
  users.forEach(u => {
    if (u.role === 'owner') { u.role = 'admin'; u.companyId = null; changedUsers = true; }
    if (!ROLES.includes(u.role)) { u.role = 'pm'; changedUsers = true; }
    if (u.role !== 'admin' && !u.companyId) { u.companyId = companies[0] ? companies[0].id : 1; changedUsers = true; }
  });
  if (changedUsers) saveUsers(users);
  listProjects().forEach(p => {
    if (!p.companyId) { p.companyId = companies[0] ? companies[0].id : 1; saveProject(p); }
  });
}
migrateData();

function nextId() {
  const meta = readJSON(META_FILE, { nextId: 100 });
  meta.nextId = (meta.nextId || 100) + 1;
  writeJSON(META_FILE, meta);
  return meta.nextId;
}

// ---------- المشاريع ----------
function projectFile(id) { return path.join(PROJECTS_DIR, id + '.json'); }
function listProjects() {
  return fs.readdirSync(PROJECTS_DIR)
    .filter(f => /^\d+\.json$/.test(f))
    .map(f => readJSON(path.join(PROJECTS_DIR, f), null))
    .filter(Boolean);
}
function loadProject(id) { return readJSON(projectFile(id), null); }
function saveProject(p) { writeJSON(projectFile(p.id), p); }

const sanitizeUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, companyId: u.companyId ?? null, phone: u.phone || '' });

// رقم هاتف بصيغة E.164 (لإرسال واتساب عبر Twilio) — يقبل بادئة 00 أو + أو بلا بادئة، ويُطبَّع إلى +
function normalizePhone(raw) {
  let s = String(raw || '').trim().replace(/[\s()-]/g, '');
  if (!s) return '';
  if (s.startsWith('00')) s = '+' + s.slice(2);
  else if (!s.startsWith('+')) s = '+' + s;
  return s;
}
function isValidPhone(s) { return /^\+[1-9]\d{7,14}$/.test(s); }

// ---------- قاعدة بيانات الأسعار والعروض (لكل شركة) ----------
function pricedbFile(companyId) { return path.join(PRICEDB_DIR, companyId + '.json'); }
function loadPricedb(companyId) {
  return readJSON(pricedbFile(companyId), { version: 0, seq: 1000, offers: [], items: [] });
}
function savePricedb(companyId, db) { writeJSON(pricedbFile(companyId), db); }

// ---------- المقاولون من الباطن (لكل شركة) ----------
function contractorsFile(companyId) { return path.join(CONTRACTORS_DIR, companyId + '.json'); }
function loadContractors(companyId) { return readJSON(contractorsFile(companyId), { version: 0, seq: 1000, contractors: [] }); }
function saveContractors(companyId, db) { writeJSON(contractorsFile(companyId), db); }

// ربط ملفات العروض الأصلية (PDF) بالعروض عند التعبئة الأولية
const SEED_ATTACHMENTS = {
  'ASF26071502': [
    { src: 'moddah-financial.pdf', name: 'العرض المالي - تجاري سكني (المودة).pdf' },
    { src: 'moddah-technical.pdf', name: 'العرض الفني - تجاري سكني (المودة).pdf' }
  ],
  '1103-52': [{ src: 'nakheel-offer.pdf', name: 'العرض المالي والفني - ذات النخيل.pdf' }],
  '1103-57': [{ src: 'qalbnajd-offer.pdf', name: 'العرض المالي - قلب نجد.pdf' }]
};

// تعبئة أولية: تحميل عروض عزوم من ملف البذور إلى شركة عند طلبها
function seedPricedb(companyId) {
  const seedFile = path.join(__dirname, 'seed-pricedb.json');
  const seed = readJSON(seedFile, null);
  if (!seed) return { error: 'seed_file_missing' };
  const seedFilesDir = path.join(__dirname, 'seed-files');
  const destDir = path.join(UPLOADS_DIR, 'pricedb', String(companyId));
  fs.mkdirSync(destDir, { recursive: true });
  const offers = (seed.offers || []).map(o => {
    const atts = (SEED_ATTACHMENTS[o.ref] || []).map(a => {
      const srcPath = path.join(seedFilesDir, a.src);
      if (!fs.existsSync(srcPath)) return null;
      const ext = path.extname(a.src);
      const file = crypto.randomBytes(14).toString('hex') + ext;
      try { fs.copyFileSync(srcPath, path.join(destDir, file)); }
      catch (e) { return null; }
      return { url: '/uploads/pricedb/' + companyId + '/' + file, name: a.name };
    }).filter(Boolean);
    return { ...o, attachments: atts };
  });
  const db = { version: 1, seq: seed.seq || 1000, offers, items: seed.items || [] };
  savePricedb(companyId, db);
  return db;
}

// ---------- التطبيق ----------
const app = express();
app.disable('x-powered-by');
app.use(require('./saas/server-i18n').middleware); // رسائل الخطأ بلغة الواجهة
app.use(express.json({ limit: '70mb' }));

// حدود الرفع: PDF حتى 50MB، الصور حتى 10MB (الصور تُضغط في المتصفح أصلاً)
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const UPLOAD_RE = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
// يفكّ ترميز الملف المرفوع (dataUrl) ويتحقق من صيغته وحجمه حسب نوعه — يُرجع reason عند الرفض
function decodeUpload(dataUrl) {
  const s = String(dataUrl || '');
  if (s.length > Math.ceil(MAX_PDF_BYTES * 4 / 3) + 64) return { reason: 'size' };
  const m = UPLOAD_RE.exec(s);
  if (!m) return { reason: 'format' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > (m[1] === 'application/pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES)) return { reason: 'size' };
  return { mime: m[1], buf };
}

// حد بسيط لمحاولات الدخول
const loginAttempts = new Map();
function loginLimited(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip) || { count: 0, ts: now };
  if (now - rec.ts > 10 * 60 * 1000) { rec.count = 0; rec.ts = now; }
  rec.count++;
  loginAttempts.set(ip, rec);
  return rec.count > 30;
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'unauthorized' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = loadUsers().find(u => u.id === payload.uid);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    req.user = user;
    next();
  } catch (e) { return res.status(401).json({ error: 'unauthorized' }); }
}
const isAdmin = u => u.role === 'admin';
const adminOnly = (req, res, next) => isAdmin(req.user) ? next() : res.status(403).json({ error: 'admin_only' });

// من يرى المشروع؟ الأدمن: الكل · العميل ومدير المشاريع: مشاريع شركتهم · مدير المشروع: المعيّن له أو ضمن فريق المشروع
function canAccessProject(user, p) {
  if (isAdmin(user)) return true;
  // الماليّة تصل لمشاريع شركتها (لرفع سند الدفع فقط — تُفرض القيود في وحدة المصاريف)
  if (user.role === 'client' || user.role === 'pmo' || user.role === 'finance') return !!user.companyId && p.companyId === user.companyId;
  if (user.role === 'pm') return p.managerUserId === user.id || ((p.team || []).some(m => m.userId === user.id));
  return false;
}
// من يدير مشاريع الشركة (إنشاء/حذف/تعيين مدراء/ضبط فريق المشروع وصلاحياته)؟ الأدمن أو عميل الشركة نفسها
const canAdminCompany = (user, companyId) => isAdmin(user) || (user.role === 'client' && !!user.companyId && user.companyId === companyId);
// من يدير مستخدمي الشركة؟ الأدمن (أي شركة وأي دور) أو العميل (موظفو شركته بأدوار pmo/pm/finance فقط)
const canManageUser = (actor, target) => isAdmin(actor) ||
  (actor.role === 'client' && ['pmo','pm','finance'].includes(target.role) && target.companyId === actor.companyId);

// ---------- صلاحيات الفريق لكل مشروع (عرض/إضافة/تعديل/حذف لكل صفحة) ----------
// صفحات النظام القابلة لضبط صلاحياتها لكل عضو فريق مشروع. «archive» عرض فقط (تجميع من الصفحات الأخرى).
// «pricedb» (قاعدة أسعار الشركة) و«plan» (خطة عمل مشتقة بلا تخزين خاص) خارج النطاق — ليسا بيانات مشروع مستقلة.
const PAGES = ['items', 'prod', 'invoice', 'villas', 'subs', 'blocked', 'archive',
  'warehouse', 'expenses', 'matprod', 'wir', 'subprices', 'unitcost', 'overhead'];
const fullPerm = () => ({ view: true, add: true, edit: true, delete: true });
const viewPerm = () => ({ view: true, add: false, edit: false, delete: false });
const noPerm = () => ({ view: false, add: false, edit: false, delete: false });
// الافتراضي لكل دور — يطابق تماماً السلوك الفعلي الحالي اليوم؛ لا يتغيّر شيء لأي مستخدم قائم
// إلا إذا أضافه العميل صراحةً لفريق مشروع وخصّص صلاحياته. القيود التفصيلية الحالية (مَن يعتمد/يعدّل سعر العقد
// إلخ) مفروضة في أماكنها أصلاً بشكل مستقل ولا تتغيّر — هذا طبقة إضافية فوقها فقط، لا تُخفّف شيئاً قائماً.
// صلاحية مدير المشروع على أصناف/حركات المستودع: يضيف صنفاً/حركة جديدة (إضافة) لكن لا يُعدّل سعر صنف
// مثبَّتاً سلفاً ولا يحذف — يبقى ذلك بيد الإدارة/المالك فقط.
// أسعار الباطن المعتمدة: عرض فقط لمدير المشروع افتراضياً — فتثبيت/اعتماد الأسعار بيد المالك (الإدارة/العميل)
// وحده، مع إمكانية تفويض مدير المشروع لمشاريع محدّدة بمنحه صلاحية add/edit على subprices في فريق المشروع.
const addOnlyPerm = () => ({ view: true, add: true, edit: false, delete: false });
const DEFAULT_PERMS = {
  pmo: {
    items: fullPerm(), prod: fullPerm(), invoice: fullPerm(), villas: fullPerm(), subs: fullPerm(), blocked: fullPerm(), archive: viewPerm(),
    warehouse: fullPerm(), expenses: fullPerm(), matprod: fullPerm(), wir: fullPerm(), subprices: viewPerm(), unitcost: viewPerm(), overhead: viewPerm()
  },
  pm: {
    items: fullPerm(), prod: fullPerm(), invoice: fullPerm(), villas: fullPerm(), subs: fullPerm(), blocked: fullPerm(), archive: viewPerm(),
    warehouse: addOnlyPerm(), expenses: fullPerm(), matprod: viewPerm(), wir: fullPerm(), subprices: viewPerm(), unitcost: viewPerm(), overhead: noPerm()
  },
  finance: {
    items: fullPerm(), prod: fullPerm(), invoice: fullPerm(), villas: fullPerm(), subs: viewPerm(), blocked: fullPerm(), archive: viewPerm(),
    warehouse: viewPerm(), expenses: viewPerm(), matprod: viewPerm(), wir: viewPerm(), subprices: viewPerm(), unitcost: viewPerm(), overhead: noPerm()
  }
};
// هل يملك المستخدم صلاحية (عرض/إضافة/تعديل/حذف) على صفحة معيّنة ضمن هذا المشروع تحديداً؟
// الأدمن والعميل (ضمن شركته) دائماً كل شيء — لا تتأثر هذه الطبقة الجديدة بهما إطلاقاً.
function hasPerm(user, project, pageKey, action) {
  if (isAdmin(user)) return true;
  if (user.role === 'client') return !!user.companyId && project.companyId === user.companyId;
  const member = ((project && project.team) || []).find(m => m.userId === user.id);
  if (member && member.permissions && member.permissions[pageKey]) return !!member.permissions[pageKey][action];
  const d = (DEFAULT_PERMS[user.role] || {})[pageKey];
  return !!(d && d[action]);
}
function resolveMyPerms(user, project) {
  const out = {};
  PAGES.forEach(pg => { out[pg] = { view: hasPerm(user, project, pg, 'view'), add: hasPerm(user, project, pg, 'add'), edit: hasPerm(user, project, pg, 'edit'), delete: hasPerm(user, project, pg, 'delete') }; });
  return out;
}
// مقارنة قائمة مخزّنة بأخرى واردة (بحسب id) لمعرفة ما أُضيف/عُدّل/حُذف — تُستخدم لفرض صلاحيات الصفحة
// كقيد إضافي عام فوق كل القيود التفصيلية القائمة أصلاً في مسار الحفظ الشامل (لا تُخفّف أي قيد منها).
function diffIds(storedArr, incomingArr, ignoreFields) {
  const strip = o => { if (!ignoreFields || !o) return o; const c = { ...o }; ignoreFields.forEach(f => delete c[f]); return c; };
  const storedMap = new Map((storedArr || []).map(x => [x.id, x]));
  const incomingIds = new Set((incomingArr || []).map(x => x.id));
  let added = false, edited = false, removed = false;
  (incomingArr || []).forEach(x => {
    const s = storedMap.get(x.id);
    if (!s) added = true;
    else if (JSON.stringify(strip(s)) !== JSON.stringify(strip(x))) edited = true;
  });
  (storedArr || []).forEach(s => { if (!incomingIds.has(s.id)) removed = true; });
  return { added, edited, removed };
}
// يفحص الأقسام المضمّنة في المشروع (لا مسارات REST مستقلة لها) ويعيد أول رفض صلاحية يصادفه، أو null
function checkSectionPerms(user, stored, data) {
  const sections = [
    ['items', stored.boqItems, data.boqItems, ['blocker']],
    ['prod', stored.workLogs, data.workLogs, null],
    ['invoice', stored.mustakhlasat, data.mustakhlasat, null],
    ['villas', stored.villas, data.villas, null],
    ['subs', stored.subcontractors, data.subcontractors, null],
    ['subs', stored.subAdvances, data.subAdvances, null],
    ['blocked', stored.blockerLog, data.blockerLog, null]
  ];
  for (const [page, storedArr, incomingArr, ignoreFields] of sections) {
    const d = diffIds(storedArr, incomingArr, ignoreFields);
    if (d.added && !hasPerm(user, stored, page, 'add')) return { page, action: 'add' };
    if (d.edited && !hasPerm(user, stored, page, 'edit')) return { page, action: 'edit' };
    if (d.removed && !hasPerm(user, stored, page, 'delete')) return { page, action: 'delete' };
  }
  // مستخلصات مقاولي الباطن (صفحة subs): الماليّة يجوز لها «الصرف» (تسجيل دفعة ورفع إيصال) على مستخلص قائم
  // دون أن تملك صلاحية تعديل عامة على الصفحة — تُقيَّد تفصيلياً لاحقاً (payments/الحالة فقط). الإضافة/الحذف تبقى حسب الصلاحية.
  {
    const d = diffIds(stored.subMustakhlasat, data.subMustakhlasat, null);
    const financeMayEdit = user.role === 'finance';
    if (d.added && !hasPerm(user, stored, 'subs', 'add')) return { page: 'subs', action: 'add' };
    if (d.edited && !financeMayEdit && !hasPerm(user, stored, 'subs', 'edit')) return { page: 'subs', action: 'edit' };
    if (d.removed && !hasPerm(user, stored, 'subs', 'delete')) return { page: 'subs', action: 'delete' };
  }
  // حقل blocker على بند BOQ يخصّ صفحة العوائق لا صفحة البنود
  {
    const storedMap = new Map((stored.boqItems || []).map(x => [x.id, x]));
    for (const it of (data.boqItems || [])) {
      const s = storedMap.get(it.id);
      if (s && JSON.stringify(s.blocker || null) !== JSON.stringify(it.blocker || null) && !hasPerm(user, stored, 'blocked', 'edit')) {
        return { page: 'blocked', action: 'edit' };
      }
    }
  }
  return null;
}

// ---------- طبقة البيع والاشتراكات (SaaS: مستأجرون/باقات/فوترة/دفع Tap/لوحة مالك) ----------
// تُركّب هنا لتُسجّل مساراتها قبل الملفات الثابتة والمسار الشامل، وتوفّر حُرّاس الصلاحية للمشاريع.
const SAAS = require('./saas')({
  app, express, DATA_DIR, UPLOADS_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, nextId,
  loadCompanies, saveCompanies, loadUsers, saveUsers, sanitizeUser,
  listProjects, loadProject, saveProject,
  bcrypt, jwt, JWT_SECRET, auth, isAdmin,
  fs, crypto
});

// ---------- وحدة مصاريف وتكاليف المشروع (تتبّع تكاليف + ربحية، تغذّي Bassir ERP ولا تحل محله) ----------
const EXPENSES = require('./expenses')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm,
  companyIntegration, setIntegrationStatus
});

const WAREHOUSE = require('./warehouse')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm
});

const MATPROD = require('./matprod')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm
});

const WIR = require('./wir')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm
});

const SUBPRICES = require('./subprices')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm
});

const UNITCOST = require('./unitcost')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm
});

const OVERHEAD = require('./overhead')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, hasPerm
});

const REVIEW = require('./review')({
  app, DATA_DIR, PUBLIC_DIR: path.join(__dirname, 'public'),
  readJSON, writeJSON, fs,
  auth, isAdmin, loadProject, canAccessProject, listProjects
});

// لقطة مراجعة يومية تلقائية (مستقلة عن تذكير الواتساب): تحفظ إنتاجية كل مُنفِّذ مرة كل يوم (رياض)
// لكشف أي نقل/حذف لاحق للإنتاجية بين المُنفِّذين — دفاع يعمل حتى لو لم يفتح أحد صفحة المراجعة.
let __lastReviewSnapDay = null;
setInterval(() => {
  try {
    const riyadh = new Date(Date.now() + 3 * 3600 * 1000);
    const day = riyadh.toISOString().slice(0, 10);
    if (riyadh.getUTCHours() >= 1 && __lastReviewSnapDay !== day) { __lastReviewSnapDay = day; REVIEW.snapshotAllProjects(); }
  } catch (e) { /* لا يوقف الخادم */ }
}, 60 * 60 * 1000);
try { REVIEW.snapshotAllProjects(); } catch (e) { /* لقطة أولى عند الإقلاع */ }

// ---------- المصادقة ----------
app.post('/api/auth/login', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?';
  if (loginLimited(String(ip))) return res.status(429).json({ error: 'rate_limited' });
  const { username, password } = req.body || {};
  const user = loadUsers().find(u => u.username === String(username || '').trim());
  if (!user || !bcrypt.compareSync(String(password || ''), user.hash)) {
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  const token = jwt.sign({ uid: user.id }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: sanitizeUser(user) });
});

app.get('/api/me', auth, (req, res) => res.json(sanitizeUser(req.user)));

app.put('/api/me/password', auth, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 4) return res.status(400).json({ error: 'password_too_short' });
  const users = loadUsers();
  const u = users.find(x => x.id === req.user.id);
  if (!bcrypt.compareSync(String(oldPassword || ''), u.hash)) return res.status(400).json({ error: 'wrong_current_password' });
  u.hash = bcrypt.hashSync(String(newPassword), 10);
  saveUsers(users);
  res.json({ ok: true });
});

// ---------- الحالة الكاملة ----------
function visibleUsers(actor) {
  const users = loadUsers();
  if (isAdmin(actor)) return users;
  // غير الأدمن يرى مستخدمي شركته فقط (لعرض أسماء المدراء والتوثيق)
  return users.filter(u => u.id === actor.id || (u.companyId && u.companyId === actor.companyId));
}
function visibleCompanies(actor) {
  const companies = loadCompanies();
  if (isAdmin(actor)) return companies;
  return companies.filter(c => c.id === actor.companyId);
}

app.get('/api/state', auth, (req, res) => {
  const projects = listProjects().filter(p => canAccessProject(req.user, p))
    .map(p => ({ ...p, myPerms: resolveMyPerms(req.user, p) }));
  res.json({ me: sanitizeUser(req.user), users: visibleUsers(req.user).map(sanitizeUser), companies: visibleCompanies(req.user), projects });
});

app.get('/api/state/versions', auth, (req, res) => {
  const projects = listProjects().filter(p => canAccessProject(req.user, p));
  res.json(projects.map(p => ({ id: p.id, version: p.version })));
});

// ---------- الشركات (أدمن النظام فقط) ----------
app.post('/api/companies', auth, adminOnly, (req, res) => {
  const name = String((req.body||{}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'company_name_required' });
  const companies = loadCompanies();
  if (companies.some(c => c.name === name)) return res.status(400).json({ error: 'company_name_taken' });
  const c = { id: nextId(), name };
  companies.push(c);
  saveCompanies(companies);
  res.json(c);
});

app.put('/api/companies/:id', auth, adminOnly, (req, res) => {
  const companies = loadCompanies();
  const c = companies.find(x => x.id === Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'company_not_found' });
  const name = String((req.body||{}).name || '').trim();
  if (name) c.name = name;
  saveCompanies(companies);
  res.json(c);
});

app.delete('/api/companies/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  if (listProjects().some(p => p.companyId === id)) return res.status(400).json({ error: 'company_has_projects' });
  if (loadUsers().some(u => u.companyId === id)) return res.status(400).json({ error: 'company_has_users' });
  saveCompanies(loadCompanies().filter(c => c.id !== id));
  res.json({ ok: true });
});

// ---------- المشاريع ----------
app.post('/api/projects', auth, (req, res) => {
  const data = req.body && req.body.data;
  if (!data || !data.info || !data.info.name) return res.status(400).json({ error: 'project_data_incomplete' });
  // العميل ينشئ داخل شركته فقط؛ الأدمن يحدد الشركة
  const companyId = isAdmin(req.user) ? Number(data.companyId) : req.user.companyId;
  if (!companyId || !loadCompanies().some(c => c.id === companyId)) return res.status(400).json({ error: 'invalid_company_for_project' });
  if (!canAdminCompany(req.user, companyId)) return res.status(403).json({ error: 'create_project_denied' });
  // مستأجر مُدار بالاشتراك: المشاريع تُضاف وتُدفع من صفحة الاشتراك (لا إنشاء مباشر)
  const gC = SAAS.guards.projectCreate(req.user);
  if (!gC.ok) return res.status(gC.code).json({ error: gC.error, billing: gC.billing });
  const p = { ...data, companyId, id: nextId(), version: 1 };
  saveProject(p);
  res.json({ id: p.id, version: p.version });
});

app.put('/api/projects/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const stored = loadProject(id);
  if (!stored) return res.status(404).json({ error: 'project_not_found' });
  if (!canAccessProject(req.user, stored)) return res.status(403).json({ error: 'no_project_access' });
  // اشتراك موقوف لعدم السداد → منع الكتابة (القراءة تبقى متاحة)
  const gW = SAAS.guards.projectWrite(req.user);
  if (!gW.ok) return res.status(gW.code).json({ error: gW.error, billing: gW.billing });
  // مشروع بانتظار تأكيد الدفع (أُضيف عبر صفحة الاشتراك ولم يُسدَّد بعد) → خامل حتى يُسدَّد
  const gA = SAAS.guards.projectActive(req.user, stored);
  if (!gA.ok) return res.status(gA.code).json({ error: gA.error, billing: gA.billing });
  const { baseVersion, data } = req.body || {};
  if (!data) return res.status(400).json({ error: 'data_incomplete' });
  if (Number(baseVersion) !== stored.version) return res.status(409).json({ error: 'conflict', version: stored.version });
  // صلاحيات فريق المشروع (عرض/إضافة/تعديل/حذف لكل صفحة) — قيد إضافي عام فوق كل القيود التفصيلية أدناه،
  // لا يُخفّف أياً منها. الأدمن والعميل يتجاوزانه دائماً (hasPerm).
  const permDenied = checkSectionPerms(req.user, stored, data);
  if (permDenied) return res.status(403).json({ error: 'permission_denied', page: permDenied.page, action: permDenied.action });
  // تعيين مدير المشروع: أدمن أو عميل الشركة فقط · نقل المشروع بين الشركات: الأدمن فقط
  const canAssign = canAdminCompany(req.user, stored.companyId);
  const managerUserId = canAssign ? (data.managerUserId ?? null) : stored.managerUserId;
  const companyId = isAdmin(req.user) && data.companyId && loadCompanies().some(c => c.id === Number(data.companyId))
    ? Number(data.companyId) : stored.companyId;

  // دورة اعتماد المستخلصات: مدير المشروع يرفع فقط — لا يعتمد ولا يصدر فواتير ولا يسجل دفعات
  // ولا يحذف مستخلصاً معتمداً/صادراً (يُفرض هنا حتى لو تجاوز الواجهة)
  if (req.user.role === 'pm') {
    const storedMus = stored.mustakhlasat || [];
    const incomingMus = Array.isArray(data.mustakhlasat) ? data.mustakhlasat : [];
    const inIds = new Set(incomingMus.map(m => m.id));
    for (const s of storedMus) {
      if (!inIds.has(s.id) && !['submitted','rejected'].includes(s.status || 'submitted')) {
        return res.status(403).json({ error: 'pm_cannot_delete_approved_mustakhlas' });
      }
    }
    const stMap = new Map(storedMus.map(m => [m.id, m]));
    incomingMus.forEach(m => {
      const s = stMap.get(m.id);
      if (s) {
        // الحقول الاعتمادية والمالية تبقى كما اعتمدها المراجع
        m.status = s.status; m.approvedBy = s.approvedBy; m.approvedAt = s.approvedAt;
        m.rejectReason = s.rejectReason; m.invoiceNo = s.invoiceNo; m.invoiceDate = s.invoiceDate; m.invoiceBy = s.invoiceBy;
        m.payments = s.payments || [];
      } else {
        // مستخلص جديد من مدير المشروع = مرفوع للمراجعة دائماً
        m.status = 'submitted';
        delete m.approvedBy; delete m.approvedAt; delete m.invoiceNo; delete m.invoiceDate; delete m.invoiceBy;
        m.payments = [];
      }
    });
  }

  // اعتماد كميات الاستشاري: أي زيادة في الكمية المعتمدة يجب أن تُقابلها استلامات (approvals) بمرفق موقّع
  const storedItems = new Map((stored.boqItems || []).map(i => [i.id, i]));

  // تقسيم بند إلى أجزاء مستقلة (تقسيم سعر): كل جزء يحمل كمية البند الأصلي كاملةً (نفس الشغل الفعلي)،
  // وسعر الوحدة فقط يتوزّع بمجموع مساوٍ لسعر البند الأصلي — لا أثر مالي، فيُسمح لمدير المشروع (pm) به.
  // أي تقسيم لا يحافظ على ذلك بالضبط لا يُعتبر صالحاً وتسري عليه الرقابة المعتادة.
  const splitIds = new Set();
  {
    const near = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.05;
    const incomingAll = data.boqItems || [];
    for (const parentStored of (stored.boqItems || [])) {
      if (parentStored.parentId) continue;
      const parentNew = incomingAll.find(i => i.id === parentStored.id);
      if (!parentNew) continue;
      const kids = incomingAll.filter(i => i.parentId === parentStored.id && i.splitAt);
      if (kids.length < 2) continue;
      // كل جزء إما جديد أو جزء قديم لم يُرحَّل بعد (بلا كمية خاصة به)
      const kidsOk = kids.every(k => { const sk = storedItems.get(k.id); return !sk || (sk.parentId === parentStored.id && sk.totalQty === undefined); });
      if (!kidsOk) continue;
      const sumRate = kids.reduce((s, k) => s + (Number(k.unitRate) || 0), 0);
      const stApproved = parentStored.approvedQty !== undefined ? parentStored.approvedQty : (parentStored.executedQty || 0);
      const parentZeroed = near(parentNew.totalQty, 0) && near(parentNew.executedQty, 0) && near(parentNew.approvedQty, 0) && near(parentNew.claimedQty, 0);
      if (parentZeroed &&
          near(parentNew.unitRate, parentStored.unitRate) &&
          near(sumRate, parentStored.unitRate) &&
          kids.every(k => near(k.totalQty, parentStored.totalQty)) &&
          kids.every(k => near(k.executedQty, parentStored.executedQty)) &&
          kids.every(k => near(k.approvedQty, stApproved)) &&
          kids.every(k => near(k.claimedQty, parentStored.claimedQty))) {
        splitIds.add(parentStored.id);
        kids.forEach(k => splitIds.add(k.id));
      }
    }
  }

  // دمج عكسي: حذف آخر جزء متبقٍ من تقسيم سعر (متاح للأدمن فقط عبر الواجهة) يعيد قيمه إلى البند الرئيسي
  // (يصبح بنداً عادياً من جديد) — لا أثر مالي (القيم كانت مطابقة أصلاً لآخر جزء)، فيُعفى من شرط استلام الاستشاري.
  {
    const near = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.05;
    const incomingAll = data.boqItems || [];
    for (const parentStored of (stored.boqItems || [])) {
      if (parentStored.parentId) continue;
      if (splitIds.has(parentStored.id)) continue;
      const parentNew = incomingAll.find(i => i.id === parentStored.id);
      if (!parentNew) continue;
      const storedKids = (stored.boqItems || []).filter(i => i.parentId === parentStored.id && i.splitAt);
      if (storedKids.length !== 1) continue;
      const incomingKids = incomingAll.filter(i => i.parentId === parentStored.id);
      if (incomingKids.length !== 0) continue;
      const lastKid = storedKids[0];
      if (near(parentNew.unitRate, parentStored.unitRate) &&
          near(parentNew.totalQty, lastKid.totalQty) &&
          near(parentNew.executedQty, lastKid.executedQty) &&
          near(parentNew.approvedQty, lastKid.approvedQty !== undefined ? lastKid.approvedQty : lastKid.executedQty) &&
          near(parentNew.claimedQty, lastKid.claimedQty)) {
        splitIds.add(parentStored.id);
      }
    }
  }

  for (const it of (data.boqItems || [])) {
    if (splitIds.has(it.id)) continue;
    const prev = storedItems.get(it.id);
    // ترحيل: البنود القديمة بدون approvedQty تُعامل كمعتمدة بمقدار المنفذ سابقاً (لا تتطلب استلاماً)
    const prevApproved = prev ? (prev.approvedQty !== undefined ? prev.approvedQty : (prev.executedQty || 0)) : 0;
    const newApproved = it.approvedQty || 0;
    if (newApproved > prevApproved + 0.001) {
      const approvalsSum = (it.approvals || []).reduce((s, a) => s + (Number(a.qty) || 0), 0);
      const allHaveAR = (it.approvals || []).every(a => a.ar && a.ar.url);
      if (approvalsSum + 0.01 < newApproved || !allHaveAR) {
        return res.status(400).json({ error: 'consultant_approval_required', itemId: it.id });
      }
    }
    const projSubIds = new Set((data.subcontractors || []).map(s => s.id));
    const oldApprovalIds = new Set(((prev && prev.approvals) || []).map(a => a.id));
    for (const a of (it.approvals || [])) {
      if (!oldApprovalIds.has(a.id) && a.subId && !projSubIds.has(a.subId)) return res.status(400).json({ error: 'approval_unknown_subcontractor', itemId: it.id });
    }
  }

  // رقابة تعديل الإنتاجية: مدير المشروع (pm) لا يحذف بنداً أو يومية قائمة،
  // ولا يعدّل يومية أو كمية منفذة إلا عبر طلب يعتمده مالك الشركة (يُفرض هنا حتى لو تجاوز الواجهة)
  if (req.user.role === 'pm') {
    const incomingItemIds = new Set((data.boqItems || []).map(i => i.id));
    for (const sid of storedItems.keys()) {
      if (!incomingItemIds.has(sid)) return res.status(403).json({ error: 'pm_item_delete_needs_owner', itemId: sid });
    }
    const storedLogs = new Map((stored.workLogs || []).map(l => [l.id, l]));
    const incomingLogs = Array.isArray(data.workLogs) ? data.workLogs : [];
    const incomingLogIds = new Set(incomingLogs.map(l => l.id));
    for (const sid of storedLogs.keys()) {
      if (!incomingLogIds.has(sid)) return res.status(403).json({ error: 'pm_log_delete_needs_owner' });
    }
    const addByItem = {};
    for (const l of incomingLogs) {
      const st = storedLogs.get(l.id);
      if (st) {
        if ((st.qty || 0) !== (l.qty || 0) || (st.appliedQty || 0) !== (l.appliedQty || 0) ||
            !!st.applied !== !!l.applied || st.itemId !== l.itemId || st.date !== l.date ||
            (st.crew || 'own') !== (l.crew || 'own') || (st.subId || null) !== (l.subId || null)) {
          return res.status(403).json({ error: 'pm_log_edit_needs_owner' });
        }
      } else if (l.applied) {
        // لا نثق بـ appliedQty وحدها: تُقيَّد بالكمية المسجّلة فعلياً في اليومية (qty)
        // لمنع تهريب زيادة تنفيذ غير موثقة عبر يومية بكمية صغيرة و appliedQty كبيرة
        const capped = Math.min(Number(l.appliedQty) || 0, Number(l.qty) || 0);
        addByItem[l.itemId] = (addByItem[l.itemId] || 0) + Math.max(0, capped);
      }
    }
    for (const it of (data.boqItems || [])) {
      if (splitIds.has(it.id)) continue; // تقسيم صالح يحافظ على المجاميع
      const st = storedItems.get(it.id);
      if (!st) {
        // بند جديد (بما فيه بند فرعي parentId يشير لبند قائم — مسموح لمدير المشروع دون موافقة، يبدأ بكمية منفذة صفر
        // فلا أثر مالي فوري؛ أي تنفيذ لاحق عليه يمر بنفس بوابة qty_edit أدناه)
        if ((Number(it.executedQty) || 0) > 0.01) return res.status(403).json({ error: 'pm_new_item_qty_zero', itemId: it.id });
        continue;
      }
      // الحدّ الأدنى للمنفَّذ = المعتمد من الاستشاري، لكن لا يتجاوز المنفَّذ المخزَّن أصلاً: بند صار فيه المنفَّذ أقل من المعتمد
      // (مثلاً بعد حذف يومية معتمد من الإدارة) لا يجوز أن يمنع كل عمليات حفظ المشروع — يبقى ممنوعاً خفض المنفَّذ أكثر.
      const floorQ = Math.min(Number(st.approvedQty) || 0, Number(st.executedQty) || 0);
      const ex = Number(it.executedQty) || 0;
      if (ex < floorQ - 0.02 || ex > (Number(it.totalQty) || 0) + 0.02) {
        return res.status(403).json({ error: 'executed_out_of_bounds', itemId: it.id });
      }
      // سعر الوحدة والكمية الكلية للبند يؤثران في قيمة المطالبة تماماً كالكمية المنفذة — يتطلبان موافقة مالك الشركة أيضاً
      if (Math.abs((Number(it.unitRate) || 0) - (Number(st.unitRate) || 0)) > 0.001) {
        return res.status(403).json({ error: 'pm_rate_edit_needs_owner', itemId: it.id });
      }
      if (Math.abs((Number(it.totalQty) || 0) - (Number(st.totalQty) || 0)) > 0.001) {
        return res.status(403).json({ error: 'pm_totalqty_edit_needs_owner', itemId: it.id });
      }
    }
    // طلبات التعديل: مدير المشروع يضيف طلبات جديدة معلقة فقط ولا يعدّل القائمة
    const storedReqs = new Map((stored.editRequests || []).map(r => [r.id, r]));
    for (const r of (Array.isArray(data.editRequests) ? data.editRequests : [])) {
      const st = storedReqs.get(r.id);
      if (st) {
        if (st.status !== r.status) return res.status(403).json({ error: 'pm_cannot_approve_requests' });
      } else if (r.status !== 'pending') {
        return res.status(403).json({ error: 'edit_request_must_start_pending' });
      }
    }
  }

  // رقابة تعديل الإنتاجية: مدير المشروع (pm) لا يعدّل/يحذف يومية قائمة ولا يغيّر الكمية المنفذة إلا عبر طلب مُعتمَد
  if (req.user.role === 'pm') {
    const storedLogs = new Map((stored.workLogs || []).map(l => [l.id, l]));
    const incomingLogs = Array.isArray(data.workLogs) ? data.workLogs : [];
    const incomingLogIds = new Set(incomingLogs.map(l => l.id));
    // لا حذف ليوميات قائمة
    for (const sid of storedLogs.keys()) {
      if (!incomingLogIds.has(sid)) return res.status(403).json({ error: 'حذف يومية الإنتاجية يتطلب موافقة العميل ومدير المشاريع' });
    }
    // لا تعديل ليومية قائمة؛ وجمع الكميات المطبّقة من اليوميات الجديدة
    const addByItem = {};
    for (const l of incomingLogs) {
      const s = storedLogs.get(l.id);
      if (s) {
        if ((s.qty || 0) !== (l.qty || 0) || (s.appliedQty || 0) !== (l.appliedQty || 0) ||
            !!s.applied !== !!l.applied || s.itemId !== l.itemId || s.date !== l.date ||
            (s.subId || null) !== (l.subId || null)) {
          return res.status(403).json({ error: 'تعديل يومية الإنتاجية (بما فيها مقاول الباطن) يتطلب موافقة العميل ومدير المشاريع' });
        }
      } else if (l.applied) {
        addByItem[l.itemId] = (addByItem[l.itemId] || 0) + (Number(l.appliedQty) || 0);
      }
    }
    // الكمية المنفذة لكل بند: لا تتغير إلا بمقدار اليوميات الجديدة المطبّقة؛ البنود الجديدة تبدأ بصفر
    for (const it of (data.boqItems || [])) {
      if (splitIds.has(it.id)) continue; // تقسيم صالح يحافظ على المجاميع
      const s = storedItems.get(it.id);
      if (!s) {
        if ((Number(it.executedQty) || 0) > 0.01) return res.status(403).json({ error: 'البند الجديد يبدأ بكمية منفذة صفر (البند ' + it.id + ')' });
        continue;
      }
      // سعر العقد (سعر الوحدة) لا يعدّله مدير المشروع
      if (Math.abs((Number(s.unitRate) || 0) - (Number(it.unitRate) || 0)) > 0.001) {
        return res.status(403).json({ error: 'تعديل سعر العقد للبند ' + it.id + ' صلاحية الإدارة' });
      }
      // الحدّ الأدنى للمنفَّذ = المعتمد من الاستشاري، لكن لا يتجاوز المنفَّذ المخزَّن أصلاً: بند صار فيه المنفَّذ أقل من المعتمد
      // (مثلاً بعد حذف يومية معتمد من الإدارة) لا يجوز أن يمنع كل عمليات حفظ المشروع — يبقى ممنوعاً خفض المنفَّذ أكثر.
      const floorQ = Math.min(Number(s.approvedQty) || 0, Number(s.executedQty) || 0);
      const ex = Number(it.executedQty) || 0;
      if (ex < floorQ - 0.02 || ex > (Number(it.totalQty) || 0) + 0.02) {
        return res.status(403).json({ error: 'executed_out_of_bounds', itemId: it.id });
      }
    }
    // طلبات التعديل: يُضيف مدير المشروع طلبات جديدة فقط (بحالة pending وبدون اعتمادات) ولا يعدّل القائمة
    const storedReqs = new Map((stored.editRequests || []).map(r => [r.id, r]));
    for (const r of (Array.isArray(data.editRequests) ? data.editRequests : [])) {
      const s = storedReqs.get(r.id);
      if (s) {
        if (s.status !== r.status || !!s.clientApproved !== !!r.clientApproved || !!s.pmoApproved !== !!r.pmoApproved) {
          return res.status(403).json({ error: 'مدير المشروع لا يعتمد طلبات التعديل — الاعتماد للعميل ومدير المشاريع' });
        }
      } else if (r.status !== 'pending' || r.clientApproved || r.pmoApproved) {
        return res.status(403).json({ error: 'طلب التعديل الجديد يبدأ بانتظار الموافقة' });
      }
    }

    // مستخلصات مقاولي الباطن: مدير المشروع يرفعها بحالة submitted فقط، ولا يعتمدها ولا يصرفها،
    // ولا يعمّد كمية أكبر من المؤهّل (المنفذ من المقاول بحدود المعتمد من الاستشاري)
    const round2s = n => Math.round((Number(n) || 0) * 100) / 100;
    const appliedLogs = (data.workLogs || []).filter(l => l.applied);
    const subExec = (subId, itemId) => round2s(appliedLogs.filter(l => l.subId === subId && l.itemId === itemId).reduce((s, l) => s + (Number(l.appliedQty) || 0), 0));
    const itemMap = new Map((data.boqItems || []).map(i => [i.id, i]));
    const approvedOfItem = it => it ? Math.min(Number(it.executedQty) || 0, it.approvedQty !== undefined ? (Number(it.approvedQty) || 0) : (Number(it.executedQty) || 0)) : 0;
    const totalSubExec = itemId => round2s((data.subcontractors || []).reduce((s, sub) => s + subExec(sub.id, itemId), 0));
    // طابق منطق الواجهة subEligibleQty: اعتمادات موسومة بمقاول (subId) تُحسب مباشرة لذلك المقاول،
    // وإلا يُستخدم التوزيع التناسبي القديم للبيانات التي سبقت إضافة الحقل
    // الاستلامات الفعّالة حالياً: نمشي على سجل الاعتمادات من الأحدث للأقدم ونجمع حتى نصل لـ approvedQty
    // الحالي — الاستلامات الأحدث تحل محل الأقدم بدل أن تُخفَّف كلها بالتناسب على كامل السجل التاريخي
    // (يمنع مثلاً تخفيف اعتماد جديد محدد لمقاول على سجل قديم باهت من قبل إعادة ضبط الكمية).
    const activeApprovals = it => {
      let remaining = approvedOfItem(it);
      const approvals = it.approvals || [];
      const active = [];
      for (let i = approvals.length - 1; i >= 0 && remaining > 0.001; i--) {
        const a = approvals[i];
        const use = Math.min(Number(a.qty) || 0, remaining);
        if (use > 0.001) active.push({ subId: a.subId, qty: use });
        remaining -= use;
      }
      return active;
    };
    const subEligible = (subId, itemId) => {
      const it = itemMap.get(itemId); if (!it) return 0;
      const ex = subExec(subId, itemId);
      const approvals = it.approvals || [];
      if (approvals.some(a => a.subId != null)) {
        const tagged = round2s(activeApprovals(it).filter(a => a.subId === subId).reduce((s, a) => s + a.qty, 0));
        return round2s(Math.min(tagged, ex));
      }
      const tot = totalSubExec(itemId);
      if (tot <= 0 || ex <= 0) return 0;
      return round2s(ex * Math.min(1, approvedOfItem(it) / tot));
    };
    // سعر مقاول الباطن لا يتجاوز سعر العقد للبند نفسه (لا يُدفع للمقاول أكثر مما يُطالَب به العميل)
    const storedSubMap = new Map((stored.subcontractors || []).map(s => [s.id, s]));
    const storedSubRate = (subId, itemId) => { const ss = storedSubMap.get(subId); const r = ss && (ss.items || []).find(i => i.itemId === itemId); return r ? Number(r.rate || 0) : null; };
    const subById = new Map((data.subcontractors || []).map(s => [s.id, s]));
    for (const sub of (data.subcontractors || [])) {
      for (const r of (sub.items || [])) {
        const s = storedItems.get(r.itemId);
        const cap = s ? Number(s.unitRate || 0) : null;
        const prev = storedSubRate(sub.id, r.itemId);
        // نمنع فقط رفع السعر الجديد فوق سعر العقد (نُبقي الأسعار القديمة كما هي)
        if (cap != null && Number(r.rate || 0) > cap + 0.01 && Number(r.rate || 0) !== prev) {
          return res.status(403).json({ error: 'سعر مقاول الباطن للبند ' + r.itemId + ' لا يمكن أن يتجاوز سعر العقد (' + cap + ')' });
        }
      }
    }
    // كمية معمّدة تراكمياً (من المخزّن غير المرفوض) نبدأ منها ونضيف المستخلصات الجديدة أثناء الفحص
    const claimedMap = {}; // subId|itemId -> qty
    (stored.subMustakhlasat || []).filter(m => m.status !== 'rejected').forEach(m => {
      (m.lines || []).forEach(l => { const k = m.subId + '|' + l.itemId; claimedMap[k] = (claimedMap[k] || 0) + (Number(l.currQty) || 0); });
    });
    const storedSubMus = new Map((stored.subMustakhlasat || []).map(m => [m.id, m]));
    const storedSubMusArr = stored.subMustakhlasat || [];
    // موقف تراكمي من المستخلصات المخزّنة (قبل هذا الحفظ) — يُستخدم لإعادة احتساب الحجز التراكمي واسترداد الدفعة المقدمة
    const subGrossCumulativeStored = (subId, extra) => round2s(storedSubMusArr.filter(m => m.subId === subId && m.status !== 'rejected').reduce((s, m) => s + (Number(m.gross) || 0), 0) + (Number(extra) || 0));
    const subRetentionHeldStored = subId => {
      const certs = storedSubMusArr.filter(m => m.subId === subId && m.status !== 'rejected');
      const held = certs.reduce((s, m) => s + (Number(m.retention) || 0), 0) - certs.reduce((s, m) => s + (Number(m.retentionReleased) || 0), 0);
      return Math.max(0, round2s(held));
    };
    const subAdvanceGrantedData = subId => round2s((data.subAdvances || []).filter(a => a.subId === subId && a.status === 'approved').reduce((s, a) => s + (Number(a.amount) || 0), 0));
    const subAdvanceRecoveredStored = subId => round2s(storedSubMusArr.filter(m => m.subId === subId && m.status !== 'rejected').reduce((s, m) => s + (Number(m.advanceRecovery) || 0), 0));
    const subAdvanceRemainingStored = subId => Math.max(0, round2s(subAdvanceGrantedData(subId) - subAdvanceRecoveredStored(subId)));
    for (const m of (Array.isArray(data.subMustakhlasat) ? data.subMustakhlasat : [])) {
      const s = storedSubMus.get(m.id);
      if (s) {
        // موجود مسبقاً: مدير المشروع لا يغيّر أي شيء فيه (حالة/اعتماد/صافي/إجمالي/بنود/خصومات/دفعات/حقول الشهادة الموسّعة)
        if (s.status !== m.status || s.approvedBy !== m.approvedBy || round2s(s.net) !== round2s(m.net) ||
            round2s(s.gross || 0) !== round2s(m.gross || 0) ||
            JSON.stringify(s.lines || []) !== JSON.stringify(m.lines || []) ||
            JSON.stringify(s.ded || {}) !== JSON.stringify(m.ded || {}) ||
            JSON.stringify(s.additions || {}) !== JSON.stringify(m.additions || {}) ||
            round2s(s.vat || 0) !== round2s(m.vat || 0) ||
            round2s(s.retention || 0) !== round2s(m.retention || 0) ||
            round2s(s.advanceRecovery || 0) !== round2s(m.advanceRecovery || 0) ||
            JSON.stringify(s.payments || []) !== JSON.stringify(m.payments || [])) {
          return res.status(403).json({ error: 'مدير المشروع لا يعدّل ولا يعتمد ولا يصرف مستخلصات مقاولي الباطن' });
        }
      } else {
        // جديد: يجب أن يكون submitted وبدون دفعات
        if (m.status !== 'submitted' || (m.payments || []).length) {
          return res.status(403).json({ error: 'مستخلص مقاول الباطن الجديد يبدأ بانتظار الاعتماد وبدون صرف' });
        }
        // الشهادة الختامية تُقفل حساب المقاول — لا شهادات دورية جديدة بعدها
        if (m.type === 'interim' && storedSubMusArr.some(x => x.subId === m.subId && x.type === 'final' && x.status !== 'rejected')) {
          return res.status(403).json({ error: 'صدرت شهادة ختامية لهذا المقاول مسبقاً — لا يمكن فتح شهادة دورية جديدة' });
        }
        // المرفقات إلزامية: المستخلص المعمول من الشركة واعتمادات الاستشاري (أرشيف المشروع)
        if (!(m.docs || []).some(d => d && d.url)) {
          return res.status(400).json({ error: 'مستخلص مقاول الباطن يتطلب إرفاق المستخلص المعمول من الشركة واعتمادات الاستشاري' });
        }
        // التحقق من صحة المبالغ: منع الخصومات/الإضافات السالبة ونسب خارج النطاق
        const ded = m.ded || {};
        for (const kk of ['materials', 'utilities', 'performance', 'equipment', 'backCharges', 'other']) {
          if (Number(ded[kk] || 0) < 0) return res.status(400).json({ error: 'لا يُسمح بخصومات سالبة في مستخلص مقاول الباطن' });
        }
        const additions = m.additions || {};
        if (Number(additions.materialsOnSite || 0) < 0 || Number(additions.extraWorks || 0) < 0) {
          return res.status(400).json({ error: 'لا يُسمح بإضافات سالبة في مستخلص مقاول الباطن' });
        }
        const retR = Number(m.retRate || 0);
        if (retR < 0 || retR > 100) return res.status(400).json({ error: 'نسبة حجز الجودة غير صحيحة' });
        const vatR = Number(m.vatRate || 0);
        if (vatR < 0 || vatR > 100) return res.status(400).json({ error: 'نسبة الضريبة غير صحيحة' });
        // فحص الكميات + مطابقة السعر + إعادة حساب الإجمالي والصافي على الخادم
        const sub = subById.get(m.subId);
        const agreedRate = itemId => { const r = sub && (sub.items || []).find(i => i.itemId === itemId); return r ? Number(r.rate || 0) : 0; };
        let grossCalc = 0;
        for (const l of (m.lines || [])) {
          const k = m.subId + '|' + l.itemId;
          const avail = round2s(subEligible(m.subId, l.itemId) - (claimedMap[k] || 0));
          if ((Number(l.currQty) || 0) > avail + 0.02) {
            return res.status(403).json({ error: 'كمية مقاول الباطن للبند ' + l.itemId + ' تتجاوز المنفّذ المعتمد — مُنع تلقائياً' });
          }
          if (Math.abs((Number(l.rate) || 0) - agreedRate(l.itemId)) > 0.01) {
            return res.status(400).json({ error: 'سعر البند ' + l.itemId + ' لا يطابق السعر المتفق مع مقاول الباطن' });
          }
          grossCalc += (Number(l.currQty) || 0) * agreedRate(l.itemId);
          claimedMap[k] = (claimedMap[k] || 0) + (Number(l.currQty) || 0);
        }
        grossCalc = round2s(grossCalc);
        const additionsTotal = round2s(Number(additions.materialsOnSite || 0) + Number(additions.extraWorks || 0));
        const dedTot = round2s(Number(ded.materials || 0) + Number(ded.utilities || 0) + Number(ded.performance || 0) + Number(ded.equipment || 0) + Number(ded.backCharges || 0) + Number(ded.other || 0));
        // حجز الضمان التراكمي: نسبة × إجمالي معتمد تراكمياً (شاملاً هذا المستخلص)، بسقف ضعف نسبة الحجز من القيمة
        // المعدّلة للعقد (إن أُدخلت)، ناقص المحتجز السابق ناقص أي إفراج (الشهادة الختامية فقط)
        let retentionCumulativeCalc = round2s(subGrossCumulativeStored(m.subId, grossCalc) * retR / 100);
        const subOriginal = sub ? Number(sub.originalValue || 0) : 0, subVariations = sub ? Number(sub.variations || 0) : 0;
        const adjustedValueCalc = round2s(subOriginal + subVariations);
        if (adjustedValueCalc > 0) {
          const retentionCeilingCalc = round2s(adjustedValueCalc * (retR * 2) / 100);
          if (retentionCumulativeCalc > retentionCeilingCalc) retentionCumulativeCalc = retentionCeilingCalc;
        }
        const retentionPreviousCalc = subRetentionHeldStored(m.subId);
        const retentionReleasedCalc = m.type === 'final' ? Number(m.retentionReleased || 0) : 0;
        if (retentionReleasedCalc < 0) return res.status(400).json({ error: 'قيمة الإفراج عن الضمان غير صحيحة' });
        const retentionCalc = Math.max(0, round2s(retentionCumulativeCalc - retentionPreviousCalc - retentionReleasedCalc));
        // استرداد الدفعة المقدمة: بنسبة بطاقة المقاول عادة، بحد أقصى الرصيد المتبقي — والشهادة الختامية تُقفل
        // كامل الرصيد المتبقي من الدفعة المقدمة بصرف النظر عن النسبة (تسوية نهائية للحساب)
        const advRate = sub ? Number(sub.advanceRecoveryRate || 0) : 0;
        const advanceRemainingBeforeCalc = subAdvanceRemainingStored(m.subId);
        const advanceRecoveryCalc = m.type === 'final' ? advanceRemainingBeforeCalc : (advRate > 0 ? round2s(Math.min(grossCalc * advRate / 100, advanceRemainingBeforeCalc)) : 0);
        if (Math.abs((Number(m.advanceRecovery) || 0) - advanceRecoveryCalc) > 0.02) {
          return res.status(400).json({ error: 'قيمة استرداد الدفعة المقدمة غير صحيحة' });
        }
        const vatCalc = m.vatApplicable ? round2s((grossCalc + additionsTotal) * vatR / 100) : 0;
        const invoiceTotalCalc = round2s(grossCalc + additionsTotal + vatCalc);
        const deductionsTotalCalc = round2s(retentionCalc + advanceRecoveryCalc + dedTot);
        const netCalc = round2s(invoiceTotalCalc - deductionsTotalCalc);
        if (Math.abs(round2s(m.gross || 0) - grossCalc) > 0.02) {
          return res.status(400).json({ error: 'إجمالي مستخلص مقاول الباطن لا يطابق (الكمية × السعر المتفق)' });
        }
        if (m.vatApplicable && Math.abs(round2s(m.vat || 0) - vatCalc) > 0.02) {
          return res.status(400).json({ error: 'قيمة ضريبة القيمة المضافة غير صحيحة' });
        }
        if (Math.abs(round2s(m.retention || 0) - retentionCalc) > 0.02) {
          return res.status(400).json({ error: 'قيمة حجز الضمان غير صحيحة (لا تطابق الاحتساب التراكمي)' });
        }
        if (Math.abs(round2s(m.net || 0) - netCalc) > 0.02) {
          return res.status(400).json({ error: 'صافي مستخلص مقاول الباطن غير صحيح (لا يطابق الإجمالي ناقص الحجز والخصومات)' });
        }
      }
    }
  }

  // تعديل/حذف بند قائم في جدول الكميات: للأدمن وحده — يُفرض هنا حتى لو تجاوز الواجهة.
  // الإضافة والاستيراد (بنود جديدة) والتقسيم الصالح (يحافظ على المجاميع) متاحة لغير الأدمن،
  // والكمية المنفذة والاعتمادات والمطالبات والعوائق تتغير عبر تبويباتها وتبقى خارج هذا الفحص.
  if (!isAdmin(req.user)) {
    const DEF_FIELDS = ['div', 'divAr', 'desc', 'unit', 'qtyPerVilla', 'totalQty', 'unitRate', 'scope', 'parentId', 'splitAt'];
    const defOf = it => JSON.stringify([...DEF_FIELDS.map(f => it[f] ?? null), it.predecessors || []]);
    const incomingById = new Map((data.boqItems || []).map(i => [i.id, i]));
    for (const st of (stored.boqItems || [])) {
      const it = incomingById.get(st.id);
      if (!it) return res.status(403).json({ error: 'boq_admin_only', itemId: st.id });
      if (splitIds.has(st.id)) continue; // تقسيم صالح: الأصل يُصفَّر كميته والأجزاء تحمل المجاميع
      if (defOf(st) !== defOf(it)) return res.status(403).json({ error: 'boq_admin_only', itemId: st.id });
    }
  }

  // الدفعات المقدمة لمقاول الباطن: الإضافة لمدير المشروع أو الأدمن فقط، والاعتماد/الرفض/الحذف للأدمن فقط،
  // وبيانات الدفعة (الوصف/الكمية/المبلغ/البند/التاريخ/مُنشئها) لا تتغيّر بعد إنشائها مهما كانت الصلاحية —
  // يُفرض هنا حتى لو تجاوز الواجهة (طلب مباشر للـ API)
  {
    const storedAdv = new Map((stored.subAdvances || []).map(a => [a.id, a]));
    const incomingAdv = Array.isArray(data.subAdvances) ? data.subAdvances : [];
    const incomingAdvIds = new Set(incomingAdv.map(a => a.id));
    for (const sid of storedAdv.keys()) {
      if (!incomingAdvIds.has(sid) && !isAdmin(req.user)) return res.status(403).json({ error: 'sub_advance_delete_admin_only' });
    }
    const coreOf = a => JSON.stringify([a.subId, a.description, Number(a.quantity) || 0, Number(a.amount) || 0, a.date, a.by]);
    for (const a of incomingAdv) {
      const s = storedAdv.get(a.id);
      if (s) {
        if (coreOf(s) !== coreOf(a)) return res.status(403).json({ error: 'sub_advance_immutable_fields' });
        if (s.status !== a.status || (s.decidedBy || null) !== (a.decidedBy || null) || (s.decidedAt || null) !== (a.decidedAt || null)) {
          if (!isAdmin(req.user)) return res.status(403).json({ error: 'sub_advance_decide_admin_only' });
          if (s.status !== 'pending') return res.status(403).json({ error: 'sub_advance_already_decided' });
          if (!['approved', 'rejected'].includes(a.status)) return res.status(403).json({ error: 'sub_advance_invalid_status' });
        }
      } else {
        if (req.user.role !== 'pm' && !isAdmin(req.user)) return res.status(403).json({ error: 'sub_advance_add_forbidden' });
        if (a.status !== 'pending' || a.decidedBy || a.decidedAt) return res.status(403).json({ error: 'sub_advance_must_start_pending' });
        if (!a.description || !String(a.description).trim()) return res.status(400).json({ error: 'sub_advance_description_required' });
        if (!(Number(a.amount) > 0)) return res.status(400).json({ error: 'sub_advance_amount_required' });
        if (Number(a.quantity) < 0) return res.status(400).json({ error: 'sub_advance_quantity_invalid' });
        if (!(data.subcontractors || []).some(sc => sc.id === a.subId)) return res.status(400).json({ error: 'sub_advance_unknown_subcontractor' });
      }
    }
  }

  // الاعتماد للأدمن وحده في كل الوحدات: اعتماد كميات الاستشاري (الاستلامات)، اعتماد/إرجاع المستخلصات (العميل والباطن)،
  // صرف مستخلصات الباطن، وطلبات التعديل. أي تغيير على هذه الحقول من غير الأدمن يُرفض هنا حتى لو تجاوز الواجهة.
  if (!isAdmin(req.user)) {
    const deny = (error, extra) => res.status(403).json(Object.assign({ error }, extra || {}));
    const storedItemsById = new Map((stored.boqItems || []).map(i => [i.id, i]));
    for (const it of (data.boqItems || [])) {
      if (splitIds.has(it.id)) continue; // تقسيم صالح يعيد توزيع الكميات المعتمدة على الأجزاء
      if (req.user.role === 'pm') continue; // مدير المشروع يعتمد الكميات مع الأدمن (استلامات الاستشاري)
      const s = storedItemsById.get(it.id);
      if (!s) {
        if ((it.approvals || []).length || (Number(it.approvedQty) || 0) > 0.001) return deny('approval_admin_only', { itemId: it.id });
        continue;
      }
      const oldApproved = s.approvedQty !== undefined ? (Number(s.approvedQty) || 0) : (Number(s.executedQty) || 0);
      if ((Number(it.approvedQty) || 0) > oldApproved + 0.001) return deny('approval_admin_only', { itemId: it.id });
      if (JSON.stringify(s.approvals || []) !== JSON.stringify(it.approvals || [])) return deny('approval_admin_only', { itemId: it.id });
    }
    const storedMus = new Map((stored.mustakhlasat || []).map(m => [m.id, m]));
    for (const m of (Array.isArray(data.mustakhlasat) ? data.mustakhlasat : [])) {
      const s = storedMus.get(m.id);
      if (['approved', 'rejected'].includes(m.status) && (!s || s.status !== m.status)) return deny('approval_admin_only', { id: m.id });
      if (s && (s.approvedBy || '') !== (m.approvedBy || '')) return deny('approval_admin_only', { id: m.id });
    }
    // اعتماد مستخلصات مقاولي الباطن: صاحب الشركة (العميل) أو الأدمن فقط. مدير المشروع/المشاريع يرفع فقط.
    // صرف المستخلص (تسجيل الدفعة ورفع إيصال التحويل البنكي): صاحب الشركة أو الأدمن أو الماليّة — كصفحة المصاريف.
    const isOwner = canAdminCompany(req.user, stored.companyId);
    const isFinance = req.user.role === 'finance';
    const postApprovalSt = st => st === 'approved' || st === 'paid'; // حالات ما بعد الاعتماد (يجوز الصرف منها)
    const storedSubMus = new Map((stored.subMustakhlasat || []).map(m => [m.id, m]));
    for (const m of (Array.isArray(data.subMustakhlasat) ? data.subMustakhlasat : [])) {
      const s = storedSubMus.get(m.id);
      const prevStatus = s ? s.status : null;
      // منح/تغيير الاعتماد أو الرفض: صاحب الشركة أو الأدمن فقط — عدا رجوع الماليّة من «مدفوع» إلى «معتمد» عند حذف دفعة.
      if (['approved', 'rejected'].includes(m.status) && (!s || s.status !== m.status) && !isOwner
          && !(isFinance && prevStatus === 'paid' && m.status === 'approved')) return deny('subcontractor_approval_owner_only', { id: m.id });
      if (s && (s.approvedBy || '') !== (m.approvedBy || '') && !isOwner) return deny('subcontractor_approval_owner_only', { id: m.id });
      // الدفعات (إضافة/تعديل/حذف سند الدفع ورفع إيصال التحويل): صاحب الشركة أو الأدمن أو الماليّة
      if (JSON.stringify(s ? (s.payments || []) : []) !== JSON.stringify(m.payments || []) && !isOwner && !isFinance) return deny('subcontractor_payment_owner_only', { id: m.id });
      // الماليّة تُعدّل الدفعات والحالة المترتبة عليها فقط — لا قيمة الاعتماد/الصافي/الإجمالي ولا بنود المستخلص، ولا تنشئ مستخلصاً جديداً
      if (isFinance && !isOwner) {
        if (!s) return deny('subcontractor_finance_payments_only', { id: m.id });
        const touchedCore = Math.abs((Number(s.approvedAmount) || 0) - (Number(m.approvedAmount) || 0)) > 0.01
          || Math.abs((Number(s.net) || 0) - (Number(m.net) || 0)) > 0.01
          || Math.abs((Number(s.gross) || 0) - (Number(m.gross) || 0)) > 0.01
          || (s.subId || null) !== (m.subId || null);
        if (touchedCore) return deny('subcontractor_finance_payments_only', { id: m.id });
        if (s.status !== m.status && !(postApprovalSt(s.status) && postApprovalSt(m.status))) return deny('subcontractor_finance_payments_only', { id: m.id });
      }
    }
    // الماليّة لا تحذف مستخلصاً قائماً
    if (isFinance && !isOwner) {
      const incIds = new Set((Array.isArray(data.subMustakhlasat) ? data.subMustakhlasat : []).map(m => m.id));
      for (const sm of (stored.subMustakhlasat || [])) if (!incIds.has(sm.id)) return deny('subcontractor_finance_payments_only', { id: sm.id });
    }
    // اعتماد عقد مقاول الباطن: صاحب الشركة (العميل) أو الأدمن فقط. مدير المشروع يرفع العقد ويرسله للإدارة.
    // (المقاول القديم بلا حقل حالة يُعتبر معتمداً — توافق رجعي)
    const storedSubs = new Map((stored.subcontractors || []).map(s => [s.id, s]));
    for (const sc of (Array.isArray(data.subcontractors) ? data.subcontractors : [])) {
      const old = storedSubs.get(sc.id);
      const oldApproved = old ? (old.status === undefined || old.status === 'approved') : false;
      const newApproved = (sc.status === undefined || sc.status === 'approved');
      if (newApproved && !oldApproved && !isOwner) return deny('subcontractor_approval_owner_only', { id: sc.id });
      if (old && (old.approvedBy || '') !== (sc.approvedBy || '') && !isOwner) return deny('subcontractor_approval_owner_only', { id: sc.id });
    }
    const storedReqs = new Map((stored.editRequests || []).map(r => [r.id, r]));
    for (const r of (Array.isArray(data.editRequests) ? data.editRequests : [])) {
      const s = storedReqs.get(r.id);
      if (s) {
        if (s.status !== r.status || !!s.clientApproved !== !!r.clientApproved || !!s.pmoApproved !== !!r.pmoApproved) return deny('approval_admin_only', { id: r.id });
      } else if (r.status !== 'pending' || r.clientApproved || r.pmoApproved) {
        return deny('edit_request_must_start_pending');
      }
    }
  }

  const p = { ...data, managerUserId, companyId, id, version: stored.version + 1 };
  saveProject(p);
  res.json({ version: p.version });

  // تكامل خارجي: عند إنشاء مستخلص جديد، أرسله إلى Bassir ERP (لا يوقف الحفظ)
  try {
    const oldIds = new Set((stored.mustakhlasat || []).map(x => x.id));
    (p.mustakhlasat || []).forEach(mus => {
      if (!oldIds.has(mus.id)) setImmediate(() => pushMustakhlasToBassir(companyId, p, mus));
    });
  } catch (e) { /* لا يؤثر على الحفظ */ }
});

app.delete('/api/projects/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const stored = loadProject(id);
  if (!stored) return res.status(404).json({ error: 'project_not_found' });
  if (!canAdminCompany(req.user, stored.companyId)) return res.status(403).json({ error: 'delete_project_denied' });
  fs.unlinkSync(projectFile(id));
  res.json({ ok: true });
});

// ---------- فريق المشروع وصلاحياته (عرض/إضافة/تعديل/حذف لكل صفحة لكل عضو) ----------
// ضبط الفريق صلاحية صاحب الشركة (أو الأدمن) — نفس مستوى صلاحية إنشاء/حذف المشروع وتعيين مديره
function sanitizePerms(raw) {
  const out = {};
  PAGES.forEach(pg => {
    const r = (raw || {})[pg];
    if (!r) return;
    out[pg] = { view: !!r.view, add: !!r.add, edit: !!r.edit, delete: !!r.delete };
  });
  return out;
}
app.get('/api/projects/:id/team', auth, (req, res) => {
  const p = loadProject(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'project_not_found' });
  if (!canAccessProject(req.user, p)) return res.status(403).json({ error: 'no_project_access' });
  if (!canAdminCompany(req.user, p.companyId)) return res.status(403).json({ error: 'team_manage_denied' });
  const users = new Map(loadUsers().map(u => [u.id, u]));
  const team = (p.team || []).map(m => {
    const u = users.get(m.userId);
    return { userId: m.userId, addedAt: m.addedAt, permissions: m.permissions, user: u ? sanitizeUser(u) : null };
  });
  res.json({ team, managerUserId: p.managerUserId || null });
});
app.post('/api/projects/:id/team', auth, (req, res) => {
  const p = loadProject(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'project_not_found' });
  if (!canAdminCompany(req.user, p.companyId)) return res.status(403).json({ error: 'team_manage_denied' });
  const userId = Number((req.body || {}).userId);
  const target = loadUsers().find(u => u.id === userId);
  if (!target) return res.status(404).json({ error: 'user_not_found' });
  if (target.companyId !== p.companyId) return res.status(400).json({ error: 'user_not_in_company' });
  p.team = p.team || [];
  if (p.team.some(m => m.userId === userId)) return res.status(400).json({ error: 'already_team_member' });
  p.team.push({ userId, addedAt: new Date().toISOString(), permissions: sanitizePerms((req.body || {}).permissions) });
  p.version = (p.version || 1) + 1;
  saveProject(p);
  res.json({ ok: true, team: p.team });
});
app.patch('/api/projects/:id/team/:userId', auth, (req, res) => {
  const p = loadProject(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'project_not_found' });
  if (!canAdminCompany(req.user, p.companyId)) return res.status(403).json({ error: 'team_manage_denied' });
  const userId = Number(req.params.userId);
  const m = (p.team || []).find(x => x.userId === userId);
  if (!m) return res.status(404).json({ error: 'not_team_member' });
  m.permissions = sanitizePerms((req.body || {}).permissions);
  p.version = (p.version || 1) + 1;
  saveProject(p);
  res.json({ ok: true, team: p.team });
});
app.delete('/api/projects/:id/team/:userId', auth, (req, res) => {
  const p = loadProject(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'project_not_found' });
  if (!canAdminCompany(req.user, p.companyId)) return res.status(403).json({ error: 'team_manage_denied' });
  const userId = Number(req.params.userId);
  p.team = (p.team || []).filter(m => m.userId !== userId);
  p.version = (p.version || 1) + 1;
  saveProject(p);
  res.json({ ok: true, team: p.team });
});

// ---------- المستخدمون ----------
app.get('/api/users', auth, (req, res) => res.json(visibleUsers(req.user).map(sanitizeUser)));

app.post('/api/users', auth, (req, res) => {
  const { username, name, role, password, companyId, phone } = req.body || {};
  const un = String(username || '').trim();
  if (!un || !name || !password) return res.status(400).json({ error: 'fill_username_name_password' });
  if (String(password).length < 4) return res.status(400).json({ error: 'password_too_short' });
  let newRole = ROLES.includes(role) ? role : 'pm';
  let newCompanyId = null;
  if (isAdmin(req.user)) {
    newCompanyId = newRole === 'admin' ? null : Number(companyId) || null;
    if (newRole !== 'admin' && (!newCompanyId || !loadCompanies().some(c => c.id === newCompanyId)))
      return res.status(400).json({ error: 'invalid_company_for_user' });
  } else if (req.user.role === 'client') {
    // العميل يضيف موظفي شركته فقط (مدير مشاريع / مدير مشروع / الماليّة)
    if (!['pmo','pm','finance'].includes(newRole)) return res.status(403).json({ error: 'client_role_restriction' });
    newCompanyId = req.user.companyId;
  } else {
    return res.status(403).json({ error: 'create_user_denied' });
  }
  let newPhone = '';
  if (phone !== undefined && String(phone).trim()) {
    newPhone = normalizePhone(phone);
    if (!isValidPhone(newPhone)) return res.status(400).json({ error: 'invalid_phone' });
  }
  const users = loadUsers();
  if (users.some(u => u.username === un)) return res.status(400).json({ error: 'username_taken' });
  const u = { id: nextId(), username: un, name: String(name).trim(), role: newRole, companyId: newCompanyId, phone: newPhone, hash: bcrypt.hashSync(String(password), 10) };
  users.push(u);
  saveUsers(users);
  res.json(sanitizeUser(u));
});

app.put('/api/users/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const users = loadUsers();
  const u = users.find(x => x.id === id);
  if (!u) return res.status(404).json({ error: 'user_not_found' });
  if (!canManageUser(req.user, u)) return res.status(403).json({ error: 'no_user_access' });
  const { name, role, password, phone } = req.body || {};
  if (name) u.name = String(name).trim();
  if (req.body && req.body.phone !== undefined) u.phone = String(req.body.phone || '').trim();
  if (role && ROLES.includes(role)) {
    const allowed = isAdmin(req.user) ? ROLES : ['pmo','pm','finance'];
    if (!allowed.includes(role)) return res.status(403).json({ error: 'cannot_grant_role' });
    if (u.role === 'admin' && role !== 'admin' && users.filter(x => x.role === 'admin').length <= 1)
      return res.status(400).json({ error: 'cannot_demote_last_admin' });
    u.role = role;
    if (role === 'admin') u.companyId = null;
  }
  if (password) {
    if (String(password).length < 4) return res.status(400).json({ error: 'password_too_short' });
    u.hash = bcrypt.hashSync(String(password), 10);
  }
  if (phone !== undefined) {
    const np = String(phone).trim();
    if (!np) { u.phone = ''; }
    else {
      const norm = normalizePhone(np);
      if (!isValidPhone(norm)) return res.status(400).json({ error: 'invalid_phone' });
      u.phone = norm;
    }
  }
  saveUsers(users);
  res.json(sanitizeUser(u));
});

app.delete('/api/users/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const users = loadUsers();
  const u = users.find(x => x.id === id);
  if (!u) return res.status(404).json({ error: 'user_not_found' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'cannot_delete_self' });
  if (!canManageUser(req.user, u)) return res.status(403).json({ error: 'no_user_access' });
  if (u.role === 'admin' && users.filter(x => x.role === 'admin').length <= 1)
    return res.status(400).json({ error: 'cannot_delete_last_admin' });
  listProjects().forEach(p => {
    if (p.managerUserId === id) { p.managerUserId = null; p.version++; saveProject(p); }
  });
  saveUsers(users.filter(x => x.id !== id));
  res.json({ ok: true });
});

// ---------- قاعدة بيانات الأسعار والعروض ----------
// نطاق: كل شركة لها قاعدتها. الأدمن يحدد الشركة عبر ?companyId، وغيره شركته.
function pricedbCompanyOf(req) {
  if (isAdmin(req.user)) {
    const q = Number(req.query.companyId || req.body && req.body.companyId);
    return q || (loadCompanies()[0] ? loadCompanies()[0].id : null);
  }
  return req.user.companyId || null;
}
const canEditPricedb = u => ['admin', 'client', 'pmo'].includes(u.role);
// المقاولون من الباطن: يُسمح لمدير المشروع (pm) أيضاً بالإضافة/التعديل — لا يتضمن أسعاراً أو بيانات مالية
// (بخلاف قاعدة الأسعار)، والهدف تمكينه من إضافة مقاول جديد فوراً عند تسجيل يومية إنتاجية ميدانية
const canEditContractors = u => ['admin', 'client', 'pmo', 'pm'].includes(u.role);

app.get('/api/pricedb', auth, (req, res) => {
  const companyId = pricedbCompanyOf(req);
  if (!companyId) return res.json({ companyId: null, version: 0, seq: 1000, offers: [], items: [], canEdit: false });
  res.json({ ...loadPricedb(companyId), companyId, canEdit: canEditPricedb(req.user) });
});

app.put('/api/pricedb', auth, (req, res) => {
  if (!canEditPricedb(req.user)) return res.status(403).json({ error: 'pmo_or_above_required' });
  const companyId = pricedbCompanyOf(req);
  if (!companyId) return res.status(400).json({ error: 'no_company_selected' });
  const { baseVersion, data } = req.body || {};
  if (!data) return res.status(400).json({ error: 'data_incomplete' });
  const stored = loadPricedb(companyId);
  if (Number(baseVersion) !== stored.version) return res.status(409).json({ error: 'conflict', version: stored.version });
  const db = { version: stored.version + 1, seq: data.seq || stored.seq, offers: data.offers || [], items: data.items || [] };
  savePricedb(companyId, db);
  res.json({ version: db.version });
});

app.post('/api/pricedb/seed', auth, (req, res) => {
  if (!canEditPricedb(req.user)) return res.status(403).json({ error: 'pmo_or_above_required' });
  const companyId = pricedbCompanyOf(req);
  if (!companyId) return res.status(400).json({ error: 'no_company_selected' });
  const existing = loadPricedb(companyId);
  if ((existing.offers || []).length || (existing.items || []).length) {
    if (!req.body || !req.body.force) return res.status(400).json({ error: 'pricedb_not_empty' });
  }
  const db = seedPricedb(companyId);
  if (db.error) return res.status(500).json(db);
  res.json({ ...db, companyId, canEdit: true });
});

// رفع ملفات العروض (PDF/صور) لقاعدة الأسعار — تخزن تحت uploads/pricedb/<companyId>
app.post('/api/pricedb/upload', auth, (req, res) => {
  if (!canEditPricedb(req.user)) return res.status(403).json({ error: 'pmo_or_above_required' });
  const companyId = pricedbCompanyOf(req);
  if (!companyId) return res.status(400).json({ error: 'no_company_selected' });
  const up = decodeUpload(req.body && req.body.dataUrl);
  if (up.reason === 'format') return res.status(400).json({ error: 'unsupported_file_format' });
  if (up.reason === 'size') return res.status(400).json({ error: 'file_too_large' });
  const { mime: pmime, buf } = up;
  const ext = pmime === 'application/pdf' ? 'pdf' : (pmime === 'image/jpeg' ? 'jpg' : pmime.split('/')[1]);
  const file = crypto.randomBytes(14).toString('hex') + '.' + ext;
  const dir = path.join(UPLOADS_DIR, 'pricedb', String(companyId));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), buf);
  res.json({ url: '/uploads/pricedb/' + companyId + '/' + file });
});

// ---------- المقاولون من الباطن ----------
// نطاق: كل شركة لها قائمتها (مثل قاعدة الأسعار). الجميع يقرأ (لاختيار من نفّذ العمل عند تسجيل الإنتاجية)،
// والإضافة/التعديل/الحذف لمدير المشروع (pm) فأعلى — أوسع من قاعدة الأسعار لأنها لا تحمل بيانات مالية
app.get('/api/contractors', auth, (req, res) => {
  const companyId = pricedbCompanyOf(req);
  if (!companyId) return res.json({ companyId: null, version: 0, seq: 1000, contractors: [], canEdit: false });
  res.json({ ...loadContractors(companyId), companyId, canEdit: canEditContractors(req.user) });
});

app.put('/api/contractors', auth, (req, res) => {
  if (!canEditContractors(req.user)) return res.status(403).json({ error: 'pm_or_above_required' });
  const companyId = pricedbCompanyOf(req);
  if (!companyId) return res.status(400).json({ error: 'no_company_selected' });
  const { baseVersion, data } = req.body || {};
  if (!data) return res.status(400).json({ error: 'data_incomplete' });
  const stored = loadContractors(companyId);
  if (Number(baseVersion) !== stored.version) return res.status(409).json({ error: 'conflict', version: stored.version });
  const db = { version: stored.version + 1, seq: data.seq || stored.seq, contractors: data.contractors || [] };
  saveContractors(companyId, db);
  res.json({ version: db.version });
});

// ---------- صور الموقع ----------
// الرفع: JSON بصيغة dataURL (الواجهة تضغط الصورة قبل الإرسال)
// أسماء الملفات عشوائية غير قابلة للتخمين، وتُخدم من /uploads
app.post('/api/projects/:id/photos', auth, (req, res) => {
  const id = Number(req.params.id);
  const stored = loadProject(id);
  if (!stored) return res.status(404).json({ error: 'project_not_found' });
  if (!canAccessProject(req.user, stored)) return res.status(403).json({ error: 'no_project_access' });
  const up = decodeUpload(req.body && req.body.dataUrl);
  if (up.reason === 'format') return res.status(400).json({ error: 'unsupported_image_format' });
  if (up.reason === 'size') return res.status(400).json({ error: 'image_too_large' });
  const { mime: pmime, buf } = up;
  const gU = SAAS.guards.upload(stored, buf.length);
  if (!gU.ok) return res.status(gU.code).json({ error: gU.error, billing: '/billing' });
  const ext = pmime === 'application/pdf' ? 'pdf' : (pmime === 'image/jpeg' ? 'jpg' : pmime.split('/')[1]);
  const file = crypto.randomBytes(14).toString('hex') + '.' + ext;
  const dir = path.join(UPLOADS_DIR, String(id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), buf);
  res.json({ url: '/uploads/' + id + '/' + file });
});

app.delete('/api/projects/:id/photos/:file', auth, (req, res) => {
  const id = Number(req.params.id);
  const stored = loadProject(id);
  if (!stored) return res.status(404).json({ error: 'project_not_found' });
  if (!canAccessProject(req.user, stored)) return res.status(403).json({ error: 'no_access' });
  const file = String(req.params.file);
  if (!/^[a-f0-9]{28}\.(jpg|png|webp|pdf)$/.test(file)) return res.status(400).json({ error: 'invalid_filename' });
  const fp = path.join(UPLOADS_DIR, String(id), file);
  if (fs.existsSync(fp)) fs.unlinkSync(fp);
  res.json({ ok: true });
});

app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '30d', immutable: true }));

// ---------- تكامل Bassir ERP ----------
function integrationCompanyOf(req) {
  if (isAdmin(req.user)) return Number(req.query.companyId || (req.body && req.body.companyId)) || (loadCompanies()[0] ? loadCompanies()[0].id : null);
  return req.user.companyId || null;
}
app.get('/api/integration', auth, (req, res) => {
  if (!['admin', 'client', 'pmo'].includes(req.user.role)) return res.status(403).json({ error: 'pmo_or_above_required' });
  const companyId = integrationCompanyOf(req);
  if (!companyId) return res.json({ companyId: null, bassir: redactIntegration({}) });
  res.json({ companyId, bassir: redactIntegration(companyIntegration(companyId)), canEdit: canAdminCompany(req.user, companyId) });
});
app.put('/api/integration', auth, (req, res) => {
  const companyId = integrationCompanyOf(req);
  if (!companyId) return res.status(400).json({ error: 'no_company_selected' });
  if (!canAdminCompany(req.user, companyId)) return res.status(403).json({ error: 'integration_edit_denied' });
  const body = (req.body && req.body.bassir) || {};
  const all = loadIntegrations();
  if (!all[companyId]) all[companyId] = { bassir: {} };
  const cur = all[companyId].bassir || {};
  cur.enabled = !!body.enabled;
  if (body.url !== undefined) cur.url = String(body.url || '').trim();
  if (body.authHeader !== undefined) cur.authHeader = String(body.authHeader || 'Authorization').trim() || 'Authorization';
  if (body.authPrefix !== undefined) cur.authPrefix = String(body.authPrefix || '');
  // تحديث المفتاح فقط إذا أُرسل نص جديد (فارغ = إبقاء القديم)
  if (typeof body.apiKey === 'string' && body.apiKey.length) cur.apiKey = body.apiKey;
  if (body.clearKey) cur.apiKey = '';
  all[companyId].bassir = cur;
  saveIntegrations(all);
  res.json({ ok: true, bassir: redactIntegration(cur) });
});
// إرسال طلب تجريبي للتأكد من الاتصال
app.post('/api/integration/test', auth, async (req, res) => {
  const companyId = integrationCompanyOf(req);
  if (!companyId || !canAdminCompany(req.user, companyId)) return res.status(403).json({ error: 'integration_edit_denied' });
  const cfg = companyIntegration(companyId);
  if (!cfg.url) return res.status(400).json({ error: 'integration_url_required' });
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers[cfg.authHeader || 'Authorization'] = (cfg.authPrefix !== undefined ? cfg.authPrefix : 'Bearer ') + cfg.apiKey;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(cfg.url, { method: 'POST', headers, body: JSON.stringify({ event: 'ping', source: 'azoom-project-tracking', sentAt: new Date().toISOString() }), signal: ctrl.signal });
    clearTimeout(t);
    setIntegrationStatus(companyId, (r.ok ? 'test successful' : 'test failed — HTTP ' + r.status) + ' @ ' + new Date().toLocaleString('en-GB'));
    res.json({ ok: r.ok, status: r.status });
  } catch (e) {
    setIntegrationStatus(companyId, 'test error: ' + (e && e.message ? e.message : 'connection failed'));
    res.status(502).json({ error: 'integration_test_failed', detail: e && e.message ? e.message : '' });
  }
});

// ---------- إعداد تذكير الواتساب اليومي ----------
app.get('/api/whatsapp', auth, (req, res) => {
  if (!['admin', 'client', 'pmo'].includes(req.user.role)) return res.status(403).json({ error: 'صلاحية الإدارة' });
  res.json({ config: redactWhatsapp(loadWhatsapp()), canEdit: ['admin', 'client'].includes(req.user.role) });
});
app.put('/api/whatsapp', auth, (req, res) => {
  if (!['admin', 'client'].includes(req.user.role)) return res.status(403).json({ error: 'تعديل الإعداد صلاحية أدمن النظام أو العميل' });
  const b = req.body || {}; const c = loadWhatsapp();
  c.enabled = !!b.enabled;
  if (b.instanceId !== undefined) c.instanceId = String(b.instanceId || '').trim();
  if (b.senderNumber !== undefined) c.senderNumber = String(b.senderNumber || '').trim();
  if (b.base !== undefined) c.base = String(b.base || 'https://api.ultramsg.com').trim() || 'https://api.ultramsg.com';
  if (b.hour !== undefined) c.hour = Math.max(0, Math.min(23, Number(b.hour) || 15));
  if (typeof b.token === 'string' && b.token.length) c.token = b.token; // يُحدّث فقط عند إرسال توكن جديد
  if (b.clearToken) c.token = '';
  saveWhatsapp(c);
  res.json({ ok: true, config: redactWhatsapp(c) });
});
app.post('/api/whatsapp/test', auth, async (req, res) => {
  if (!['admin', 'client'].includes(req.user.role)) return res.status(403).json({ error: 'صلاحية الإدارة' });
  const cfg = loadWhatsapp();
  if (!cfg.instanceId || !cfg.token) return res.status(400).json({ error: 'أكمل إعداد UltraMsg (المعرف والتوكن)' });
  const to = (req.body && req.body.to) || cfg.senderNumber;
  const r = await sendWhatsappMessage(cfg, to, 'رسالة تجريبية من نظام زمام ✅\n\n' + reminderBody('(تجربة)'));
  const fresh = loadWhatsapp();
  fresh.lastStatus = 'اختبار: ' + (r.ok ? 'نجح' : 'فشل — ' + (r.error || ('HTTP ' + r.status))) + ' @ ' + new Date().toISOString();
  saveWhatsapp(fresh);
  res.json(r);
});
app.post('/api/whatsapp/run-now', auth, async (req, res) => {
  if (!['admin', 'client'].includes(req.user.role)) return res.status(403).json({ error: 'صلاحية الإدارة' });
  const r = await runDailyReminders('تشغيل يدوي');
  res.json(r);
});

// ---------- نسخ احتياطي واستعادة ----------
app.get('/api/backup', auth, adminOnly, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="azoom-backup-' + new Date().toISOString().slice(0, 10) + '.json"');
  const pricedbs = loadCompanies().map(c => ({ companyId: c.id, db: loadPricedb(c.id) }));
  const contractorsAll = loadCompanies().map(c => ({ companyId: c.id, db: loadContractors(c.id) }));
  res.json({ exportedAt: new Date().toISOString(), projects: listProjects(), users: loadUsers().map(sanitizeUser), companies: loadCompanies(), pricedbs, contractors: contractorsAll });
});

app.post('/api/restore', auth, adminOnly, (req, res) => {
  const incoming = req.body && req.body.projects;
  if (!Array.isArray(incoming) || !incoming.length) return res.status(400).json({ error: 'no_projects_in_file' });
  const userIds = new Set(loadUsers().map(u => u.id));
  // حذف المشاريع الحالية ثم إنشاء المستوردة بمعرفات جديدة
  listProjects().forEach(p => fs.unlinkSync(projectFile(p.id)));
  const companyIds = new Set(loadCompanies().map(c => c.id));
  const fallbackCompany = loadCompanies()[0] ? loadCompanies()[0].id : 1;
  const created = incoming.map(raw => {
    const { id, version, ...data } = raw;
    if (data.managerUserId && !userIds.has(data.managerUserId)) data.managerUserId = null;
    if (!data.companyId || !companyIds.has(data.companyId)) data.companyId = fallbackCompany;
    const p = { ...data, id: nextId(), version: 1 };
    saveProject(p);
    return p.id;
  });
  res.json({ ok: true, count: created.length });
});

// ---------- الواجهة ----------
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not found' });
  if (req.path.startsWith('/uploads/')) return res.status(404).end();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log('ZIMAM — نظام إدارة المستخلصات يعمل على المنفذ ' + PORT);
  console.log('مجلد البيانات: ' + DATA_DIR + ' (خذ منه نسخاً احتياطية دورية)');
});
