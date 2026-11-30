'use strict';
/*
 * وكيل المواد مقابل الإنتاجية (Materials-vs-Productivity) — كشف هدر/سرقة المواد:
 * هل يستهلك مقاول باطن أو التنفيذ الذاتي مواد أكثر مما يبرره إنتاجه الفعلي؟
 *
 * المدخلات (بيانات موجودة فعلاً، لا تخزين جديد سوى المعايير والتفاوت):
 *  - إنتاجية كل جهة (مقاول/ذاتي) لكل بند من يوميات العمل (workLogs) في ملف المشروع نفسه.
 *  - المواد التي سحبتها كل جهة لكل بند من حركات الصرف (issues) في وحدة المستودع.
 * المعيار (معدّل قياسي لكل زوج بند+مادة) وهامش التفاوت % يُخزَّنان هنا: data/matprod/<projectId>.json
 */
const path = require('path');

module.exports = function initMatProd(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject } = ctx;

  const MP_DIR = path.join(DATA_DIR, 'matprod');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(MP_DIR, { recursive: true });

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const mpFile = id => path.join(MP_DIR, id + '.json');
  function loadMp(pid) {
    const o = readJSON(mpFile(pid), { version: 0, standards: {}, tolerancePct: 10 });
    o.standards = o.standards || {};
    o.tolerancePct = o.tolerancePct != null ? Number(o.tolerancePct) : 10;
    return o;
  }
  function saveMp(pid, o) { o.version = (o.version || 0) + 1; writeJSON(mpFile(pid), o); return o; }
  function loadWarehouse(pid) {
    const o = readJSON(path.join(WH_DIR, pid + '.json'), { materials: [], issues: [] });
    o.materials = o.materials || []; o.issues = o.issues || [];
    return o;
  }
  const stdKey = (itemId, materialId) => itemId + '|' + materialId;

  // صلاحية الإدارة (تعيين المعدّل القياسي والتفاوت): أدمن/عميل/مدير مشاريع فقط — ليس مدير المشروع
  function canManage(user, project) { return canAccessProject(user, project) && ['admin', 'client', 'pmo'].includes(user.role); }
  function getProjectOr(req, res) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    return p;
  }

  // ---------- تحليل المواد مقابل الإنتاجية ----------
  // recipientKey: 'own' (ذاتي) أو 'sub:<id>' — نفس اتفاقية التجميع المستخدمة في وحدة المستودع
  function recipientKeyOf(subId) { return subId ? ('sub:' + subId) : 'own'; }
  function recipientNameOf(project, key) {
    if (key === 'own') return 'ذاتي (تنفيذ مباشر)';
    const id = Number(key.split(':')[1]);
    const s = (project.subcontractors || []).find(x => x.id === id);
    return s ? s.name : ('#' + id);
  }

  function analyze(project, wh, mp, villaFilter) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const matById = new Map(wh.materials.map(m => [m.id, m]));

    // إنتاجية كل (بند × جهة × وحدة) من يوميات العمل المطبَّقة فقط (applied=true)
    const prodMap = {}; // key: itemId|recipientKey|villaNo -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId) return;
      const villaNo = l.villaNo || '';
      if (villaFilter && villaNo !== villaFilter) return;
      const rk = recipientKeyOf(l.subId);
      const k = l.itemId + '|' + rk + '|' + villaNo;
      prodMap[k] = round2((prodMap[k] || 0) + (Number(l.appliedQty) || 0));
    });

    // المواد المسحوبة لكل (بند × مادة × جهة × وحدة) من حركات صرف المستودع المرتبطة ببند
    const matMap = {}; // key: itemId|materialId|recipientKey|villaNo -> qty
    wh.issues.forEach(x => {
      if (!x.boqItemId) return; // غير مربوط ببند — يُعرض في قائمة منفصلة أدناه
      const villaNo = x.villaNo || '';
      if (villaFilter && villaNo !== villaFilter) return;
      const rk = recipientKeyOf(x.subId);
      const k = x.boqItemId + '|' + x.materialId + '|' + rk + '|' + villaNo;
      matMap[k] = round2((matMap[k] || 0) + (Number(x.qty) || 0));
    });

    const rows = [];
    const villaCounts = {}; // villaNo -> عدد الحالات المتجاوِزة
    Object.keys(matMap).forEach(k => {
      const [itemId, materialId, rk, villaNo] = k.split('|');
      const it = boqById.get(itemId);
      const mat = matById.get(materialId);
      const materialQty = matMap[k];
      const prodKey = itemId + '|' + rk + '|' + villaNo;
      const productivityQty = prodMap[prodKey] != null ? prodMap[prodKey] : 0;
      const hasProductivity = productivityQty > 0.001;
      const actualRate = hasProductivity ? round2(materialQty / productivityQty) : null;
      const std = mp.standards[stdKey(itemId, materialId)];
      const hasStandard = std != null && std > 0;
      let severity = 'none', diffPct = null, excess = null;
      if (hasProductivity && hasStandard) {
        diffPct = round2(((actualRate - std) / std) * 100);
        excess = round2(materialQty - std * productivityQty);
        if (diffPct >= 50) severity = 'red';
        else if (diffPct >= 20) severity = 'orange';
        else if (diffPct > mp.tolerancePct) severity = 'yellow';
        else severity = 'ok';
      }
      const row = {
        itemId, itemDesc: it ? it.desc : ('#' + itemId), itemUnit: it ? it.unit : '',
        materialId, materialName: mat ? mat.name : ('#' + materialId), materialUnit: mat ? mat.unit : '',
        recipientKey: rk, recipientName: recipientNameOf(project, rk),
        villaNo: villaNo || null,
        productivityQty, materialQty, actualRate, standardRate: hasStandard ? std : null,
        diffPct, excess, severity, hasProductivity, hasStandard
      };
      rows.push(row);
      if (villaNo && (severity === 'red' || severity === 'orange' || severity === 'yellow')) {
        villaCounts[villaNo] = (villaCounts[villaNo] || 0) + 1;
      }
    });
    rows.sort((a, b) => (b.diffPct || -999) - (a.diffPct || -999));

    // مواد مصروفة بلا ربط ببند — لا تُحتسب ضمن التحليل، تُعرض تنبيهاً منفصلاً
    const unassignedIssues = wh.issues.filter(x => !x.boqItemId && (!villaFilter || (x.villaNo || '') === villaFilter))
      .reduce((s, x) => s + (Number(x.qty) || 0), 0);

    const flagged = rows.filter(r => ['red', 'orange', 'yellow'].includes(r.severity));
    const verdict = flagged.length === 0 ? 'clean' : (rows.some(r => r.severity === 'red') ? 'severe' : 'warning');

    // إحصاء الوحدات (فيلل/مباني) من كل مشروع البيانات، بصرف النظر عن تصفية الوحدة الحالية — لعرض شريط الرقائق
    let villaStats = null;
    if (!villaFilter) {
      villaStats = Object.keys(villaCounts).map(no => ({ no, overCount: villaCounts[no] })).sort((a, b) => b.overCount - a.overCount);
    }

    return {
      verdict, rows, flaggedCount: flagged.length, totalRows: rows.length,
      unassignedIssuesQty: round2(unassignedIssues),
      villaStats, villaFilter: villaFilter || null
    };
  }

  // صفحة الوكيل
  app.get('/matprod', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'matprod.html')));

  app.get('/api/projects/:id/material-vs-productivity', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    const wh = loadWarehouse(p.id);
    const mp = loadMp(p.id);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    const report = analyze(p, wh, mp, villaFilter);
    res.json({
      report,
      standards: mp.standards,
      tolerancePct: mp.tolerancePct,
      canManage: canManage(req.user, p),
      unitLabel: (p.info && p.info.unitLabel) || 'وحدة',
      boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit })),
      materials: wh.materials.map(m => ({ id: m.id, name: m.name, unit: m.unit }))
    });
  });

  app.post('/api/projects/:id/matprod/std-rate', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canManage(req.user, p)) return res.status(403).json({ error: 'تعيين المعدّل القياسي صلاحية الإدارة/المالك' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    const materialId = String(b.materialId || '').trim();
    if (!itemId || !materialId) return res.status(400).json({ error: 'البند والمادة مطلوبان' });
    const mp = loadMp(p.id);
    const k = stdKey(itemId, materialId);
    if (b.rate === null || b.rate === '' || Number(b.rate) <= 0) delete mp.standards[k];
    else mp.standards[k] = round2(b.rate);
    saveMp(p.id, mp);
    const wh = loadWarehouse(p.id);
    res.json({ ok: true, standards: mp.standards, report: analyze(p, wh, mp, req.query.villa ? String(req.query.villa) : null) });
  });

  app.post('/api/projects/:id/matprod/tolerance', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canManage(req.user, p)) return res.status(403).json({ error: 'تعيين هامش التفاوت صلاحية الإدارة/المالك' });
    const pct = Number((req.body || {}).tolerancePct);
    if (!(pct >= 0) || pct > 100) return res.status(400).json({ error: 'هامش التفاوت يجب أن يكون بين 0 و100' });
    const mp = loadMp(p.id);
    mp.tolerancePct = round2(pct);
    saveMp(p.id, mp);
    const wh = loadWarehouse(p.id);
    res.json({ ok: true, tolerancePct: mp.tolerancePct, report: analyze(p, wh, mp, req.query.villa ? String(req.query.villa) : null) });
  });

  console.log('✓ وكيل المواد مقابل الإنتاجية (Materials vs Productivity) مُركّب');
  return {};
};
