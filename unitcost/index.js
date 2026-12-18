'use strict';
/*
 * ربح/خسارة كل منفّذ (كشف هدر/إساءة استخدام/سرقة):
 * لكل بند، يحسب نتيجة مستقلة لكل منفّذ (كل مقاول باطن + التنفيذ الذاتي) ويقارنها جنباً إلى جنب —
 * بند كبير ينفّذه عدة مقاولين يكشف بالضبط من يستهلك مواد أكثر ويخسر، رغم اشتراكهم بنفس سعرنا وسعر الباطن.
 * كل البيانات موجودة أصلاً (صرف المستودع + يوميات العمل) — لا تغيير في أي إجراء.
 *
 * costPerUnit = تكلفة المواد ÷ الكمية المنتَجة (بسعر الدفعة من المستودع، نموذج التسعير في warehouse).
 * marginPerUnit = سعرنا − سعر الباطن المعتمد (من subprices) − costPerUnit → ربح/خسارة/تعادل لكل منفّذ،
 * totalMargin = marginPerUnit × المنتَج. هامش «ذاتي» يستخدم سعر الباطن المعتمد كبديل تقريبي (تبسيط موثَّق،
 * إذ لا يوجد سعر منفصل لتكلفة العمالة الذاتية).
 *
 * لا تخزين خاص بهذه الوحدة — تحليل حيّ فقط من: data/warehouse/<id>.json (حركات الصرف وأسعار الدفعات)،
 * project.workLogs (الإنتاجية)، data/subprices/<id>.json (السعر المعتمد لكل بند).
 */
const path = require('path');

