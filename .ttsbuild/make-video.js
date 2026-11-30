// Records the Bassir system walkthrough (silent) with Arabic caption overlays.
// Reads per-section audio durations from durs.json (produced by the TTS step) so
// each section is long enough for its narration clip. Writes offsets.json (ms from
// recording start, per section) and the webm path. See .ttsbuild/README.md.
//
// Env: HOST (default http://127.0.0.1:PORT), PORT (default 4330), OUTDIR (default /tmp/ttsvid).
const fs = require('fs');
const http = require('http');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) { ({ chromium } = require('playwright-core')); }

const PORT = process.env.PORT || 4330;
const B = process.env.HOST || ('http://127.0.0.1:' + PORT);
const OUTDIR = process.env.OUTDIR || '/tmp/ttsvid';
const DURS = JSON.parse(fs.readFileSync(__dirname + '/durs.json', 'utf8'));

// Auto-detect the pre-installed Chromium; fall back to Playwright's bundled one.
function findChrome() {
  try {
    const base = '/opt/pw-browsers';
    const dir = fs.readdirSync(base).filter(d => /^chromium-\d/.test(d)).sort().pop();
    if (dir) { const p = base + '/' + dir + '/chrome-linux64/chrome'; if (fs.existsSync(p)) return p; }
  } catch (e) {}
  return undefined; // let Playwright use its default
}

