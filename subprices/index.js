'use strict';
/*
 * أسعار مقاولي الباطن المعتمدة + ربح/خسارة كل بند:
 * يثبّت الأدمن/المالك سعراً واحداً معتمداً لكل بند جدول كميات (بغض النظر عن أي مقاول باطن ينفّذه)،
 * حتى لا يمنح مدير المشروع المقاولين أسعاراً مختلفة لنفس البند. يحسب هامش الربح/الخسارة لكل بند.
 *
 * التخزين: data/subprices/<projectId>.json = { version, rates:{ itemId:price }, updatedBy, updatedAt }
 * معادلة الربح (بعد التحسينات الثلاثة): marginPerUnit = ourRate − subRate − matRateOwn
 */
const path = require('path');

module.exports = function initSubPrices(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const SP_DIR = path.join(DATA_DIR, 'subprices');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(SP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const now = () => new Date().toISOString();
  const spFile = id => path.join(SP_DIR, id + '.json');
  function loadSp(pid) {
    const o = readJSON(spFile(pid), { version: 0, rates: {} });
    o.rates = o.rates || {};
    return o;
  }
  function saveSp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(spFile(pid), o); return o; }
  function loadExpenses(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); o.items = o.items || []; return o; }
  function loadWarehouse(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { issues: [] }); o.issues = o.issues || []; return o; }

  // من يثبّت السعر المعتمد؟ الأدمن أو العميل (مالك الشركة) فقط — صراحة لا مدير المشروع
  const canSetRate = (user, project) => canAccessProject(user, project) && ['admin', 'client'].includes(user.role);
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  // سعر الوحدة لكل صنف مستودع من الفواتير: Σ(المبلغ) ÷ Σ(الكمية المغطّاة) — نفس منهج تقرير المواد في وحدة المصاريف
  function materialUnitPrices(expenses) {
    const sums = {};
    (expenses.items || []).forEach(e => {
      if (e.type !== 'material' || !e.warehouseMaterialId || e.status === 'rejected') return;
      const qty = Number(e.materialQty) || 0; if (!(qty > 0)) return;
      const k = e.warehouseMaterialId;
      if (!sums[k]) sums[k] = { amt: 0, qty: 0 };
      sums[k].amt += Number(e.amount) || 0; sums[k].qty += qty;
    });
    const prices = {};
    Object.keys(sums).forEach(k => { if (sums[k].qty > 0) prices[k] = round2(sums[k].amt / sums[k].qty); });
    return prices;
  }

  function analyze(project, rates, expenses, wh, villaFilter) {
    const boqItems = project.boqItems || [];
    const matPrices = materialUnitPrices(expenses);

    // تكلفة المواد المحمَّلة لكل بند، مقسومة حسب الجهة (own/sub) — من حركات صرف المستودع المربوطة بالبند
    const matCostByItem = {}; // itemId -> { own: amt, sub: amt, hasWarehouseMovement: bool }
    wh.issues.forEach(x => {
      if (!x.boqItemId) return;
      if (villaFilter && (x.villaNo || '') !== villaFilter) return;
      const g = matCostByItem[x.boqItemId] || (matCostByItem[x.boqItemId] = { own: 0, sub: 0, hasWarehouseMovement: true });
      const price = matPrices[x.materialId] || 0;
      const amt = round2((Number(x.qty) || 0) * price);
      if (x.bearer === 'sub') g.sub = round2(g.sub + amt); else g.own = round2(g.own + amt);
    });
    // رجوعاً لإجمالي الفواتير مباشرة لبند لا حركة مستودع له على الإطلاق (غير مربوط بأي صنف)
    const invoiceFallback = {}; // itemId -> { own, sub }
    expenses.items.forEach(e => {
      if (e.type !== 'material' || !e.boqItemId || e.status === 'rejected' || matCostByItem[e.boqItemId]) return;
      const g = invoiceFallback[e.boqItemId] || (invoiceFallback[e.boqItemId] = { own: 0, sub: 0 });
      const amt = Number(e.status === 'partially_approved' ? e.approvedAmount : e.amount) || 0;
      if (e.bearer === 'sub') g.sub = round2(g.sub + amt); else g.own = round2(g.own + amt);
    });

    // الكمية المنفَّذة من يوميات العمل لكل بند — من مقاولي الباطن فقط (تنفيذ ذاتي خارج هذا التحليل)
    const subExecByItem = {}; // itemId -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId || !l.subId) return;
      if (villaFilter && (l.villaNo || '') !== villaFilter) return;
      subExecByItem[l.itemId] = round2((subExecByItem[l.itemId] || 0) + (Number(l.appliedQty) || 0));
    });

    const rows = boqItems.filter(it => subExecByItem[it.id] != null || rates[it.id] != null).map(it => {
      const executed = round2(subExecByItem[it.id] || 0);
      const ourRate = Number(it.unitRate) || 0;
      const hasSubRate = rates[it.id] != null;
      const subRate = hasSubRate ? round2(rates[it.id]) : null;
      const matSource = matCostByItem[it.id] ? 'warehouse' : (invoiceFallback[it.id] ? 'invoice' : 'none');
      const matOwnTotal = matCostByItem[it.id] ? matCostByItem[it.id].own : (invoiceFallback[it.id] ? invoiceFallback[it.id].own : 0);
      const matSubTotal = matCostByItem[it.id] ? matCostByItem[it.id].sub : (invoiceFallback[it.id] ? invoiceFallback[it.id].sub : 0);
      const matRateOwn = executed > 0.001 ? round2(matOwnTotal / executed) : 0;
      const subMatRate = executed > 0.001 ? round2(matSubTotal / executed) : 0;
      let marginPerUnit = null, marginTotal = null, status = 'no_rate';
      if (hasSubRate) {
        marginPerUnit = round2(ourRate - subRate - matRateOwn);
        marginTotal = round2(marginPerUnit * executed);
        status = marginPerUnit < 0 ? 'loss' : 'profit';
      }
      return {
        itemId: it.id, itemDesc: it.desc, itemUnit: it.unit, contractQty: Number(it.totalQty) || 0,
        ourRate, subRate, executed, matRateOwn, subMatRate, matSource,
        marginPerUnit, marginTotal, status
      };
    }).sort((a, b) => (a.marginPerUnit == null ? 1 : 0) - (b.marginPerUnit == null ? 1 : 0) || (a.marginPerUnit || 0) - (b.marginPerUnit || 0));

    const lossCount = rows.filter(r => r.status === 'loss').length;
    const noRateCount = rows.filter(r => r.status === 'no_rate').length;
    const totalMargin = round2(rows.reduce((s, r) => s + (r.marginTotal || 0), 0));
    // قائمة الوحدات (فيلل/مباني) الظاهرة في يوميات العمل — لشريط التصفية
    const villas = Array.from(new Set((project.workLogs || []).map(l => l.villaNo).filter(Boolean)));

    return { rows, lossCount, noRateCount, totalMargin, totalRows: rows.length, villas, villaFilter: villaFilter || null };
  }

  // ---------- صفحة الوكيل ----------
  app.get('/subprices', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'subprices.html')));

  app.get('/api/projects/:id/subprices', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const sp = loadSp(p.id);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    res.json({
      report: analyze(p, sp.rates, loadExpenses(p.id), loadWarehouse(p.id), villaFilter),
      rates: sp.rates,
      canSetRate: canSetRate(req.user, p),
      unitLabel: (p.info && p.info.unitLabel) || 'وحدة',
      boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit }))
    });
  });

  app.post('/api/projects/:id/subprices/rate', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canSetRate(req.user, p)) return res.status(403).json({ error: 'تثبيت السعر المعتمد صلاحية الإدارة/المالك فقط' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'بند غير صحيح' });
    const sp = loadSp(p.id);
    if (b.rate === null || b.rate === '' || Number(b.rate) <= 0) delete sp.rates[itemId];
    else sp.rates[itemId] = round2(b.rate);
    sp.updatedBy = req.user.name; sp.updatedAt = now();
    saveSp(p.id, sp);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    res.json({ ok: true, rates: sp.rates, report: analyze(p, sp.rates, loadExpenses(p.id), loadWarehouse(p.id), villaFilter) });
  });

  console.log('✓ وحدة أسعار مقاولي الباطن المعتمدة (SubPrices) مُركّبة');
  return {};
};
