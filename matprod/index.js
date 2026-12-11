'use strict';
/*
 * وكيل المواد مقابل الإنتاجية (Materials-vs-Productivity) — كشف هدر/سرقة المواد:
 * هل يستهلك مقاول باطن أو التنفيذ الذاتي مواد أكثر مما يبرره إنتاجه الفعلي؟
 *
 * بُنية المعايير (صفحة «المعادلات»):
 *  لكل زوج (بند + مادة) يحدّد المهندس «الإنتاجية المثالية للوحدة» (كم تنتج الوحدة الواحدة
 *  من المادة — جالون/كيس — من وحدة البند مثل م²/م³)، واختيارياً محتوى الوحدة (لتر/كجم).
 *  منها يشتق النظام «معدّل الاستهلاك» = 1 ÷ الإنتاجية المثالية (كمية مادة لكل وحدة إنتاجية).
 *
 *  سير الاعتماد: مدير المشروع يقترح، والمالك يعتمد. ولا يمكن لمدير المشروع تعديل معيار
 *  معتمَد إلا بمقترح جديد يعتمده المالك. التحليل لا يستخدم إلا القيمة المعتمَدة.
 *
 *  التخزين: data/matprod/<projectId>.json
 *    standards: { "<itemId>|<materialId>": { approved:{...}|null, pending:{...}|null } }
 *    (دعم رجعي: قيمة رقمية قديمة = معدّل معتمَد مباشرة)
 *
 * المدخلات الأخرى موجودة فعلاً: إنتاجية كل جهة من يوميات العمل (workLogs)،
 * والمواد المسحوبة لكل جهة/بند من حركات صرف المستودع (issues)، وسعر المادة لكل دفعة (unitPrice).
 */
const path = require('path');

