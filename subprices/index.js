'use strict';
/*
 * وحدة «الأسعار المعتمدة لمقاولي الباطن» + ربحية البند.
 *
 * الفكرة: مدير النظام (الأدمن/المالك) هو من يعتمد سعراً ثابتاً لكل بند يُعطى لمقاول الباطن،
 * فلا يستطيع مدير المشروع إعطاء نفس البند بسعر مختلف لمقاولين مختلفين (منع التلاعب/الخطأ).
 *
 * الربحية لكل بند: سعرنا (سعر الوحدة في جدول الكميات) − سعر الباطن المعتمد − تكلفة المواد
 * المستهلكة للوحدة (من فواتير المصاريف المرتبطة بالبند) = هامش الوحدة → ربحان أو خسران.
 *
 * تخزين لكل مشروع: data/subprices/<projectId>.json  = { version, rates: { itemId: price } }
 */
const path = require('path');

module.exports = function initSubPrices(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const SP_DIR = path.join(DATA_DIR, 'subprices');
  const EXP_DIR = path.join(DATA_DIR, 'expenses');
  fs.mkdirSync(SP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const round3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
  const now = () => new Date().toISOString();
  const spFile = id => path.join(SP_DIR, id + '.json');
  function loadSp(pid) { const o = readJSON(spFile(pid), { version: 0, rates: {} }); o.rates = o.rates || {}; return o; }
  function saveSp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(spFile(pid), o); return o; }

  // اعتماد سعر الباطن: مدير النظام (أدمن) أو المالك (client) فقط — ليس مدير المشروع
  function canSetRate(user, project) { return canAccessProject(user, project) && ['admin', 'client'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  // تكلفة المواد المصروفة لكل بند (قبل الضريبة) من فواتير المصاريف
  function materialByItem(pid) {
    const db = readJSON(path.join(EXP_DIR, pid + '.json'), { items: [] });
    const by = {};
    (db.items || []).forEach(e => { if (e.type === 'material' && e.boqItemId) by[e.boqItemId] = round2((by[e.boqItemId] || 0) + (Number(e.amount) || 0)); });
    return by;
  }

  function analyze(project, sp) {
    const boq = project.boqItems || [];
    const matSpent = materialByItem(project.id);
    const rates = sp.rates || {};
    let profitItems = 0, lossItems = 0, unpriced = 0, totalMargin = 0;
    const rows = boq.map(it => {
      const ourRate = Number(it.unitRate) || 0;
      const executed = Number(it.executedQty) || 0;
      const subRate = rates[it.id] != null ? round3(rates[it.id]) : null;
      const spent = round2(matSpent[it.id] || 0);
      const matRate = executed > 0 ? round3(spent / executed) : null; // تكلفة مواد الوحدة
      let marginPerUnit = null, status = 'no-sub-rate', totalMarginItem = null;
      if (subRate != null) {
        marginPerUnit = round3(ourRate - subRate - (matRate || 0));
        totalMarginItem = executed > 0 ? round2(marginPerUnit * executed) : null;
        status = marginPerUnit > 0.001 ? 'profit' : (marginPerUnit < -0.001 ? 'loss' : 'even');
        if (status === 'profit') profitItems++; else if (status === 'loss') lossItems++;
        if (totalMarginItem != null) totalMargin = round2(totalMargin + totalMarginItem);
      } else unpriced++;
      return {
        itemId: it.id, div: it.divAr || it.div || '', desc: it.desc, unit: it.unit,
        ourRate, subRate, matSpent: spent, matRate, executed,
        costPerUnit: subRate != null ? round3(subRate + (matRate || 0)) : null,
        marginPerUnit, totalMargin: totalMarginItem, status
      };
    });
    return {
      rows,
      summary: { items: boq.length, priced: boq.length - unpriced, unpriced, profit: profitItems, loss: lossItems, totalMargin: round2(totalMargin) },
      rates
    };
  }

  // ================= المسارات =================
  app.get('/subprices', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'subprices.html')));

  app.get('/api/projects/:id/subprices', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const out = analyze(p, loadSp(p.id));
    out.canSetRate = canSetRate(req.user, p);
    res.json(out);
  });

  // اعتماد/تعديل سعر الباطن لبند — أدمن/مالك فقط
  app.post('/api/projects/:id/subprices/rate', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canSetRate(req.user, p)) return res.status(403).json({ error: 'اعتماد أسعار الباطن صلاحية مدير النظام/المالك فقط — ليس مدير المشروع' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || !(p.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'بند غير صحيح' });
    const sp = loadSp(p.id);
    if (b.rate === null || b.rate === '' || Number(b.rate) < 0) delete sp.rates[itemId];
    else sp.rates[itemId] = round3(b.rate);
    sp.updatedBy = req.user.name; sp.updatedAt = now();
    saveSp(p.id, sp);
    res.json({ ok: true, analysis: analyze(p, sp) });
  });

  console.log('✓ وحدة الأسعار المعتمدة لمقاولي الباطن (SubPrices) مُركّبة');
  return { analyze };
};