module.exports = function initUnitCost(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, fs, auth, loadProject, canAccessProject, hasPerm } = ctx;

  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  const SP_DIR = path.join(DATA_DIR, 'subprices');

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  // سعر الباطن المعتمد قد يكون رقماً (توافق رجعي) أو { install, supply } — نأخذ الإجمالي.
  const subTotal = v => { if (v == null) return null; const t = (typeof v === 'object') ? ((Number(v.install) || 0) + (Number(v.supply) || 0)) : Number(v); return t > 0 ? round2(t) : null; };
  function loadWarehouse(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }
  function loadSubPrices(pid) { const o = readJSON(path.join(SP_DIR, pid + '.json'), { rates: {} }); o.rates = o.rates || {}; return o; }

  function getProjectOr(req, res, action) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    if (action && !hasPerm(req.user, p, 'unitcost', action)) { res.status(403).json({ error: 'لا تملك صلاحية ' + action + ' على تكلفة الوحدة' }); return null; }
    return p;
  }

  function recipientKeyOf(subId) { return subId ? ('sub:' + subId) : 'own'; }
  function recipientNameOf(project, key) {
    if (key === 'own') return 'ذاتي (تنفيذ مباشر)';
    const id = Number(key.split(':')[1]);
    const s = (project.subcontractors || []).find(x => x.id === id);
    return s ? s.name : ('#' + id);
  }

  // سعر الوحدة لكل دفعة مستودع — من خاصية المادة نفسها (نموذج تسعير الدفعة)
  function materialUnitPrices(wh) {
    const priced = {};
    (wh.materials || []).forEach(m => { if (Number(m.unitPrice) > 0) priced[m.id] = Number(m.unitPrice); });
    return priced;
  }

  function analyze(project, wh, rates, villaFilter, executorFilter) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const priced = materialUnitPrices(wh);

    // إنتاجية كل (بند × جهة) من يوميات العمل المطبَّقة
    const prodMap = {}; // key: itemId|recipientKey -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId) return;
      if (villaFilter && (l.villaNo || '') !== villaFilter) return;
      const rk = recipientKeyOf(l.subId);
      const k = l.itemId + '|' + rk;
      prodMap[k] = round2((prodMap[k] || 0) + (Number(l.appliedQty) || 0));
    });

    // تكلفة المواد لكل (بند × جهة) — موسومة full/partial/none حسب توفّر سعر كل مادة سُحبت
    const costMap = {}; // key: itemId|recipientKey -> {cost, pricedQty, unpricedQty}
    wh.issues.forEach(x => {
      if (!x.boqItemId) return;
      if (villaFilter && (x.villaNo || '') !== villaFilter) return;
      const rk = recipientKeyOf(x.subId);
      const k = x.boqItemId + '|' + rk;
      const g = costMap[k] || (costMap[k] = { cost: 0, pricedQty: 0, unpricedQty: 0 });
      const qty = Number(x.qty) || 0;
      const price = priced[x.materialId];
      if (price != null) { g.cost = round2(g.cost + qty * price); g.pricedQty = round2(g.pricedQty + qty); }
      else { g.unpricedQty = round2(g.unpricedQty + qty); }
    });

    // تجميع البنود: لكل بند، كل الجهات التي سحبت مواد مرتبطة به أو سجّلت إنتاجية له
    const itemKeys = new Set();
    Object.keys(costMap).forEach(k => itemKeys.add(k.split('|')[0]));
    Object.keys(prodMap).forEach(k => itemKeys.add(k.split('|')[0]));

    const rows = [];
    itemKeys.forEach(itemId => {
      const it = boqById.get(itemId);
      const ourRate = it ? (Number(it.unitRate) || 0) : 0;
      const subRate = subTotal(rates[itemId]);
      const hasSubRate = subRate != null;
      const recipientKeys = new Set();
      Object.keys(costMap).forEach(k => { if (k.split('|')[0] === itemId) recipientKeys.add(k.split('|')[1]); });
      Object.keys(prodMap).forEach(k => { if (k.split('|')[0] === itemId) recipientKeys.add(k.split('|')[1]); });

      const executors = Array.from(recipientKeys).map(rk => {
        const c = costMap[itemId + '|' + rk] || { cost: 0, pricedQty: 0, unpricedQty: 0 };
        const produced = round2(prodMap[itemId + '|' + rk] || 0);
        const hasMaterials = (c.pricedQty + c.unpricedQty) > 0.001;
        const pricing = !hasMaterials ? 'none' : (c.unpricedQty > 0.001 ? (c.pricedQty > 0.001 ? 'partial' : 'none') : 'full');
        const costPerUnit = (produced > 0.001 && c.pricedQty > 0.001) ? round2(c.cost / produced) : null;
        // الربح/الخسارة: سعرنا − سعر الباطن المعتمد − تكلفة الوحدة الفعلية؛ يتطلب كليهما (سعراً معتمداً وتكلفة محسوبة)
        let marginPerUnit = null, marginTotal = null, marginStatus = null;
        if (hasSubRate && costPerUnit != null) {
          marginPerUnit = round2(ourRate - subRate - costPerUnit);
          marginTotal = round2(marginPerUnit * produced);
          marginStatus = marginPerUnit < 0 ? 'loss' : (marginPerUnit > 0 ? 'profit' : 'even');
        }
        return {
          recipientKey: rk, recipientName: recipientNameOf(project, rk),
          produced, materialCost: c.cost, pricing, costPerUnit,
          hasComparableCost: costPerUnit != null,
          marginPerUnit, marginTotal, marginStatus
        };
      });

      const comparable = executors.filter(e => e.hasComparableCost);
      let best = null, worst = null, variancePct = null, flagged = false, note = null;
      if (executors.length === 0) note = 'no_materials';
      else if (comparable.length < 2) note = executors.length < 2 ? 'no_comparison' : 'insufficient_pricing';
      if (comparable.length >= 2) {
        const costs = comparable.map(e => e.costPerUnit);
        best = Math.min(...costs); worst = Math.max(...costs);
        variancePct = best > 0 ? round2(((worst - best) / best) * 100) : 0;
        flagged = variancePct >= 15;
      }
      const potentialSaving = (best != null) ? round2(comparable.reduce((s, e) => s + (e.costPerUnit > best ? (e.costPerUnit - best) * e.produced : 0), 0)) : 0;

      rows.push({
        itemId, itemDesc: it ? it.desc : ('#' + itemId), itemUnit: it ? it.unit : '',
        ourRate, hasSubRate, subRate,
        executors, best, worst, variancePct, flagged, potentialSaving, note
      });
    });
    rows.sort((a, b) => (b.potentialSaving || 0) - (a.potentialSaving || 0));

    // المخالفون (من يُحاسَب): تجميع الهدر المحتمَل لكل جهة عبر كل البنود (مقارنة تكلفة المواد فقط)
    const offenderMap = {};
    rows.forEach(r => {
      if (!(r.best != null)) return;
      r.executors.forEach(e => {
        if (e.hasComparableCost && e.costPerUnit > r.best) {
          const waste = round2((e.costPerUnit - r.best) * e.produced);
          if (waste <= 0.01) return;
          if (!offenderMap[e.recipientKey]) offenderMap[e.recipientKey] = { recipientKey: e.recipientKey, recipientName: e.recipientName, totalWaste: 0, itemCount: 0 };
          offenderMap[e.recipientKey].totalWaste = round2(offenderMap[e.recipientKey].totalWaste + waste);
          offenderMap[e.recipientKey].itemCount++;
        }
      });
    });
    const offenders = Object.values(offenderMap).sort((a, b) => b.totalWaste - a.totalWaste);

    // لوحة الصدارة (execSummaries): صافي ربح/خسارة كل منفّذ عبر كل البنود — الأسوأ أولاً (من يُحاسَب)
    const execMarginMap = {};
    const allExecutors = {};
    rows.forEach(r => {
      r.executors.forEach(e => {
        allExecutors[e.recipientKey] = e.recipientName;
        if (e.marginTotal == null) return;
        if (!execMarginMap[e.recipientKey]) execMarginMap[e.recipientKey] = { recipientKey: e.recipientKey, recipientName: e.recipientName, items: 0, netProfitLoss: 0, losingItems: 0 };
        const g = execMarginMap[e.recipientKey];
        g.items++; g.netProfitLoss = round2(g.netProfitLoss + e.marginTotal);
        if (e.marginPerUnit < 0) g.losingItems++;
      });
    });
    const execSummaries = Object.values(execMarginMap).sort((a, b) => a.netProfitLoss - b.netProfitLoss);
    const executors = Object.entries(allExecutors).map(([recipientKey, recipientName]) => ({ recipientKey, recipientName }));

    // تصفية منفّذ واحد: صفوفه فقط + فجوته مقابل الأفضل لكل بند + ملخّص إجمالي
    let filteredRows = rows, filterSummary = null;
    if (executorFilter) {
      filteredRows = rows.map(r => {
        const mine = r.executors.find(e => e.recipientKey === executorFilter);
        if (!mine) return null;
        const gapVsBest = (r.best != null && mine.costPerUnit != null) ? round2(mine.costPerUnit - r.best) : null;
        return Object.assign({}, r, { mine, gapVsBest });
      }).filter(Boolean);
      const items = filteredRows.length;
      const productionValue = round2(filteredRows.reduce((s, r) => s + (r.mine.produced * r.ourRate), 0));
      const materialCost = round2(filteredRows.reduce((s, r) => s + (r.mine.materialCost || 0), 0));
      const laborCost = round2(filteredRows.reduce((s, r) => s + (r.hasSubRate ? r.mine.produced * r.subRate : 0), 0));
      const netProfitLoss = round2(filteredRows.reduce((s, r) => s + (r.mine.marginTotal || 0), 0));
      const losingItems = filteredRows.filter(r => r.mine.marginPerUnit != null && r.mine.marginPerUnit < 0).length;
      filterSummary = {
        recipientKey: executorFilter,
        recipientName: filteredRows.length ? filteredRows[0].mine.recipientName : recipientNameOf(project, executorFilter),
        items, productionValue, materialCost, laborCost, netProfitLoss, losingItems
      };
    }

    const flaggedCount = rows.filter(r => r.flagged).length;
    const totalPotentialSaving = round2(rows.reduce((s, r) => s + (r.potentialSaving || 0), 0));
    const villas = Array.from(new Set((project.workLogs || []).map(l => l.villaNo).filter(Boolean)));

    return {
      rows: filteredRows, offenders, execSummaries, executors,
      flaggedCount, totalRows: rows.length, totalPotentialSaving,
      villas, villaFilter: villaFilter || null, executorFilter: executorFilter || null, filterSummary
    };
  }

  app.get('/unitcost', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'unitcost.html')));

  app.get('/api/projects/:id/unit-cost', auth, (req, res) => {
    const p = getProjectOr(req, res, 'view'); if (!p) return;
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    const executorFilter = req.query.executor ? String(req.query.executor) : null;
    const sp = loadSubPrices(p.id);
    const report = analyze(p, loadWarehouse(p.id), sp.rates, villaFilter, executorFilter);
    res.json({ report, unitLabel: (p.info && p.info.unitLabel) || 'وحدة' });
  });

  console.log('✓ وحدة تكلفة الوحدة لكل منفّذ (UnitCost) مُركّبة');
  return {};
};
