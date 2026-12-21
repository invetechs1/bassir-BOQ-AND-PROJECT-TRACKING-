'use strict';
/*
 * وحدة مصاريف وتكاليف المشروع (تتبّع تكاليف + ربحية، تغذّي Bassir ERP ولا تحل محله):
 * تسجّل المواد (بفواتير الموردين) والرواتب الموزّعة والنثريات، وتجمّع تكلفة مستخلصات الباطن
 * ومستخلصات العميل حيّاً من ملف المشروع (بلا ازدواج)، وتعرض ربحية المشروع (الإيراد ناقص التكلفة).
 * تتبّع تكاليف فقط — ليست محاسبة: لا قيود دفتر أستاذ، لا احتساب رواتب فعلي (GOSI/WPS)،
 * لا تنفيذ دفع فعلي، لا إقرارات ضريبية.
 *
 * دورة حياة المصروف: مدير المشروع (pm) يُدخل المصروف فقط (بلا اعتماد ولا دفع) ← المالك/الإدارة
 * (admin/client) يعتمده كاملاً أو جزئياً أو يرفضه ← بعد الاعتماد فقط، المالك يسجّل مبلغ الدفع الفعلي
 * ويرفع كشف التحويل البنكي كإثبات. كل خطوة منفصلة عن التي تليها ومحفوظة بصلاحية مختلفة.
 *
 * التخزين منفصل عمداً عن ملف المشروع (data/expenses/<projectId>.json) حتى لا يُفقد أو يُستبدل
 * عند أي حفظ كامل لبيانات المشروع (PUT /api/projects/:id يستبدل الملف بالكامل).
 */
const path = require('path');
const crypto = require('crypto');

