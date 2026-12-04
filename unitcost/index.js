'use strict';
/*
 * تكلفة الوحدة الفعلية لكل منفّذ (كشف هدر/إساءة استخدام/سرقة):
 * لكل بند، يحسب تكلفة الوحدة الفعلية المستقلة لكل منفّذ (كل مقاول باطن + التنفيذ الذاتي) ويقارنها
 * جنباً إلى جنب. دورة العمل الحالية (صرف المواد لكل منفّذ، تسجيل الإنتاجية لكل منفّذ) توفّر البيانات
 * كاملة أصلاً — لا تغيير في أي إجراء.
 *
 * لا تخزين خاص بهذه الوحدة — تحليل حيّ فقط من: data/warehouse/<id>.json (حركات الصرف)،
 * project.workLogs (الإنتاجية)، data/expenses/<id>.json (أسعار المواد من الفواتير).
 */
const path = require('path');

module.exports = function initUnitCost(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  function loadExpenses(pid) { const o = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] }); o.items = o.items || []; return o; }
  function loadWarehouse(pid) { const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] }); o.materials = o.materials || []; o.issues = o.issues || []; return o; }

  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  function recipientKeyOf(subId) { return subId ? ('sub:' + subId) : 'own'; }
  function recipientNameOf(project, key) {
    if (key === 'own') return 'ذاتي (تنفيذ مباشر)';
    const id = Number(key.split(':')[1]);
    const s = (project.subcontractors || []).find(x => x.id === id);
    return s ? s.name : ('#' + id);
  }

  // سعر الوحدة لكل صنف مستودع من الفواتير — نفس منهج SubPrices/تقرير المواد
  function materialUnitPrices(expenses) {
    const sums = {};
    (expenses.items || []).forEach(e => {
      if (e.type !== 'material' || !e.warehouseMaterialId || e.status === 'rejected') return;
      const qty = Number(e.materialQty) || 0; if (!(qty > 0)) return;
      const k = e.warehouseMaterialId;
      if (!sums[k]) sums[k] = { amt: 0, qty: 0 };
      sums[k].amt += Number(e.amount) || 0; sums[k].qty += qty;
    });
    const priced = {}, allIds = new Set();
    (expenses.items || []).forEach(e => { if (e.type === 'material' && e.warehouseMaterialId) allIds.add(e.warehouseMaterialId); });
    Object.keys(sums).forEach(k => { if (sums[k].qty > 0) priced[k] = round2(sums[k].amt / sums[k].qty); });
    return { priced, allIds };
  }

  function analyze(project, wh, expenses, villaFilter) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const { priced } = materialUnitPrices(expenses);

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
      const recipientKeys = new Set();
      Object.keys(costMap).forEach(k => { if (k.split('|')[0] === itemId) recipientKeys.add(k.split('|')[1]); });
      Object.keys(prodMap).forEach(k => { if (k.split('|')[0] === itemId) recipientKeys.add(k.split('|')[1]); });

      const executors = Array.from(recipientKeys).map(rk => {
        const c = costMap[itemId + '|' + rk] || { cost: 0, pricedQty: 0, unpricedQty: 0 };
        const produced = round2(prodMap[itemId + '|' + rk] || 0);
        const hasMaterials = (c.pricedQty + c.unpricedQty) > 0.001;
        const pricing = !hasMaterials ? 'none' : (c.unpricedQty > 0.001 ? (c.pricedQty > 0.001 ? 'partial' : 'none') : 'full');
        const costPerUnit = (produced > 0.001 && c.pricedQty > 0.001) ? round2(c.cost / produced) : null;
        return {
          recipientKey: rk, recipientName: recipientNameOf(project, rk),
          produced, materialCost: c.cost, pricing, costPerUnit,
          hasComparableCost: costPerUnit != null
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
        executors, best, worst, variancePct, flagged, potentialSaving, note
      });
    });
    rows.sort((a, b) => (b.potentialSaving || 0) - (a.potentialSaving || 0));

    // المخالفون (من يُحاسَب): تجميع الهدر المحتمَل لكل جهة عبر كل البنود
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

    const flaggedCount = rows.filter(r => r.flagged).length;
    const totalPotentialSaving = round2(rows.reduce((s, r) => s + (r.potentialSaving || 0), 0));
    const villas = Array.from(new Set((project.workLogs || []).map(l => l.villaNo).filter(Boolean)));

    return { rows, offenders, flaggedCount, totalRows: rows.length, totalPotentialSaving, villas, villaFilter: villaFilter || null };
  }

  app.get('/unitcost', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'unitcost.html')));

  app.get('/api/projects/:id/unit-cost', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    const report = analyze(p, loadWarehouse(p.id), loadExpenses(p.id), villaFilter);
    res.json({ report, unitLabel: (p.info && p.info.unitLabel) || 'وحدة' });
  });

  console.log('✓ وحدة تكلفة الوحدة لكل منفّذ (UnitCost) مُركّبة');
  return {};
};
