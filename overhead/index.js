'use strict';
/*
 * توزيع المصاريف غير المباشرة (الربح الصافي الحقيقي):
 * يأخذ مصاريف الفترة غير المرتبطة بمادة (رواتب، إيجارات، أدوات، نثريات) ويوزّعها على بنود جدول
 * الكميات المنفَّذة في تلك الفترة، بنسبة قيمة تنفيذ كل بند — فيتحوّل الهامش قبل التوزيع إلى ربح صافٍ
 * حقيقي لكل بند.
 *
 * المنهج:
 *  pool = Σ مصاريف الفترة حيث type != 'material' و bearer != 'sub' (نثريات الشركة الحقيقية فقط —
 *         لا مواد، ولا ما يُسترد من مقاول باطن).
 *  itemValue = الكمية المنفَّذة في الفترة (كل الجهات، من workLogs) × سعرنا (العقد).
 *  allocRate = pool / Σ itemValue.
 *  itemOverhead = allocRate × itemValue.
 *  net = itemValue − تكلفة عمالة الباطن (الكمية المنفَّذة بالباطن × السعر المعتمد) − تكلفة المواد
 *        (من حركات صرف المستودع في الفترة، بسعر الدفعة — المستودع كله على الشركة) − itemOverhead.
 *
 * لا تخزين خاص بهذه الوحدة — تحليل حيّ فقط من: data/expenses/<id>.json، project.workLogs،
 * data/warehouse/<id>.json، data/subprices/<id>.json.
 * العرض مقصور على أدمن النظام/العميل/مدير المشاريع — يكشف الرواتب.
 */
const path = require('path');