module.exports = function initExpenses(ctx) {
  const {
    app, DATA_DIR, PUBLIC_DIR,
    readJSON, writeJSON, fs,
    auth, isAdmin, loadProject, canAccessProject, hasPerm,
    companyIntegration, setIntegrationStatus
  } = ctx;

  const EXPENSES_DIR = path.join(DATA_DIR, 'expenses');
  fs.mkdirSync(EXPENSES_DIR, { recursive: true });

  const expenseFile = projectId => path.join(EXPENSES_DIR, String(projectId) + '.json');
  const loadExpenses = projectId => { const d = readJSON(expenseFile(projectId), { version: 0, items: [] }); fixStatuses(d.items); return d; };
  const saveExpenses = (projectId, data) => writeJSON(expenseFile(projectId), data);
  // أصناف المستودع لهذا المشروع — للتحقّق أن مصروف المواد مربوط بصنف موجود فعلاً في المستودع
  const WH_DIR = path.join(DATA_DIR, 'warehouse');
  function warehouseMaterials(pid) {
    const o = readJSON(path.join(WH_DIR, String(pid) + '.json'), { materials: [] });
    return Array.isArray(o.materials) ? o.materials : [];
  }

  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const genId = () => 'exp_' + crypto.randomBytes(10).toString('hex');
  const now = () => new Date().toISOString();
  const TYPES = ['material', 'salary', 'other'];

  // من يدير (إضافة/تعديل/مزامنة)؟ — تُفرض الآن عبر صلاحيات فريق المشروع (صفحة expenses)، بنفس الافتراضي
  // السابق (admin/client/pmo/pm) لمن لم يُخصَّص له فريق مشروع صراحةً.
  // الحذف مستثنى عمداً من هذا الفحص (انظر أسفل) — أي مستخدم يملك صلاحية الوصول لهذا المشروع يمكنه الحذف،
  // بصرف النظر عن دوره، لأن هذه وحدة تتبّع تكاليف وليست دفتر محاسبة (انظر التعليق أعلى الملف).
  const canManage = (user, project, action) => hasPerm(user, project, 'expenses', action || 'add');
  // من يعتمد/يرفض المصروف؟ أدمن النظام والعميل (مالك الشركة) فقط — وليس مدير المشاريع (pmo) ولا
  // مدير المشروع (pm) ولا الماليّة (finance). مدير المشروع يُدخل المصروف فقط؛ المالك يعتمده.
  const canApprove = user => isAdmin(user) || user.role === 'client';
  // من يسجّل الدفع ويرفع سند الدفع/كشف التحويل؟ المالك أو الأدمن أو موظف الماليّة (finance) —
  // موظف الماليّة يرفع سند الدفع فقط على مصروف معتمد سلفاً؛ لا يُدخل مصروفاً ولا يعتمد.
  const canPay = user => isAdmin(user) || ['client', 'finance'].includes(user.role);
  // من يملك صلاحية التراجع عن سجل اعتماد (Redo)؟ أدمن النظام فقط — ليس العميل (مالك الشركة) ولا أي دور آخر.
  // أضيق عمداً من canApprove: التراجع عن اعتماد سابق إجراء حسّاس يُترك لأدمن النظام وحده.
  const canRedo = user => isAdmin(user);
  // المساهمة الفعلية للمصروف في إجمالي التكلفة/الربحية بعد الاعتماد:
  // مرفوض أو تراجَع عن كل اعتماده = صفر، معتمد جزئياً = المبلغ المعتمد فقط،
  // معتمد كامل أو لم يُراجَع بعد قط = كامل المبلغ (عدم تغيير سلوك المصاريف القديمة التي لا تحمل حالة اعتماد أصلاً — توافق خلفي).
  // ملاحظة: 'not_approved' (نتيجة تراجع كامل عن الاعتماد عبر /approvals/reverse) تختلف عمداً عن 'pending'
  // (لم يُراجَع بعد قط) رغم تشابه عرضهما — الأولى تعني "كان معتمداً ثم أُلغي" فلا تُحتسب تكلفتها بعد الآن.
  // الاعتماد والدفع والمتبقي كلها بالإجمالي شاملاً الضريبة (ما يُحوَّل فعلاً للمورّد)، بينما التكلفة في الربحية بدون ضريبة.
  // grossOf: الإجمالي شامل الضريبة. approvedGross: المعتمد شاملاً الضريبة = المبلغ المعتمد المخزَّن (approvedAmount) محدوداً بالإجمالي.
  // الحالة تُشتق منه: 'approved' فقط إن بلغ المعتمد الإجمالي كاملاً شاملاً الضريبة، وإلا 'partially_approved'
  // (سجلات قديمة اعتُمد فيها المبلغ بدون الضريبة فقط تصبح جزئية — دون المساس بأي مبلغ مخزَّن).
  function grossOf(i) {
    const amt = Number(i.amount) || 0;
    const t = Number(i.total);
    return round2(t > 0 && !Number.isNaN(t) ? t : amt + (Number(i.vat) || 0));
  }
  function approvedGross(i) {
    if (i.status !== 'approved' && i.status !== 'partially_approved') return 0;
    if (i.approvedAmount === undefined || i.approvedAmount === null) return i.status === 'approved' ? grossOf(i) : 0;
    return round2(Math.min(Number(i.approvedAmount) || 0, grossOf(i)));
  }
  // الحالة الصحيحة لمصروف معتمَد (كلياً/جزئياً) بحسب المعتمد مقابل الإجمالي شاملاً الضريبة؛ غير ذلك تبقى حالته
  function statusFor(i) {
    if (i.status !== 'approved' && i.status !== 'partially_approved') return i.status;
    const ag = approvedGross(i);
    if (ag >= grossOf(i) - 0.01) return 'approved';
    return ag > 0.01 ? 'partially_approved' : i.status;
  }
  // تصحيح حالات السجلات التاريخية (الحالة فقط — لا تُمسّ المبالغ المعتمدة أو المدفوعة): يُعيد عدد المصحَّح
  function fixStatuses(items) {
    let n = 0;
    (items || []).forEach(i => { const st = statusFor(i); if (st !== i.status) { i.status = st; n++; } });
    return n;
  }
  function approvedCost(i) {
    if (i.status === 'rejected' || i.status === 'not_approved') return 0;
    if (i.status === 'partially_approved' || i.status === 'approved') {
      // المعتمد شامل الضريبة ← نحوّله لحصته من المبلغ بدون ضريبة حتى لا تُحتسب الضريبة تكلفةً مرتين
      const g = grossOf(i);
      const part = g > 0 ? approvedGross(i) / g : 0;
      return round2((Number(i.amount) || 0) * part);
    }
    return round2(Number(i.amount) || 0);
  }
  // معرّف ثابت لكل سجل اعتماد: الجديد يُخزَّن له معرّف حقيقي عند الإنشاء، والقديم (قبل هذا التحديث)
  // يُحسَب حتمياً من محتواه (لا يُخزَّن ولا يتغيّر طالما لم يتغيّر السجل) — بلا تلفيق لسجلات تاريخية غير موجودة.
  function idOfApproval(a, idx) {
    if (a.id) return a.id;
    return 'legacy_' + idx + '_' + crypto.createHash('md5').update(String(a.amount) + '|' + String(a.by) + '|' + String(a.at)).digest('hex').slice(0, 8);
  }
  function shapeApprovalsForResponse(exp) {
    return (exp.approvals || []).map((a, idx) => ({ ...a, id: idOfApproval(a, idx) }));
  }

  function loadProjectOr404(req, res, action) {
    const id = Number(req.params.id);
    const p = loadProject(id);
    if (!p) { res.status(404).json({ error: 'project_not_found' }); return null; }
    if (!canAccessProject(req.user, p)) { res.status(403).json({ error: 'no_project_access' }); return null; }
    if (action && !hasPerm(req.user, p, 'expenses', action)) { res.status(403).json({ error: 'لا تملك صلاحية ' + action + ' على المصاريف' }); return null; }
    return p;
  }

  // ---------- ربحية المشروع: إيراد حيّ من مستخلصات العميل، تكلفة الباطن حيّة من مستخلصاته، + النثريات هنا ----------
  function profitability(project, items) {
    const mus = project.mustakhlasat || [];
    const revenueCertified = round2(mus.filter(m => ['approved', 'paid'].includes(m.status)).reduce((s, m) => s + (Number(m.gross) || 0), 0));
    const revenueSubmitted = round2(mus.filter(m => m.status === 'submitted').reduce((s, m) => s + (Number(m.gross) || 0), 0));
    const revenueCollected = round2(mus.reduce((s, m) => s + (m.payments || []).reduce((a, p) => a + (Number(p.amount) || 0), 0), 0));

    const subMus = project.subMustakhlasat || [];
    const costSubcontractors = round2(subMus.filter(m => m.status !== 'rejected').reduce((s, m) => s + (Number(m.gross) || 0), 0));
    // مصاريف ذاتية فقط (bearer='own') تُحتسب على تكلفة المشروع — المحمّلة على مقاول باطن تُسترد منه فلا تُحمَّل على المشروع
    const ownItems = items.filter(i => i.bearer !== 'sub');
    const costMaterials = round2(ownItems.filter(i => i.type === 'material').reduce((s, i) => s + approvedCost(i), 0));
    const costSalaries = round2(ownItems.filter(i => i.type === 'salary').reduce((s, i) => s + approvedCost(i), 0));
    const costOther = round2(ownItems.filter(i => i.type === 'other').reduce((s, i) => s + approvedCost(i), 0));
    const costTotal = round2(costSubcontractors + costMaterials + costSalaries + costOther);
    const chargedToSubs = round2(items.filter(i => i.bearer === 'sub').reduce((s, i) => s + approvedCost(i), 0));

    const margin = round2(revenueCertified - costTotal);
    const marginPct = revenueCertified > 0 ? round2(margin / revenueCertified * 100) : 0;

    return {
      revenue: { certified: revenueCertified, submitted: revenueSubmitted, collected: revenueCollected },
      costs: { subcontractors: costSubcontractors, materials: costMaterials, salaries: costSalaries, other: costOther, total: costTotal },
      chargedToSubs,
      margin, marginPct
    };
  }

  // ------- توزيع المواد ومراقبة التكلفة (المواد راحت وين؟ وكم كلّفت الوحدة مقابل المستهدف؟) -------
  // يقرأ المصاريف المخزّنة هنا مباشرة (materialQty/warehouseMaterialId على كل مصروف مواد) — نفس الحقول
  // التي تعتمد عليها وحدة المستودع (warehouse/index.js: purchasedByMaterial) لمطابقة المشتريات بالوارد.
  function materialReport(project, items, targets) {
    const boq = project.boqItems || [];
    const boqById = new Map(boq.map(it => [it.id, it]));
    const subName = id => { const s = (project.subcontractors || []).find(x => x.id === id); return s ? s.name : ('#' + id); };
    const mats = items.filter(e => e.type === 'material');
    const byItem = {};       // itemId -> { spent, own, subs:{subId:amt}, qty, count }
    const bySink = {};       // 'own' | 'sub:<id>' -> amount  (المواد راحت لمن)
    let totalMaterial = 0, unassigned = 0, toSubs = 0, toOwn = 0;
    mats.forEach(e => {
      const amt = approvedCost(e); // اتساقاً مع الربحية: المعتمد فقط، ليس كامل المبلغ المُدخَل
      totalMaterial = round2(totalMaterial + amt);
      const isSub = e.bearer === 'sub' && e.subId;
      const sinkKey = isSub ? ('sub:' + e.subId) : 'own';
      bySink[sinkKey] = round2((bySink[sinkKey] || 0) + amt);
      if (isSub) toSubs = round2(toSubs + amt); else toOwn = round2(toOwn + amt);
      const iid = e.boqItemId && boqById.has(e.boqItemId) ? e.boqItemId : null;
      if (!iid) { unassigned = round2(unassigned + amt); return; }
      if (!byItem[iid]) byItem[iid] = { spent: 0, own: 0, subs: {}, qty: 0, count: 0 };
      const g = byItem[iid];
      g.spent = round2(g.spent + amt); g.qty = round2(g.qty + (Number(e.materialQty) || 0)); g.count++;
      if (isSub) g.subs[e.subId] = round2((g.subs[e.subId] || 0) + amt);
      else g.own = round2(g.own + amt);
    });
    const rows = boq.filter(it => byItem[it.id] || targets[it.id] != null).map(it => {
      const g = byItem[it.id] || { spent: 0, own: 0, subs: {}, qty: 0, count: 0 };
      const executed = Number(it.executedQty) || 0;
      const actualRate = executed > 0 ? round2(g.spent / executed) : 0;
      const target = targets[it.id] != null ? round2(targets[it.id]) : null;
      const targetBudget = target != null ? round2(executed * target) : null;
      const variance = target != null ? round2(g.spent - targetBudget) : null;
      return {
        itemId: it.id, desc: it.desc, unit: it.unit, executed, contractRate: Number(it.unitRate) || 0,
        spent: g.spent, coveredQty: g.qty, count: g.count, own: g.own,
        subs: Object.entries(g.subs).map(([sid, a]) => ({ subId: Number(sid), name: subName(Number(sid)), amount: a })),
        actualRate, target, targetBudget, variance,
        variancePct: (targetBudget > 0 ? round2(variance / targetBudget * 100) : null),
        over: variance != null && variance > 0.5
      };
    }).sort((a, b) => (b.variance || 0) - (a.variance || 0));
    const distribution = Object.entries(bySink).map(([k, a]) => ({
      key: k, name: k === 'own' ? 'ذاتي (على الشركة)' : subName(Number(k.split(':')[1])), amount: a,
      pct: totalMaterial > 0 ? round2(a / totalMaterial * 100) : 0
    })).sort((a, b) => b.amount - a.amount);
    const overCount = rows.filter(r => r.over).length;
    const overTotal = round2(rows.reduce((s, r) => s + (r.over ? r.variance : 0), 0));
    return { totalMaterial, assigned: round2(totalMaterial - unassigned), unassigned, toSubs, toOwn, rows, distribution, overCount, overTotal };
  }

  // ---------- دفع المصروف إلى Bassir ERP (باتجاه واحد، لا يوقف الحفظ مهما حدث) ----------
  async function pushExpenseToErp(project, exp) {
    const cfg = companyIntegration(project.companyId);
    if (!cfg.enabled || !cfg.url) return { ok: false, reason: 'integration_disabled' };
    const payload = {
      event: 'expense.created', source: 'azoom-project-tracking', sentAt: now(),
      project: { id: project.id, name: (project.info || {}).name || '' },
      expense: {
        id: exp.id, type: exp.type, date: exp.date, description: exp.description, supplier: exp.supplier || '',
        amount: exp.amount, vat: exp.vat, total: exp.total, taxInvoiceNo: exp.taxInvoiceNo || '',
        taxInvoiceDate: exp.taxInvoiceDate || '', category: exp.category || '', month: exp.month || ''
      }
    };
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers[cfg.authHeader || 'Authorization'] = (cfg.authPrefix !== undefined ? cfg.authPrefix : 'Bearer ') + cfg.apiKey;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 12000);
      const r = await fetch(cfg.url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal });
      clearTimeout(t);
      const status = r.ok ? ('success — ' + exp.id + ' (HTTP ' + r.status + ')') : ('failed — HTTP ' + r.status);
      setIntegrationStatus(project.companyId, status);
      return { ok: r.ok, status };
    } catch (e) {
      const status = 'send failed: ' + (e && e.message ? e.message : 'connection error');
      setIntegrationStatus(project.companyId, status);
      return { ok: false, status };
    }
  }

  // ---------- فحص صحة سجل المصروف ----------
  function validateExpense(body, project) {
    const type = String(body.type || '');
    if (!TYPES.includes(type)) return 'نوع المصروف غير معروف';
    if (!body.date) return 'التاريخ مطلوب';
    const amount = Number(body.amount);
    if (!(amount > 0)) return 'المبلغ مطلوب ويجب أن يكون أكبر من صفر';
    if (!body.description || !String(body.description).trim()) return 'الوصف مطلوب';
    // عرض السعر يُرفع عند الإدخال (اختياري)؛ الفاتورة وكشف الاستلام يصلان لاحقاً بعد التحويل —
    // لذا لا يُشترط أي مستند عند إنشاء مصروف المواد (كان يُشترط سابقاً قبل فصل المستندات الثلاثة).
    if (body.boqItemId && !(project.boqItems || []).some(i => i.id === body.boqItemId)) {
      return 'رقم البند غير موجود في جدول الكميات';
    }
    // مصروف المواد: ربط البند + صنف المستودع + الكمية إلزامي (الصنف يُضاف في المستودع أولاً ثم يُطلب هنا)
    if (type === 'material') {
      if (!body.boqItemId) return 'ربط البند بجدول الكميات مطلوب لمصروف المواد';
      if (!body.warehouseMaterialId) return 'ربط صنف المستودع مطلوب لمصروف المواد — أضِف المادة في المستودع أولاً ثم اطلبها هنا';
      if (!warehouseMaterials(project.id).some(m => String(m.id) === String(body.warehouseMaterialId)))
        return 'صنف المستودع المحدَّد غير موجود — أضِف المادة في المستودع أولاً ثم اطلبها هنا';
      if (!(Number(body.materialQty) > 0)) return 'الكمية مطلوبة لمصروف المواد ويجب أن تكون أكبر من صفر';
    }
    const vatRate = Number(body.vatRate) || 0;
    if (vatRate < 0 || vatRate > 100) return 'نسبة الضريبة غير صحيحة';
    // التحميل على مقاول باطن: لا بد من مقاول صحيح مسجَّل في هذا المشروع
    if (body.bearer === 'sub') {
      const subId = Number(body.subId);
      if (!subId || !(project.subcontractors || []).some(s => s.id === subId)) return 'اختر مقاول باطن صحيحاً للتحميل عليه';
    }
    return null;
  }
  function cleanDocs(arr) {
    return Array.isArray(arr) ? arr.filter(d => d && d.url).map(d => ({ url: String(d.url), name: String(d.name || 'ملف') })).slice(0, 15) : [];
  }
  function buildExpenseFields(body) {
    const amount = round2(body.amount);
    const vatRate = Number(body.vatRate) || 0;
    const vat = round2(amount * vatRate / 100);
    const type = body.type;
    return {
      type, date: body.date, description: String(body.description).trim(),
      supplier: String(body.supplier || '').trim(), amount, vatRate, vat, total: round2(amount + vat),
      taxInvoiceNo: String(body.taxInvoiceNo || '').trim(), taxInvoiceDate: body.taxInvoiceDate || '',
      category: String(body.category || '').trim(), boqItemId: body.boqItemId || null,
      // الكمية التي تغطيها هذه المواد وربطها بصنف المستودع (اختياري) — لمطابقة المشتريات بالوارد في وحدة المستودع
      materialQty: type === 'material' ? (Number(body.materialQty) || 0) : 0,
      warehouseMaterialId: type === 'material' ? (body.warehouseMaterialId ? String(body.warehouseMaterialId) : null) : null,
      month: String(body.month || '').trim(), headcount: body.headcount != null ? Number(body.headcount) || 0 : null,
      // التحميل: 'own' = ذاتي (تكلفة مشروع كالمعتاد) | 'sub' = على مقاول باطن (يُستبعد من تكلفة المشروع ويُخصم من مستخلصه)
      bearer: body.bearer === 'sub' ? 'sub' : 'own',
      subId: body.bearer === 'sub' ? (Number(body.subId) || null) : null,
      // مستندات المصروف الثلاثة (يرفعها مدير المشروع): عرض السعر عند الإدخال، والفاتورة وكشف الاستلام بعد التحويل
      quoteDocs: cleanDocs(body.quoteDocs),        // عرض السعر (Quotation)
      invoiceDocs: cleanDocs(body.invoiceDocs),    // فاتورة المصروف (Invoice)
      deliveryDocs: cleanDocs(body.deliveryDocs),  // كشف الاستلام (Delivery note)
      docs: cleanDocs(body.docs)                   // مرفقات قديمة (توافق رجعي)
    };
  }
  // المصاريف المعتمدة (كلياً أو جزئياً) وبقي منها رصيد لم يُحوَّل بعد — لتنبيه الماليّة فور الاعتماد
  function awaitingPaymentList(items) {
    return (items || [])
      .filter(e => ['approved', 'partially_approved'].includes(e.status) && round2(approvedGross(e) - (e.paidAmount || 0)) > 0.01)
      .map(e => ({
        id: e.id, description: e.description, type: e.type,
        approvedAmount: approvedGross(e), paidAmount: round2(e.paidAmount || 0),
        remaining: round2(approvedGross(e) - (e.paidAmount || 0)),
        approvedBy: e.approvedBy, approvedAt: e.approvedAt
      }))
      .sort((a, b) => (b.approvedAt || '').localeCompare(a.approvedAt || ''));
  }

  // المصاريف المحمّلة على مقاولي الباطن وغير المخصومة بعد (لكل مقاول) — يستدعيها بنّاء مستخلص الباطن
  function outstandingSubCharges(items) {
    const bySub = {};
    (items || []).forEach(e => {
      if (e.bearer === 'sub' && e.subId && !e.settledMusNo && e.status !== 'rejected') {
        const k = e.subId;
        if (!bySub[k]) bySub[k] = { subId: e.subId, total: 0, byType: { material: 0, salary: 0, other: 0 }, count: 0, items: [] };
        bySub[k].total = round2(bySub[k].total + approvedCost(e));
        bySub[k].byType[e.type] = round2((bySub[k].byType[e.type] || 0) + approvedCost(e));
        bySub[k].count++;
        bySub[k].items.push({ id: e.id, type: e.type, amount: e.amount, description: e.description, date: e.date });
      }
    });
    return bySub;
  }

  // ---------- GET: البنود + ملخص الربحية + الصلاحيات ----------
  app.get('/api/projects/:id/expenses', auth, (req, res) => {
    const project = loadProjectOr404(req, res, 'view'); if (!project) return;
    const store = loadExpenses(project.id);
    const awaiting = awaitingPaymentList(store.items || []);
    res.json({
      items: (store.items || []).map(it => ({ ...it, approvals: shapeApprovalsForResponse(it) })),
      profitability: profitability(project, store.items || []),
      subs: (project.subcontractors || []).map(s => ({ id: s.id, name: s.name })),
      // لتقرير توزيع المواد (material-report) في الواجهة — نفس شكل البيانات المستخدم في وحدة المستودع
      boqItems: (project.boqItems || []).map(it => ({ id: it.id, desc: it.desc, unit: it.unit, executedQty: Number(it.executedQty) || 0, unitRate: Number(it.unitRate) || 0 })),
      materialTargets: store.materialTargets || {},
      subCharges: outstandingSubCharges(store.items || []),
      // ملخّص «بانتظار التحويل» لتنبيه الماليّة داخل التطبيق فور اعتماد المالك (القائمة الكاملة عبر /awaiting-payment)
      awaitingPayment: { count: awaiting.length, total: round2(awaiting.reduce((s, x) => s + x.remaining, 0)), latest: awaiting[0] || null },
      canManage: canManage(req.user, project, 'add'),
      canDelete: req.user.role !== 'finance' && hasPerm(req.user, project, 'expenses', 'delete'), // أي دور عدا الماليّة (انظر تعليق DELETE أدناه)
      canApprove: canApprove(req.user),
      canPay: canPay(req.user),
      canRedo: canRedo(req.user),
      role: req.user.role,
      integrationEnabled: !!companyIntegration(project.companyId).enabled
    });
  });

  // ---------- GET: قائمة المصاريف المعتمدة وبانتظار التحويل (يستدعيها بانر/استطلاع الماليّة) ----------
  app.get('/api/projects/:id/expenses/awaiting-payment', auth, (req, res) => {
    const project = loadProjectOr404(req, res); if (!project) return;
    const store = loadExpenses(project.id);
    res.json({ items: awaitingPaymentList(store.items || []) });
  });

  // ---------- GET: تقرير توزيع المواد ومراقبة التكلفة (المواد راحت وين + تكلفة الوحدة مقابل المستهدف) ----------
  app.get('/api/projects/:id/material-report', auth, (req, res) => {
    const project = loadProjectOr404(req, res, 'view'); if (!project) return;
    const store = loadExpenses(project.id);
    res.json({
      report: materialReport(project, store.items || [], store.materialTargets || {}),
      materialTargets: store.materialTargets || {},
      canApprove: canApprove(req.user)
    });
  });

  // ---------- POST: تعيين تكلفة المواد المستهدفة لكل وحدة من بند (مرجع المقارنة) — صلاحية الإدارة/المالك ----------
  app.post('/api/projects/:id/material-targets', auth, (req, res) => {
    const project = loadProjectOr404(req, res); if (!project) return;
    if (!canApprove(req.user)) return res.status(403).json({ error: 'تعيين المستهدف صلاحية الإدارة/المالك' });
    const b = req.body || {};
    const itemId = String(b.boqItemId || '').trim();
    if (!itemId || !(project.boqItems || []).some(it => it.id === itemId)) return res.status(400).json({ error: 'بند غير صحيح' });
    const store = loadExpenses(project.id);
    store.materialTargets = store.materialTargets || {};
    if (b.rate === null || b.rate === '' || Number(b.rate) <= 0) delete store.materialTargets[itemId];
    else store.materialTargets[itemId] = round2(b.rate);
    store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    res.json({ ok: true, materialTargets: store.materialTargets, report: materialReport(project, store.items || [], store.materialTargets) });
  });

  // ---------- GET: المصاريف المحمّلة على كل مقاول باطن وغير المسوَّاة بعد (يستدعيها بنّاء مستخلص الباطن) ----------
  app.get('/api/projects/:id/sub-charges', auth, (req, res) => {
    const project = loadProjectOr404(req, res, 'view'); if (!project) return;
    res.json({ bySub: outstandingSubCharges(loadExpenses(project.id).items || []) });
  });

  // ---------- POST: تسوية المصاريف المحمّلة على مقاول بعد خصمها في مستخلصه (تمنع الخصم المزدوج) ----------
  app.post('/api/projects/:id/sub-charges/settle', auth, (req, res) => {
    const project = loadProjectOr404(req, res, 'edit'); if (!project) return;
    const subId = Number((req.body || {}).subId);
    const musNo = String((req.body || {}).musNo || '').trim();
    if (!subId || !musNo) return res.status(400).json({ error: 'subId و musNo مطلوبان' });
    const store = loadExpenses(project.id);
    let settled = 0, count = 0;
    (store.items || []).forEach(e => {
      if (e.bearer === 'sub' && e.subId === subId && !e.settledMusNo && e.status !== 'rejected') {
        e.settledMusNo = musNo; e.settledAt = now();
        settled = round2(settled + approvedCost(e)); count++;
      }
    });
    if (count) { store.version = (store.version || 0) + 1; saveExpenses(project.id, store); }
    res.json({ ok: true, settled, count });
  });

  // ---------- POST: إضافة مصروف — مدير المشروع يُدخلها فقط، بلا اعتماد ولا دفع (خطوة منفصلة للمالك) ----------
  app.post('/api/projects/:id/expenses', auth, async (req, res) => {
    const project = loadProjectOr404(req, res, 'add'); if (!project) return;
    const err = validateExpense(req.body || {}, project);
    if (err) return res.status(400).json({ error: err });
    const store = loadExpenses(project.id);
    const exp = {
      id: genId(), ...buildExpenseFields(req.body || {}), by: req.user.name, createdAt: now(), updatedAt: now(), erpSyncedAt: null, erpStatus: '',
      status: 'pending', approvedAmount: 0, approvedBy: null, approvedAt: null, rejectReason: '', approvals: [],
      settledMusNo: null, settledAt: null, // تُخصَّص فقط عبر /sub-charges/settle بعد بناء مستخلص الباطن
      paidAmount: 0, paidAt: null, paymentRef: '', paymentDocs: [], payments: [] // تُخصَّص فقط عبر /review بعد الاعتماد
    };
    store.items = store.items || []; store.items.push(exp); store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    if ((req.body || {}).syncErp) {
      const r = await pushExpenseToErp(project, exp);
      exp.erpSyncedAt = now(); exp.erpStatus = r.status || (r.ok ? 'success' : 'failed');
      saveExpenses(project.id, store);
    }
    res.json({ ok: true, item: exp });
  });

  // ---------- PUT: تعديل مصروف — تعديل البيانات الأساسية فقط، لا يمسّ الاعتماد ولا الدفع ----------
  app.put('/api/projects/:id/expenses/:expId', auth, (req, res) => {
    const project = loadProjectOr404(req, res, 'edit'); if (!project) return;
    const store = loadExpenses(project.id);
    const exp = (store.items || []).find(x => x.id === req.params.expId);
    if (!exp) return res.status(404).json({ error: 'المصروف غير موجود' });
    const err = validateExpense(req.body || {}, project);
    if (err) return res.status(400).json({ error: err });
    // مُسوّاة بالفعل ضمن مستخلص مقاول باطن مرفوع — لا يجوز تغيير التحميل بعد ذلك حتى لا يختل مستخلصه
    if (exp.settledMusNo) {
      const bodyBearer = (req.body || {}).bearer === 'sub' ? 'sub' : 'own';
      const bodySubId = bodyBearer === 'sub' ? (Number((req.body || {}).subId) || null) : null;
      if (bodyBearer !== exp.bearer || bodySubId !== exp.subId) {
        return res.status(400).json({ error: 'هذا المصروف سُوّي ضمن مستخلص مقاول الباطن ' + exp.settledMusNo + ' — لا يمكن تغيير التحميل بعد التسوية' });
      }
    }
    const fields = buildExpenseFields(req.body || {});
    // بعد اعتماد المصروف (كلياً أو جزئياً): مدير المشروع (غير المعتمِد) لا يُعدّل بياناته الأساسية بعد الآن —
    // يفتحه لرفع المستندات (الفاتورة/كشف الاستلام) فقط. تُثبَّت كل الحقول الأساسية من السجل المخزّن،
    // وتبقى مستندات الحقول الثلاثة قابلة للتحديث دوماً مهما كانت الحالة.
    const locked = ['approved', 'partially_approved'].includes(exp.status) && !canApprove(req.user);
    if (locked) {
      ['type', 'date', 'description', 'supplier', 'amount', 'vatRate', 'vat', 'total', 'taxInvoiceNo', 'taxInvoiceDate',
       'category', 'boqItemId', 'warehouseMaterialId', 'month', 'headcount', 'bearer', 'subId'].forEach(k => { fields[k] = exp[k]; });
    }
    // تخفيض المبلغ الإجمالي إلى ما دون المعتمد الحالي يُعادل التراجع عن اعتماد (يُنقِص المعتمد ضمناً) —
    // نفس صلاحية ↩️ التراجع عن الاعتماد (أدمن النظام فقط)، ونفس مبدأ عدم المساس بالمدفوع صامتاً إطلاقاً
    // ولو كان المعدِّل أدمن النظام نفسه. فحص هذا قبل أي تعديل فعلي حتى لا يُترك أثر جزئي عند الرفض.
    const curApprovedAmount = approvedGross(exp), curPaidAmount = exp.paidAmount || 0;
    if (curApprovedAmount > Number(fields.total) + 0.01) {
      if (!canRedo(req.user)) {
        return res.status(400).json({ error: 'تخفيض المبلغ إلى ما دون المعتمد الحالي (' + curApprovedAmount + ') صلاحية أدمن النظام فقط — استخدم ↩️ التراجع عن الاعتماد بدل ذلك' });
      }
      const newApprovedAmount = round2(fields.total);
      if (newApprovedAmount < curPaidAmount - 0.01) {
        return res.status(400).json({ error: 'لا يمكن تخفيض المبلغ إلى هذا الحد لأن المعتمد الناتج (' + newApprovedAmount + ') يقل عمّا دُفع بالفعل (' + round2(curPaidAmount) + ') — عدّل سجل الدفع أولاً' });
      }
    }
    const prevApproved = curApprovedAmount, wasApproved = ['approved', 'partially_approved'].includes(exp.status);
    Object.assign(exp, fields, { updatedAt: now() });
    if (wasApproved) exp.approvedAmount = round2(Math.min(prevApproved, exp.total));
    // نُنزل الاعتماد الكامل إلى جزئي تلقائياً إن أصبح المعتمد أقل من المبلغ الجديد (مثلاً بعد زيادة المبلغ)
    // بدل ترك حالة غير متسقة (معتمد > المبلغ الفعلي) — لا يمسّ هذا المدفوع إطلاقاً (مفحوص أعلاه بالفعل).
    exp.status = statusFor(exp); // معتمد كلياً ↔ جزئياً بحسب المعتمد مقابل الإجمالي الجديد (زيادة أو تخفيض)
    store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    res.json({ ok: true, item: exp });
  });

  // ---------- DELETE: حذف مصروف — متاح لكل الأدوار المُدارة (عدا الماليّة)، إلا بعد الاعتماد فللمعتمِد فقط ----------
  app.delete('/api/projects/:id/expenses/:expId', auth, (req, res) => {
    const project = loadProjectOr404(req, res, 'delete'); if (!project) return;
    // الماليّة تصل للمشروع لرفع سند الدفع فقط (انظر canAccessProject في server.js) — لا تملك حذفاً
    if (req.user.role === 'finance') return res.status(403).json({ error: 'حذف المصاريف ليس من صلاحية الماليّة' });
    const store = loadExpenses(project.id);
    const existing = (store.items || []).find(x => x.id === req.params.expId);
    // مُسوّاة بالفعل ضمن مستخلص مقاول باطن مرفوع — حذفها يفقد الأثر المحاسبي لذلك المستخلص
    if (existing && existing.settledMusNo) {
      return res.status(400).json({ error: 'هذا المصروف سُوّي ضمن مستخلص مقاول الباطن ' + existing.settledMusNo + ' — لا يمكن حذفه' });
    }
    // دُفع بالفعل (كشف تحويل مرفوع) — حذفها يفقد أثر دفعة حقيقية فعلاً
    if (existing && existing.paidAmount > 0) {
      return res.status(400).json({ error: 'هذا المصروف سُجِّل دفعه بالفعل — لا يمكن حذفه' });
    }
    // بعد الاعتماد: لا يحذفه إلا المعتمِد (المالك/الأدمن) — مدير المشروع يفتحه لرفع المستندات فقط
    if (existing && ['approved', 'partially_approved'].includes(existing.status) && !canApprove(req.user)) {
      return res.status(403).json({ error: 'لا يمكن حذف مصروف معتمد — راجع صاحب الشركة' });
    }
    const before = (store.items || []).length;
    store.items = (store.items || []).filter(x => x.id !== req.params.expId);
    if (store.items.length === before) return res.status(404).json({ error: 'المصروف غير موجود' });
    store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    res.json({ ok: true });
  });

  // ---------- POST: اعتماد و/أو دفع مصروف — تراكمي (incremental): كل استدعاء يضيف مبلغاً للمعتمد/المدفوع
  // التراكمي، لا يستبدله. يسمح للمالك باعتماد مبلغ كبير على دفعات (اعتمد 25,000 اليوم ثم 30,000 لاحقاً
  // فيصبح الإجمالي 55,000)، وبالمثل تحويلات الماليّة تتراكم ولا تتجاوز المعتمد. سجلّ تدقيق كامل في
  // approvals[]/payments[]. القيم المطلَقة المخزَّنة من النسخة السابقة (قبل هذا التحديث) تبقى صالحة
  // كنقطة بداية تراكمية — لا تُفقَد ولا تُعاد تهيئتها.
  app.post('/api/projects/:id/expenses/:expId/review', auth, (req, res) => {
    const project = loadProjectOr404(req, res); if (!project) return;
    const store = loadExpenses(project.id);
    const exp = (store.items || []).find(x => x.id === req.params.expId);
    if (!exp) return res.status(404).json({ error: 'المصروف غير موجود' });
    const b = req.body || {};
    const wantsApproval = b.approveNow !== undefined && b.approveNow !== null && b.approveNow !== '';
    const wantsPayment = b.paidNow !== undefined && b.paidNow !== null && b.paidNow !== '';
    if (!wantsApproval && !wantsPayment) return res.status(400).json({ error: 'لا يوجد تغيير' });

    if (wantsApproval) {
      if (!canApprove(req.user)) return res.status(403).json({ error: 'اعتماد المصاريف صلاحية العميل أو أدمن النظام' });
      const inc = round2(Number(b.approveNow));
      if (!(inc > 0)) return res.status(400).json({ error: 'مبلغ الاعتماد الآن يجب أن يكون أكبر من صفر' });
      const grossTotal = grossOf(exp), curApproved = approvedGross(exp);
      const newTotal = round2(curApproved + inc);
      if (newTotal > grossTotal + 0.01) {
        return res.status(400).json({ error: 'إجمالي المعتمد بعد هذه الدفعة (' + newTotal + ') يتجاوز مبلغ المصروف شاملاً الضريبة (' + grossTotal + ') — الحد المتاح للاعتماد الآن ' + round2(Math.max(0, grossTotal - curApproved)) });
      }
      exp.approvals = exp.approvals || [];
      exp.approvals.push({ id: 'appr_' + crypto.randomBytes(6).toString('hex'), amount: inc, by: req.user.name, at: now(), reversed: false });
      exp.approvedAmount = Math.min(newTotal, grossTotal); // سماحية التقريب (0.01) لا تُخزَّن فوق الإجمالي
      exp.status = exp.approvedAmount >= grossTotal - 0.01 ? 'approved' : 'partially_approved';
      exp.approvedBy = req.user.name; exp.approvedAt = now(); exp.rejectReason = '';
    }

    if (wantsPayment) {
      if (!canPay(req.user)) return res.status(403).json({ error: 'تسجيل الدفع صلاحية العميل أو الماليّة أو أدمن النظام' });
      if (['pending', 'rejected', 'not_approved'].includes(exp.status)) return res.status(400).json({ error: 'لا يمكن تسجيل الدفع قبل اعتماد المصروف' });
      const inc = round2(Number(b.paidNow));
      if (!(inc > 0)) return res.status(400).json({ error: 'مبلغ التحويل الآن يجب أن يكون أكبر من صفر' });
      const newPaid = round2((exp.paidAmount || 0) + inc);
      const apprNow = approvedGross(exp);
      if (newPaid > apprNow + 0.01) {
        return res.status(400).json({ error: 'إجمالي المحوَّل بعد هذه الدفعة (' + newPaid + ') يتجاوز المعتمد (' + apprNow + ') — المتاح للتحويل الآن ' + round2(Math.max(0, apprNow - (exp.paidAmount || 0))) });
      }
      const docs = cleanDocs(b.paymentDocs);
      if (!docs.length) return res.status(400).json({ error: 'إرفاق كشف التحويل البنكي / سند الدفع إلزامي لتسجيل الدفع' });
      const paidAt = String(b.paidAt || '').slice(0, 10) || now().slice(0, 10);
      const ref = String(b.paymentRef || '').trim();
      exp.payments = exp.payments || [];
      exp.payments.push({ amount: inc, at: paidAt, ref, docs, by: req.user.name });
      exp.paidAmount = newPaid;
      // مرآة لآخر دفعة — توافقاً مع أي استهلاك قديم لهذه الحقول المفردة؛ السجل الكامل في payments[]
      exp.paidAt = paidAt; exp.paymentRef = ref; exp.paymentDocs = docs;
    }

    exp.updatedAt = now();
    store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    res.json({ ok: true, item: exp });
  });

  // ---------- POST: التراجع عن سجل/سجلات اعتماد محدَّدة (Redo) — نفس صلاحية الاعتماد، ولا يمسّ الدفعات إطلاقاً.
  // يسمح باختيار أكثر من سجل دفعة واحدة؛ كل سجل يُعلَّم reversed=true ويبقى محفوظاً للتدقيق (لا يُحذف ولا يُعاد تخصيص
  // سجل سبق التراجع عنه). يُمنع إنزال المعتمد تحت المدفوع فعلاً — فصل الاعتماد عن الدفع يبقى صارماً كما في /review.
  app.post('/api/projects/:id/expenses/:expId/approvals/reverse', auth, (req, res) => {
    const project = loadProjectOr404(req, res); if (!project) return;
    if (!canRedo(req.user)) return res.status(403).json({ error: 'التراجع عن الاعتماد صلاحية أدمن النظام فقط' });
    const store = loadExpenses(project.id);
    const exp = (store.items || []).find(x => x.id === req.params.expId);
    if (!exp) return res.status(404).json({ error: 'المصروف غير موجود' });
    if (['pending', 'rejected', 'not_approved'].includes(exp.status)) {
      return res.status(400).json({ error: 'لا يوجد اعتماد على هذا المصروف للتراجع عنه' });
    }
    exp.approvedAmount = approvedGross(exp); // نفس تفسير المعتمد شاملاً الضريبة (لا يُحفظ إلا مع نجاح التراجع)
    const b = req.body || {};
    const reason = String(b.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'سبب التراجع إلزامي' });
    const ids = Array.isArray(b.approvalIds) ? b.approvalIds.map(String).filter(Boolean) : [];
    const includeLegacy = !!b.includeLegacy;
    if (!ids.length && !includeLegacy) return res.status(400).json({ error: 'اختر سجل اعتماد واحداً على الأقل للتراجع عنه' });

    exp.approvals = exp.approvals || [];
    const idSet = new Set(ids);
    const matched = [];
    exp.approvals.forEach((a, idx) => { if (idSet.has(idOfApproval(a, idx))) matched.push({ a, aid: idOfApproval(a, idx) }); });
    if (matched.length !== ids.length) return res.status(400).json({ error: 'أحد سجلات الاعتماد المحدَّدة غير موجود' });
    if (matched.some(m => m.a.reversed)) return res.status(400).json({ error: 'أحد سجلات الاعتماد المحدَّدة تم التراجع عنه بالفعل' });

    // الرصيد القديم غير المُتتبَّع بسجلات فردية (معتمدات سابقة على تفعيل هذا التتبع) — لا يُفبرَك له سجل تاريخي،
    // بل يُنشأ سجل جديد الآن يمثّل هذا الإجراء نفسه (التراجع الحالي)، موسوماً بوضوح كرصيد قديم لا تفصيل له.
    if (includeLegacy) {
      const trackedUnreversed = round2(exp.approvals.filter(a => !a.reversed).reduce((s, a) => s + (Number(a.amount) || 0), 0));
      const legacyAmount = round2((exp.approvedAmount || 0) - trackedUnreversed);
      if (legacyAmount > 0.01) {
        const legacyEntry = {
          id: 'legacy_bulk_' + crypto.randomBytes(6).toString('hex'), amount: legacyAmount, by: null,
          at: exp.approvedAt || exp.createdAt, reversed: false, legacy: true
        };
        exp.approvals.push(legacyEntry);
        matched.push({ a: legacyEntry, aid: legacyEntry.id });
      }
    }
    if (!matched.length) return res.status(400).json({ error: 'لا يوجد ما يُتراجع عنه' });

    const sum = round2(matched.reduce((s, m) => s + (Number(m.a.amount) || 0), 0));
    const newApproved = round2(Math.max(0, (exp.approvedAmount || 0) - sum));
    if (newApproved < (exp.paidAmount || 0) - 0.01) {
      return res.status(400).json({
        error: 'لا يمكن التراجع عن هذا المبلغ (' + sum + ') لأن المعتمد الناتج (' + newApproved + ') يقل عمّا دُفع بالفعل (' + round2(exp.paidAmount || 0) + ') — عدّل سجل الدفع أولاً أو اختر سجلات أقل'
      });
    }

    matched.forEach(m => {
      m.a.id = m.aid; // يُثبَّت معرّف السجلات القديمة المحسوبة حتماً حتى يبقى ثابتاً بعد هذا الحفظ
      m.a.reversed = true; m.a.reversedBy = req.user.name; m.a.reversedAt = now(); m.a.reverseReason = reason;
    });
    exp.approvedAmount = newApproved;
    exp.status = newApproved <= 0.01 ? 'not_approved' : (newApproved >= grossOf(exp) - 0.01 ? 'approved' : 'partially_approved');
    exp.approvalReversals = exp.approvalReversals || [];
    exp.approvalReversals.push({ id: 'rev_' + crypto.randomBytes(6).toString('hex'), approvalIds: matched.map(m => m.aid), amount: sum, by: req.user.name, at: now(), reason });
    exp.updatedAt = now();
    store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    res.json({ ok: true, item: { ...exp, approvals: shapeApprovalsForResponse(exp) } });
  });

  // ---------- POST: رفض مصروف ----------
  app.post('/api/projects/:id/expenses/:expId/reject', auth, (req, res) => {
    const project = loadProjectOr404(req, res); if (!project) return;
    if (!canApprove(req.user)) return res.status(403).json({ error: 'رفض المصاريف صلاحية العميل أو أدمن النظام' });
    const store = loadExpenses(project.id);
    const exp = (store.items || []).find(x => x.id === req.params.expId);
    if (!exp) return res.status(404).json({ error: 'المصروف غير موجود' });
    if (exp.paidAmount > 0) return res.status(400).json({ error: 'هذا المصروف دُفع بالفعل — لا يمكن رفضه' });
    exp.status = 'rejected'; exp.approvedAmount = 0;
    exp.rejectReason = String((req.body || {}).reason || '').trim();
    exp.approvedBy = req.user.name; exp.approvedAt = now();
    store.version = (store.version || 0) + 1;
    saveExpenses(project.id, store);
    res.json({ ok: true, item: exp });
  });

  // ---------- POST: دفع مصروف واحد يدوياً لـ Bassir ERP ----------
  app.post('/api/projects/:id/expenses/:expId/sync', auth, async (req, res) => {
    const project = loadProjectOr404(req, res, 'edit'); if (!project) return;
    const store = loadExpenses(project.id);
    const exp = (store.items || []).find(x => x.id === req.params.expId);
    if (!exp) return res.status(404).json({ error: 'المصروف غير موجود' });
    const cfg = companyIntegration(project.companyId);
    if (!cfg.enabled || !cfg.url) return res.status(400).json({ error: 'تكامل Bassir ERP غير مفعّل لهذه الشركة' });
    const r = await pushExpenseToErp(project, exp);
    exp.erpSyncedAt = now(); exp.erpStatus = r.status || (r.ok ? 'success' : 'failed');
    saveExpenses(project.id, store);
    res.json({ ok: r.ok, status: exp.erpStatus });
  });

  // ---------- صفحة المصاريف الثابتة ----------
  app.get('/expenses', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'expenses.html')));

  // تصحيح لمرة واحدة عند الإقلاع (idempotent): مصاريف مُعلَّمة «معتمد» رغم أن المعتمد أقل من الإجمالي شاملاً الضريبة تصبح
  // «معتمد جزئياً». الحالة فقط — لا تُعدَّل المبالغ المعتمدة/المدفوعة ولا سجلات الاعتماد والدفع. نسخة احتياطية قبل أول تعديل لكل ملف.
  try {
    fs.readdirSync(EXPENSES_DIR).filter(f => /^\d+\.json$/.test(f)).forEach(f => {
      const file = path.join(EXPENSES_DIR, f);
      const d = readJSON(file, null);
      if (!d || !Array.isArray(d.items)) return;
      const before = d.items.map(i => i.status);
      const n = fixStatuses(d.items);
      if (!n) return;
      const bak = file + '.bak-status-fix';
      if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
      writeJSON(file, d);
      const ids = d.items.filter((i, k) => i.status !== before[k]).map(i => i.id).join(',');
      console.log('✓ مصاريف: صُحّحت حالة ' + n + ' سجل في ' + f + ' (' + ids + ') — المبالغ لم تُمسّ');
    });
  } catch (e) { console.error('تعذّر تصحيح حالات المصاريف:', e.message); }

  return { profitability, loadExpenses };
};