function req(m, p, b, t) { return new Promise((res, rej) => { const d = b ? JSON.stringify(b) : null; const r = http.request(B + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, t ? { Authorization: 'Bearer ' + t } : {}) }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { try { res({ status: x.statusCode, d: JSON.parse(s || '{}') }); } catch (e) { res({ status: x.statusCode, d: {} }); } }); }); r.on('error', rej); if (d) r.write(d); r.end(); }); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUTDIR, { recursive: true });
  const tok = (await req('POST', '/api/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin123' })).d.token;
  const cid = (await req('POST', '/api/companies', { name: 'شركة بصير للمقاولات' }, tok)).d.id;
  const pid = (await req('POST', '/api/projects', { data: {
    companyId: cid,
    info: { name: 'مشروع فلل الحرس الوطني', client: 'وزارة الحرس الوطني', consultant: 'مكتب الاستشارات الهندسية', contractor: 'شركة بصير للمقاولات', unitLabel: 'فيلا', unitsTitle: 'الفلل', vatRate: 15, retentionRate: 5, advanceRate: 10 },
    boqItems: [
      { id: 'PT', div: 'DIV 9', desc: 'أعمال الدهانات الداخلية', unit: 'م2', totalQty: 2000, unitRate: 25, executedQty: 1500, claimedQty: 0 },
      { id: 'PL', div: 'DIV 9', desc: 'أعمال اللياسة', unit: 'م2', totalQty: 1500, unitRate: 30, executedQty: 800, claimedQty: 0 },
      { id: 'BL', div: 'DIV 4', desc: 'أعمال البلوك', unit: 'م2', totalQty: 1000, unitRate: 40, executedQty: 600, claimedQty: 0 }
    ],
    subcontractors: [ { id: 1, name: 'مقاول الدهانات', status: 'approved' }, { id: 2, name: 'مؤسسة البناء المتين', status: 'approved' } ],
    villas: [ { no: '455', sheet: 'القطاع أ' }, { no: '403', sheet: 'القطاع ب' }, { no: '500', sheet: 'القطاع ج' } ],
    workLogs: [
      { id: 201, date: '2026-11-25', crew: 'فرقة الدهانات', itemId: 'PT', subId: 1, villaNo: '455', qty: 400, workers: 5 },
      { id: 202, date: '2026-11-26', crew: 'عمالة ذاتية', itemId: 'PT', subId: null, villaNo: '403', qty: 400, workers: 5 },
      { id: 203, date: '2026-11-27', crew: 'عمالة ذاتية', itemId: 'PL', subId: null, villaNo: '500', qty: 300, workers: 4 }
    ],
    mustakhlasat: [ { id: 301, no: 'MUS-001', date: '2026-11-28', status: 'approved', by: 'مدير المشروع', vatRate: 15, retRate: 5, advRate: 10, gross: 22000, vat: 3300, retention: 1100, advance: 2200, net: 22000, lines: [ { itemId: 'PT', desc: 'أعمال الدهانات الداخلية', unit: 'م2', rate: 25, prevQty: 100, currQty: 400, cumQty: 500, amount: 10000 }, { itemId: 'BL', desc: 'أعمال البلوك', unit: 'م2', rate: 40, prevQty: 0, currQty: 300, cumQty: 300, amount: 12000 } ], payments: [], attachments: [] } ],
    subMustakhlasat: [], editRequests: [], subAlerts: [], blockerLog: []
  } }, tok)).d.id;

  const e1 = (await req('POST', '/api/projects/' + pid + '/expenses', { type: 'material', amount: 222432, vatRate: 0, description: 'مواد دهانات داخلية', supplier: 'شركة الدهانات الحديثة', boqItemId: 'PT', materialQty: 250 }, tok)).d.expense.id;
  await req('POST', '/api/projects/' + pid + '/expenses/' + e1 + '/review', { approvalStatus: 'approved_partial', approvedAmount: 55000 }, tok);
  await req('POST', '/api/projects/' + pid + '/expenses', { type: 'other', amount: 18000, vatRate: 0, description: 'إيجار معدات', supplier: 'مؤسسة التأجير' }, tok);

  const W = '/api/projects/' + pid + '/warehouse';
  const paint = (await req('POST', W + '/materials', { name: 'دهان بلاستيك', unit: 'لتر' }, tok)).d.material.id;
  const cement = (await req('POST', W + '/materials', { name: 'إسمنت', unit: 'كيس' }, tok)).d.material.id;
  await req('POST', W + '/receipts', { materialId: paint, qty: 200, supplier: 'مؤسسة الدهانات', date: '2026-11-20' }, tok);
  await req('POST', W + '/receipts', { materialId: cement, qty: 500, supplier: 'مصنع الإسمنت', date: '2026-11-21' }, tok);
  await req('POST', W + '/issues', { materialId: paint, qty: 160, bearer: 'sub', subId: 1, boqItemId: 'PT', villaNo: '455', date: '2026-11-25' }, tok);
  await req('POST', W + '/issues', { materialId: paint, qty: 40, bearer: 'own', boqItemId: 'PT', villaNo: '403', date: '2026-11-26' }, tok);
  await req('POST', W + '/issues', { materialId: cement, qty: 300, bearer: 'sub', subId: 2, boqItemId: 'BL', villaNo: '500', date: '2026-11-22' }, tok);
  await req('POST', '/api/projects/' + pid + '/matprod/std-rate', { itemId: 'PT', materialId: paint, rate: 0.25 }, tok);

  const launchOpts = { args: ['--no-sandbox'] };
  const chrome = findChrome(); if (chrome) launchOpts.executablePath = chrome;
  const browser = await chromium.launch(launchOpts);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, recordVideo: { dir: OUTDIR, size: { width: 1280, height: 800 } } });
  await ctx.addInitScript((a) => { try { localStorage.setItem('azoom_token', a.t); localStorage.setItem('azoom_proj', String(a.pid)); localStorage.setItem('azoom_lang', 'ar'); } catch (e) {} }, { t: tok, pid });
  const page = await ctx.newPage();

  async function caption(step, title, sub) {
    await page.evaluate(({ step, title, sub }) => {
      let bar = document.getElementById('__cap');
      if (!bar) {
        bar = document.createElement('div'); bar.id = '__cap';
        bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:999999;background:linear-gradient(0deg,rgba(6,12,22,0.97),rgba(6,12,22,0.86));border-top:2px solid #2bb3c0;padding:14px 22px;font-family:Tahoma,Arial,sans-serif;direction:rtl;color:#eaf2f6;display:flex;align-items:center;gap:16px';
        const badge = document.createElement('div'); badge.id = '__capb'; badge.style.cssText = 'flex:none;width:46px;height:46px;border-radius:12px;background:#2bb3c0;color:#06222b;font-weight:800;font-size:18px;display:flex;align-items:center;justify-content:center';
        const txt = document.createElement('div'); txt.style.cssText = 'flex:1';
        const t = document.createElement('div'); t.id = '__capt'; t.style.cssText = 'font-size:21px;font-weight:800;color:#8fe3ef';
        const s = document.createElement('div'); s.id = '__caps'; s.style.cssText = 'font-size:15px;color:#cfe0e8;margin-top:3px;line-height:1.5';
        txt.appendChild(t); txt.appendChild(s); bar.appendChild(badge); bar.appendChild(txt);
        document.documentElement.appendChild(bar);
      }
      document.getElementById('__capb').textContent = step;
      document.getElementById('__capt').textContent = title;
      document.getElementById('__caps').textContent = sub || '';
    }, { step, title, sub }).catch(() => {});
  }
  function frame(re) { return page.frames().find(f => re.test(f.url())); }
  async function inFrame(re, fn) { const f = frame(re); if (f) { try { await f.evaluate(fn); } catch (e) {} } }

  await page.goto(B + '/', { waitUntil: 'domcontentloaded' });
  await sleep(3000);
  try { await page.evaluate((pid) => { if (typeof switchProject === 'function') switchProject(pid); }, pid); } catch (e) {}
  await page.evaluate(() => { if (typeof switchTab === 'function') switchTab('dashboard'); });
  await sleep(1200);

  const t0 = Date.now();
  const offsets = {};
  async function section(idx, step, title, sub, before) {
    if (before) { await before(); }
    offsets[idx] = Date.now() - t0;
    await caption(step, title, sub);
    await sleep(Math.round((DURS[idx] || 6) * 1000) + 900);
  }

  await section(0, 'ب', 'نظام بصير لإدارة المشاريع — دليل مدير المشروع', 'نظرة سريعة على كل ما تحتاجه لإدارة مشروعك من مكان واحد.');
  await section(1, '1', 'لوحة التحكم', 'ملخّص المشروع: الإنتاجية المعتمدة، التكاليف، الربح أو الخسارة، والتنبيهات.');
  await section(2, '2', 'جدول الكميات (BOQ)', 'بنود العقد وكمياتها وأسعارها، والكمية المنفّذة من كل بند.', async () => { await page.evaluate(() => switchTab('items')); await sleep(700); });
  await section(3, '3', 'المستخلصات', 'أنشئ مستخلص الأعمال المنفّذة، واعتمده وطباعته — بالتاريخ الهجري والميلادي.', async () => { await page.evaluate(() => switchTab('invoice')); await sleep(700); });
  await section(4, '4', 'الإنتاجية اليومية', 'سجّل ما نُفّذ كل يوم، وانسبه للمقاول أو العمالة الذاتية، وحدّد الفيلا/الوحدة.', async () => { await page.evaluate(() => switchTab('prod')); await sleep(700); });
  await section(5, '5', 'المصاريف والربحية', 'أدخل المصاريف؛ يعتمدها المالك على دفعات ويظهر إجمالي المعتمد تلقائياً.', async () => { await page.evaluate(() => switchTab('expenses')); await sleep(2600); });
  await section(6, '6', 'تنبيه المدير المالي', 'عند اعتماد مصروف، تصل المالية تنبيهاً بالمصاريف المعتمدة الجاهزة للتحويل.');
  await section(7, '7', 'المستودع', 'ورّد المواد بعد الشراء، واصرفها لكل مقاول/ذاتي مع تحديد الفيلا التي ذهبت إليها.', async () => { await page.evaluate(() => switchTab('warehouse')); await sleep(2600); });
  await section(8, '8', 'حركة المواد', 'لكل مادة: المشتراة بالفواتير ← الوارد للمستودع ← المتبقي ← ما خرج للموقع.', async () => { await inFrame(/warehouse/, () => { if (typeof setView === 'function') setView('movement'); }); await sleep(900); });
  await section(9, '9', 'المواد مقابل الإنتاجية', 'وكيل ذكي يقارن المواد المسحوبة بالإنتاجية ويكشف الهدر لكل مقاول وفيلا.', async () => { await page.evaluate(() => switchTab('matprod')); await sleep(2600); });
  await section(10, '10', 'كشف الهدر لكل فيلا', 'تصفية التحليل حسب الفيلا — هنا فيلا 455 تجاوزت المعدل المسموح للمواد.', async () => { await inFrame(/matprod/, () => { if (typeof pickVilla === 'function') pickVilla('455'); }); await sleep(1200); });
  await section(11, '✓', 'نظام بصير — جاهز للاستخدام', 'كل شيء مترابط: الإنتاجية، المستخلصات، المصاريف، والمستودع. بالتوفيق!', async () => { await page.evaluate(() => switchTab('dashboard')); await sleep(600); });

  fs.writeFileSync(OUTDIR + '/offsets.json', JSON.stringify(offsets));
  await page.close();
  const vpath = await page.video().path();
  await ctx.close();
  await browser.close();
  console.log('VIDEO_WEBM=' + vpath);
  console.log('OFFSETS=' + JSON.stringify(offsets));
})().catch(e => { console.error(e); process.exit(1); });