module.exports = function initMatProd(ctx) {
  const { app, DATA_DIR, PUBLIC_DIR, readJSON, writeJSON, fs, auth, loadProject, canAccessProject, hasPerm } = ctx;

  const MP_DIR = path.join(DATA_DIR, 'matprod');
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  fs.mkdirSync(MP_DIR, { recursive: true });

  const round = (n, d) => { const f = Math.pow(10, d == null ? 2 : d); return Math.round((Number(n) || 0) * f) / f; };
  const round2 = n => round(n, 2);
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

  // ---------- صلاحيات ----------
  const isOwner = user => ['admin', 'client'].includes(user.role);               // المالك
  function canApprove(user, project) { return canAccessProject(user, project) && isOwner(user); }      // اعتماد/تعديل مباشر
  function canPropose(user, project) { return canAccessProject(user, project) && (isOwner(user) || ['pm', 'pmo'].includes(user.role)); } // اقتراح
  // صلاحية عرض/إدارة صفحة «المواد والإنتاجية» (matprod) — صلاحيات فريق المشروع، كبقية الوحدات
  function getProjectOr(req, res, action) {
    const p = loadProject(Number(req.params.id));
    if (!p) { res.status(404).json({ error: 'المشروع غير موجود' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'لا تملك صلاحية على هذا المشروع' }); return null; }
    if (action && !hasPerm(req.user, p, 'matprod', action)) { res.status(403).json({ error: 'لا تملك صلاحية ' + action + ' على المواد مقابل الإنتاجية' }); return null; }
    return p;
  }
  function who(user) { return { by: user.id, byName: user.name || user.username || ('#' + user.id), at: new Date().toISOString() }; }

  // ---------- معايير: تطبيع وقراءة ----------
  const deriveRate = idealOutput => (idealOutput > 0 ? round(1 / idealOutput, 5) : null); // كمية مادة لكل وحدة إنتاجية
  // قيمة معيار واحد ككائن {approved, pending} مع دعم الشكل الرقمي القديم
  function stdObj(std) {
    if (std == null) return { approved: null, pending: null };
    if (typeof std === 'number') {
      return { approved: { rate: std, idealOutput: std > 0 ? round(1 / std, 4) : null, packContent: null, packContentUnit: null, note: null, byName: null, at: null }, pending: null };
    }
    return { approved: std.approved || null, pending: std.pending || null };
  }
  // المعدّل المعتمَد فقط (هو ما يستخدمه التحليل)
  function approvedRate(std) {
    const o = stdObj(std);
    return o.approved && o.approved.rate > 0 ? o.approved.rate : null;
  }
  // تطبيع مدخلات المهندس إلى تعريف معيار
  function normDef(b, user) {
    const idealOutput = Number(b.idealOutput);
    if (!(idealOutput > 0)) return null;
    return {
      idealOutput: round(idealOutput, 4),
      rate: deriveRate(idealOutput),
      packContent: (b.packContent != null && b.packContent !== '' && Number(b.packContent) > 0) ? round(b.packContent, 4) : null,
      packContentUnit: String(b.packContentUnit || '').trim() || null,
      note: String(b.note || '').trim().slice(0, 240) || null,
      ...who(user)
    };
  }

  // ---------- تحليل المواد مقابل الإنتاجية ----------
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

    const prodMap = {}; // itemId|recipientKey|villaNo -> qty
    (project.workLogs || []).forEach(l => {
      if (!l.applied || !l.itemId) return;
      const villaNo = l.villaNo || '';
      if (villaFilter && villaNo !== villaFilter) return;
      const rk = recipientKeyOf(l.subId);
      const k = l.itemId + '|' + rk + '|' + villaNo;
      prodMap[k] = round2((prodMap[k] || 0) + (Number(l.appliedQty) || 0));
    });

    const matMap = {}; // itemId|materialId|recipientKey|villaNo -> qty
    wh.issues.forEach(x => {
      if (!x.boqItemId) return;
      const villaNo = x.villaNo || '';
      if (villaFilter && villaNo !== villaFilter) return;
      const rk = recipientKeyOf(x.subId);
      const k = x.boqItemId + '|' + x.materialId + '|' + rk + '|' + villaNo;
      matMap[k] = round2((matMap[k] || 0) + (Number(x.qty) || 0));
    });

    const rows = [];
    const villaCounts = {};
    let totalWasteValue = 0;
    Object.keys(matMap).forEach(k => {
      const [itemId, materialId, rk, villaNo] = k.split('|');
      const it = boqById.get(itemId);
      const mat = matById.get(materialId);
      const materialQty = matMap[k];
      const unitPrice = mat ? (Number(mat.unitPrice) || 0) : 0;
      const prodKey = itemId + '|' + rk + '|' + villaNo;
      const productivityQty = prodMap[prodKey] != null ? prodMap[prodKey] : 0;
      const hasProductivity = productivityQty > 0.001;
      const actualRate = hasProductivity ? round(materialQty / productivityQty, 5) : null;
      const rawStd = mp.standards[stdKey(itemId, materialId)];
      const std = approvedRate(rawStd);
      const standardPending = !!(stdObj(rawStd).pending);
      const hasStandard = std != null && std > 0;
      const idealOutput = hasStandard ? round(1 / std, 4) : null;
      let severity = 'none', diffPct = null, excess = null, wasteValue = 0, expectedQty = null;
      if (hasProductivity && hasStandard) {
        expectedQty = round2(std * productivityQty);          // المواد المتوقعة لهذا الإنتاج
        excess = round2(materialQty - expectedQty);           // الفرق بالكمية (+ = هدر)
        diffPct = round2(((actualRate - std) / std) * 100);
        wasteValue = excess > 0 ? round2(excess * unitPrice) : 0;
        if (diffPct >= 50) severity = 'red';
        else if (diffPct >= 20) severity = 'orange';
        else if (diffPct > mp.tolerancePct) severity = 'yellow';
        else severity = 'ok';
      }
      const row = {
        itemId, itemDesc: it ? it.desc : ('#' + itemId), itemUnit: it ? it.unit : '',
        materialId, materialName: mat ? mat.name : ('#' + materialId), materialUnit: mat ? mat.unit : '',
        unitPrice,
        recipientKey: rk, recipientName: recipientNameOf(project, rk),
        villaNo: villaNo || null,
        productivityQty, materialQty,
        actualRate, standardRate: hasStandard ? std : null, idealOutput,
        expectedQty, diffPct, excess, wasteValue,
        severity, hasProductivity, hasStandard, standardPending
      };
      rows.push(row);
      if (['red', 'orange', 'yellow'].includes(severity)) {
        totalWasteValue = round2(totalWasteValue + wasteValue);
        if (villaNo) villaCounts[villaNo] = (villaCounts[villaNo] || 0) + 1;
      }
    });
    rows.sort((a, b) => (b.wasteValue || 0) - (a.wasteValue || 0) || (b.diffPct || -999) - (a.diffPct || -999));

    const unassignedIssues = wh.issues.filter(x => !x.boqItemId && (!villaFilter || (x.villaNo || '') === villaFilter))
      .reduce((s, x) => s + (Number(x.qty) || 0), 0);

    const flagged = rows.filter(r => ['red', 'orange', 'yellow'].includes(r.severity));
    const verdict = flagged.length === 0 ? 'clean' : (rows.some(r => r.severity === 'red') ? 'severe' : 'warning');

    let villaStats = null;
    if (!villaFilter) {
      villaStats = Object.keys(villaCounts).map(no => ({ no, overCount: villaCounts[no] })).sort((a, b) => b.overCount - a.overCount);
    }

    return {
      verdict, rows, flaggedCount: flagged.length, totalRows: rows.length,
      totalWasteValue,
      unassignedIssuesQty: round2(unassignedIssues),
      villaStats, villaFilter: villaFilter || null
    };
  }

  // ---------- بناء عرض صفحة المعادلات ----------
  function standardsView(project, wh, mp) {
    const boqById = new Map((project.boqItems || []).map(it => [it.id, it]));
    const matById = new Map(wh.materials.map(m => [m.id, m]));
    const rows = Object.keys(mp.standards).map(k => {
      const [itemId, materialId] = k.split('|');
      const it = boqById.get(itemId), mat = matById.get(materialId);
      const o = stdObj(mp.standards[k]);
      return {
        itemId, materialId,
        itemDesc: it ? it.desc : ('#' + itemId), itemUnit: it ? it.unit : '',
        materialName: mat ? mat.name : ('#' + materialId), materialUnit: mat ? mat.unit : '',
        unitPrice: mat ? (Number(mat.unitPrice) || 0) : 0,
        approved: o.approved, pending: o.pending
      };
    }).sort((a, b) => (b.pending ? 1 : 0) - (a.pending ? 1 : 0) || a.itemDesc.localeCompare(b.itemDesc, 'ar'));
    return rows;
  }

  function fullStandardsResponse(req, p) {
    const wh = loadWarehouse(p.id);
    const mp = loadMp(p.id);
    return {
      rows: standardsView(p, wh, mp),
      tolerancePct: mp.tolerancePct,
      canPropose: canPropose(req.user, p),
      canApprove: canApprove(req.user, p),
      isOwner: isOwner(req.user),
      pendingCount: Object.values(mp.standards).filter(s => stdObj(s).pending).length,
      unitLabel: (p.info && p.info.unitLabel) || 'وحدة',
      boqItems: (p.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit })),
      materials: wh.materials.map(m => ({ id: m.id, name: m.name, unit: m.unit, unitPrice: Number(m.unitPrice) || 0 }))
    };
  }

  // ================= الصفحات =================
  app.get('/matprod', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'matprod.html')));
  app.get('/standards', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'standards.html')));

  // ================= تحليل المواد مقابل الإنتاجية =================
  app.get('/api/projects/:id/material-vs-productivity', auth, (req, res) => {
    const p = getProjectOr(req, res, 'view'); if (!p) return;
    const wh = loadWarehouse(p.id);
    const mp = loadMp(p.id);
    const villaFilter = req.query.villa ? String(req.query.villa) : null;
    const report = analyze(p, wh, mp, villaFilter);
    res.json({
      report,
      tolerancePct: mp.tolerancePct,
      canManage: canApprove(req.user, p),
      unitLabel: (p.info && p.info.unitLabel) || 'وحدة'
    });
  });

  // ================= صفحة المعادلات =================
  app.get('/api/projects/:id/standards', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    res.json(fullStandardsResponse(req, p));
  });

  // اقتراح/تعيين معيار. المالك يُعتمد مباشرة؛ مدير المشروع يذهب اقتراحه للمعلّقة.
  app.post('/api/projects/:id/standards/propose', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canPropose(req.user, p)) return res.status(403).json({ error: 'لا تملك صلاحية اقتراح المعايير' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim(), materialId = String(b.materialId || '').trim();
    if (!itemId || !materialId) return res.status(400).json({ error: 'البند والمادة مطلوبان' });
    const action = b.action === 'delete' ? 'delete' : 'set';
    const mp = loadMp(p.id);
    const k = stdKey(itemId, materialId);
    const cur = stdObj(mp.standards[k]);
    if (action === 'set') {
      const def = normDef(b, req.user);
      if (!def) return res.status(400).json({ error: 'أدخل الإنتاجية المثالية للوحدة (رقم أكبر من صفر)' });
      if (canApprove(req.user, p)) {
        mp.standards[k] = { approved: def, pending: null };           // المالك: اعتماد مباشر
      } else {
        mp.standards[k] = { approved: cur.approved, pending: { ...def, action: 'set' } }; // مدير المشروع: معلّق
      }
    } else { // delete
      if (!cur.approved && !cur.pending) return res.status(404).json({ error: 'لا يوجد معيار لحذفه' });
      if (canApprove(req.user, p)) {
        delete mp.standards[k];                                        // المالك: حذف مباشر
      } else {
        if (!cur.approved) { delete mp.standards[k]; }                 // لا معتمَد: إلغاء المقترح
        else mp.standards[k] = { approved: cur.approved, pending: { ...who(req.user), action: 'delete' } };
      }
    }
    saveMp(p.id, mp);
    res.json({ ok: true, ...fullStandardsResponse(req, p) });
  });

  // اعتماد/رفض مقترح معلّق (المالك فقط)
  app.post('/api/projects/:id/standards/approve', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canApprove(req.user, p)) return res.status(403).json({ error: 'اعتماد المعايير صلاحية المالك فقط' });
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim(), materialId = String(b.materialId || '').trim();
    const decision = b.decision === 'reject' ? 'reject' : 'approve';
    const mp = loadMp(p.id);
    const k = stdKey(itemId, materialId);
    const cur = stdObj(mp.standards[k]);
    if (!cur.pending) return res.status(404).json({ error: 'لا يوجد مقترح معلّق لهذا البند/المادة' });
    if (decision === 'approve') {
      if (cur.pending.action === 'delete') {
        delete mp.standards[k];
      } else {
        const pend = { ...cur.pending }; delete pend.action;
        mp.standards[k] = { approved: { ...pend, ...who(req.user) }, pending: null };
      }
    } else { // reject
      if (!cur.approved) delete mp.standards[k];
      else mp.standards[k] = { approved: cur.approved, pending: null };
    }
    saveMp(p.id, mp);
    res.json({ ok: true, ...fullStandardsResponse(req, p) });
  });

  // هامش التفاوت المسموح (المالك)
  app.post('/api/projects/:id/matprod/tolerance', auth, (req, res) => {
    const p = getProjectOr(req, res); if (!p) return;
    if (!canApprove(req.user, p)) return res.status(403).json({ error: 'تعيين هامش التفاوت صلاحية المالك' });
    const pct = Number((req.body || {}).tolerancePct);
    if (!(pct >= 0) || pct > 100) return res.status(400).json({ error: 'هامش التفاوت يجب أن يكون بين 0 و100' });
    const mp = loadMp(p.id);
    mp.tolerancePct = round2(pct);
    saveMp(p.id, mp);
    res.json({ ok: true, ...fullStandardsResponse(req, p) });
  });

  console.log('✓ وكيل المواد مقابل الإنتاجية + صفحة المعادلات (المعايير والاعتماد) مُركّب');
  return {};
};