module.exports = function initOverhead(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, fs, auth, loadProject, canAccessProject, hasPerm } = ctx;

  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  const SP_DIR = path.join(DATA_DIR, 'subprices');

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  // سعر الباطن المعتمد قد يكون رقماً (توافق رجعي) أو { install, supply } — نأخذ الإجمالي.
  const subTotal = v => { if (v == null) return null; const t = (typeof v === 'object') ? ((Number(v.install) || 0) + (Number(v.supply) || 0)) : Number(v); return t > 0 ? round2(t) : null; };
  function loadExpenses(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); o.items = o.items || []; return o; }
  function loadWarehouse(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }
  function loadSubPrices(pid) { const o = readJSON(path.join(SP_DIR, pid + '.json'), { rates: {} }); o.rates = o.rates || {}; return o; }

  // العرض يكشف الرواتب — يقتصر افتراضياً على أدمن النظام/العميل/مدير المشاريع (ليس مدير المشروع ولا الماليّة)،
  // وقابل للتخصيص الآن عبر صلاحيات فريق المشروع (صفحة overhead)
  const canView = (user, project) => hasPerm(user, project, 'overhead', 'view');
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    if (!canView(req.user, p)) { res.status(403).json({ error: 'عرض توزيع المصاريف غير المباشرة صلاحية الإدارة/المالك فقط' }); return null; }
    return p;
  }

  // مساهمة المصروف الفعلية (مرفوض/تراجَع تماماً = صفر، معتمد جزئياً = المعتمد فقط) — نفس منطق وحدة المصاريف
  function approvedCostOf(e) {
    if (e.status === 'rejected' || e.status === 'not_approved') return 0;
    if (e.status === 'partially_approved' || e.status === 'approved') {
      // المعتمد جزئياً شامل الضريبة ← حصته من المبلغ بدون ضريبة (لا تُحتسب الضريبة تكلفة)
      const t = Number(e.total) > 0 ? Number(e.total) : (Number(e.amount) || 0) + (Number(e.vat) || 0);
      if (e.approvedAmount === undefined || e.approvedAmount === null) return e.status === 'approved' ? round2(Number(e.amount) || 0) : 0;
      return t > 0 ? round2((Number(e.amount) || 0) * Math.min(Number(e.approvedAmount) || 0, t) / t) : 0;
    }
    return round2(Number(e.amount) || 0);
  }
  function inPeriod(dateStr, from, to) {
    const d = String(dateStr || '').slice(0, 10);
    if (!d) return false;
    if (from && d < from) return false;
    if (to && d > to) return false;
    return true;
  }
  // تبويب عرضي تقريبي (رواتب/إيجارات/أدوات/نثريات) من type + category — تخمين بالكلمات المفتاحية، للعرض فقط
  function bucketOf(e) {
    if (e.type === 'salary') return 'salaries';
    const cat = String(e.category || '').toLowerCase();
    if (/إيجار|rent/.test(cat)) return 'rents';
    if (/أداة|أدوات|عدة|عدد|معدات|tool|equipment/.test(cat)) return 'tools';
    return 'misc';
  }
  function materialUnitPrices(wh) {
    const priced = {};
    (wh.materials || []).forEach(m => { if (Number(m.unitPrice) > 0) priced[m.id] = Number(m.unitPrice); });
    return priced;
  }

  function defaultPeriod() {
    const now = new Date();
    const from = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01';
    const to = now.toISOString().slice(0, 10);
    return { from, to };
  }

  function analyze(project, expenses, wh, rates, from, to) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const priced = materialUnitPrices(wh);

    // المجمَّع (pool): نثريات/رواتب/إيجارات/أدوات حقيقية على الشركة فقط — لا مواد ولا ما يُسترد من مقاول باطن
    let pool = 0;
    const byBucket = { salaries: 0, rents: 0, tools: 0, misc: 0 };
    expenses.items.forEach(e => {
      if (e.type === 'material' || e.bearer === 'sub') return;
      if (!inPeriod(e.date, from, to)) return;
      const amt = approvedCostOf(e); if (!(amt > 0)) return;
      pool = round2(pool + amt);
      byBucket[bucketOf(e)] = round2(byBucket[bucketOf(e)] + amt);
    });

    // الكمية المنفَّذة في الفترة لكل بند — إجمالاً (كل الجهات) وجزء الباطن وحده (لتكلفة العمالة)
    const producedByItem = {}, subProducedByItem = {};
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId) return;
      if (!inPeriod(l.date, from, to)) return;
      const qty = Number(l.appliedQty) || 0;
      producedByItem[l.itemId] = round2((producedByItem[l.itemId] || 0) + qty);
      if (l.subId) subProducedByItem[l.itemId] = round2((subProducedByItem[l.itemId] || 0) + qty);
    });

    // تكلفة المواد في الفترة لكل بند — كل حركات الصرف (ذاتي + باطن)، بسعر الدفعة (المستودع كله على الشركة)
    const materialByItem = {};
    wh.issues.forEach(x => {
      if (!x.boqItemId) return;
      if (!inPeriod(x.date, from, to)) return;
      const price = priced[x.materialId] || 0;
      const amt = round2((Number(x.qty) || 0) * price);
      materialByItem[x.boqItemId] = round2((materialByItem[x.boqItemId] || 0) + amt);
    });

    const itemIds = Object.keys(producedByItem);
    let totalValue = 0;
    const pre = itemIds.map(itemId => {
      const it = boqById.get(itemId);
      const ourRate = it ? (Number(it.unitRate) || 0) : 0;
      const produced = producedByItem[itemId] || 0;
      const value = round2(produced * ourRate);
      totalValue = round2(totalValue + value);
      return { itemId, it, produced, value };
    });

    const allocRateRaw = totalValue > 0 ? (pool / totalValue) : 0;
    const allocRate = round2(allocRateRaw * 100); // نسبة مئوية للعرض فقط — الحساب الفعلي بالنسبة غير المقرَّبة

    const rows = pre.map(p => {
      const it = p.it;
      const subProduced = subProducedByItem[p.itemId] || 0;
      const subRate = subTotal(rates[p.itemId]);
      const subLabor = subRate != null ? round2(subProduced * subRate) : 0;
      const material = round2(materialByItem[p.itemId] || 0);
      const itemOverhead = round2(allocRateRaw * p.value);
      const net = round2(p.value - subLabor - material - itemOverhead);
      return {
        itemId: p.itemId, itemDesc: it ? it.desc : ('#' + p.itemId), itemUnit: it ? it.unit : '',
        totalQty: it ? (Number(it.totalQty) || 0) : 0, parentId: it ? (it.parentId || null) : null,
        produced: p.produced, ourRate: it ? (Number(it.unitRate) || 0) : 0, value: p.value,
        subProduced, subRate, subLabor, material, itemOverhead, net,
        netMarginPct: p.value > 0 ? round2((net / p.value) * 100) : null
      };
    }).sort((a, b) => a.net - b.net);

    const totalSubLabor = round2(rows.reduce((s, r) => s + r.subLabor, 0));
    const totalMaterial = round2(rows.reduce((s, r) => s + r.material, 0));
    const totalOverhead = round2(rows.reduce((s, r) => s + r.itemOverhead, 0));
    const totalNet = round2(rows.reduce((s, r) => s + r.net, 0));
    const summary = {
      totalValue, totalSubLabor, totalMaterial, totalOverhead, totalNet,
      netMarginPct: totalValue > 0 ? round2((totalNet / totalValue) * 100) : null
    };

    return { pool, byBucket, totalValue, allocRate, rows, summary, from, to };
  }

  app.get('/overhead', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'overhead.html')));

  app.get('/api/projects/:id/overhead', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const dflt = defaultPeriod();
    const from = req.query.from ? String(req.query.from).slice(0, 10) : dflt.from;
    const to = req.query.to ? String(req.query.to).slice(0, 10) : dflt.to;
    const sp = loadSubPrices(p.id);
    const report = analyze(p, loadExpenses(p.id), loadWarehouse(p.id), sp.rates, from, to);
    res.json({ report, boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit })) });
  });

  console.log('✓ وحدة توزيع المصاريف غير المباشرة (Overhead) مُركّبة');
  return {};
};
