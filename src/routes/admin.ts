import { Router } from 'express';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth.js';
import { prisma } from '../lib/db.js';
import { writeAudit } from '../services/audit.js';

export const adminRouter = Router();

adminRouter.use(requireAuth);

// Get current fee (public for display on submit form — allow unauthenticated for fee amount only)
export const getCurrentFee = async () => {
  return prisma.feeSchedule.findFirst({
    where: { effectiveFrom: { lte: new Date() } },
    orderBy: { effectiveFrom: 'desc' },
  });
};

adminRouter.get('/fee', async (_req, res) => {
  const fee = await getCurrentFee();
  if (!fee) {
    res.json({ amount: null, currency: 'NGN', name: null });
    return;
  }
  res.json({
    amount: fee.amount.toString(),
    currency: fee.currency,
    name: fee.name,
    effectiveFrom: fee.effectiveFrom,
  });
});

adminRouter.post('/fee', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const { amount, currency, name } = req.body;
  const num = parseFloat(amount);
  if (isNaN(num) || num < 0) {
    res.status(400).json({ error: 'Valid amount required' });
    return;
  }
  const fee = await prisma.feeSchedule.create({
    data: {
      amount: num,
      currency: String(currency ?? 'NGN').trim() || 'NGN',
      name: String(name ?? '').trim() || null,
      setByUserId: req.user!.userId,
    },
  });
  await writeAudit({
    action: 'FEE_SCHEDULE_SET',
    actorId: req.user!.userId,
    entityType: 'fee_schedule',
    entityId: fee.id,
    details: { amount: fee.amount.toString(), currency: fee.currency },
    ip: req.ip ?? req.socket.remoteAddress,
  });
  res.json({
    id: fee.id,
    amount: fee.amount.toString(),
    currency: fee.currency,
    name: fee.name,
    effectiveFrom: fee.effectiveFrom,
  });
});

const RECEIPT_APPROVED_BY_KEY = 'receipt_approved_by_name';
const RECEIPT_APPROVAL_POST_KEY = 'receipt_approval_post';
const RECEIPT_FEE_TYPE_KEY = 'receipt_fee_type_label';

adminRouter.get('/receipt-approval-name', async (_req, res) => {
  try {
    const [nameRow, postRow] = await Promise.all([
      prisma.systemSetting.findUnique({ where: { key: RECEIPT_APPROVED_BY_KEY } }),
      prisma.systemSetting.findUnique({ where: { key: RECEIPT_APPROVAL_POST_KEY } }),
    ]);
    const approvedByName = nameRow?.value?.trim() || null;
    const approvalPost = postRow?.value?.trim() || null;
    res.json({ approvedByName, approvalPost });
  } catch (e) {
    console.error('GET receipt-approval-name:', e);
    res.status(500).json({
      error: 'Failed to load setting. Run in backend: npm run db:push',
    });
  }
});

adminRouter.post('/receipt-approval-name', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  try {
    const approvedByName = String(req.body?.approvedByName ?? '').trim() || null;
    const approvalPost = String(req.body?.approvalPost ?? '').trim() || null;
    await Promise.all([
      prisma.systemSetting.upsert({
        where: { key: RECEIPT_APPROVED_BY_KEY },
        create: { key: RECEIPT_APPROVED_BY_KEY, value: approvedByName ?? '' },
        update: { value: approvedByName ?? '' },
      }),
      prisma.systemSetting.upsert({
        where: { key: RECEIPT_APPROVAL_POST_KEY },
        create: { key: RECEIPT_APPROVAL_POST_KEY, value: approvalPost ?? '' },
        update: { value: approvalPost ?? '' },
      }),
    ]);
    await writeAudit({
      action: 'RECEIPT_APPROVAL_SET',
      actorId: req.user!.userId,
      entityType: 'system_setting',
      entityId: RECEIPT_APPROVED_BY_KEY,
      details: JSON.stringify({ approvedByName, approvalPost }),
      ip: req.ip ?? req.socket.remoteAddress,
    });
    res.json({ approvedByName, approvalPost });
  } catch (e) {
    console.error('POST receipt-approval-name:', e);
    const msg = e instanceof Error ? e.message : String(e);
    const hint = /no such table|SQLITE_ERROR|does not exist/i.test(msg)
      ? ' Database may be missing the SystemSetting table. In the backend folder run: npm run db:push'
      : '';
    res.status(500).json({ error: 'Failed to save approval name.' + hint });
  }
});

adminRouter.get('/receipt-fee-type', async (_req, res) => {
  try {
    const row = await prisma.systemSetting.findUnique({
      where: { key: RECEIPT_FEE_TYPE_KEY },
    });
    const feeTypeLabel = row?.value?.trim() || null;
    res.json({ feeTypeLabel });
  } catch (e) {
    console.error('GET receipt-fee-type:', e);
    res.status(500).json({ error: 'Failed to load setting.' });
  }
});

adminRouter.post('/receipt-fee-type', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  try {
    const feeTypeLabel = String(req.body?.feeTypeLabel ?? '').trim() || null;
    await prisma.systemSetting.upsert({
      where: { key: RECEIPT_FEE_TYPE_KEY },
      create: { key: RECEIPT_FEE_TYPE_KEY, value: feeTypeLabel ?? '' },
      update: { value: feeTypeLabel ?? '' },
    });
    await writeAudit({
      action: 'RECEIPT_FEE_TYPE_SET',
      actorId: req.user!.userId,
      entityType: 'system_setting',
      entityId: RECEIPT_FEE_TYPE_KEY,
      details: JSON.stringify({ feeTypeLabel }),
      ip: req.ip ?? req.socket.remoteAddress,
    });
    res.json({ feeTypeLabel });
  } catch (e) {
    console.error('POST receipt-fee-type:', e);
    res.status(500).json({ error: 'Failed to save fee type label.' });
  }
});

const ADMIN_NOTIFICATION_EMAIL_KEY = 'admin_notification_email';

/** Get the email where admin receives new-submission alerts (ADMIN only to read). */
adminRouter.get('/notification-email', requireRole('ADMIN'), async (_req, res) => {
  try {
    const row = await prisma.systemSetting.findUnique({
      where: { key: ADMIN_NOTIFICATION_EMAIL_KEY },
    });
    const email = row?.value?.trim() || null;
    res.json({ email });
  } catch (e) {
    console.error('GET notification-email:', e);
    res.status(500).json({ error: 'Failed to load setting.' });
  }
});

/** Set the email where admin receives new-submission alerts. Can be changed anytime (e.g. when presiding officer changes). */
adminRouter.post('/notification-email', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const raw = String(req.body?.email ?? '').trim().toLowerCase();
  if (!raw) {
    await prisma.systemSetting.deleteMany({ where: { key: ADMIN_NOTIFICATION_EMAIL_KEY } }).catch(() => {});
    await writeAudit({
      action: 'ADMIN_NOTIFICATION_EMAIL_SET',
      actorId: req.user!.userId,
      entityType: 'system_setting',
      entityId: ADMIN_NOTIFICATION_EMAIL_KEY,
      details: JSON.stringify({ email: null }),
      ip: req.ip ?? req.socket.remoteAddress,
    });
    res.json({ email: null, message: 'Alert email cleared. You will not receive new-submission emails.' });
    return;
  }
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!re.test(raw) || raw.length > 254) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }
  try {
    await prisma.systemSetting.upsert({
      where: { key: ADMIN_NOTIFICATION_EMAIL_KEY },
      create: { key: ADMIN_NOTIFICATION_EMAIL_KEY, value: raw },
      update: { value: raw },
    });
    await writeAudit({
      action: 'ADMIN_NOTIFICATION_EMAIL_SET',
      actorId: req.user!.userId,
      entityType: 'system_setting',
      entityId: ADMIN_NOTIFICATION_EMAIL_KEY,
      details: JSON.stringify({ email: raw }),
      ip: req.ip ?? req.socket.remoteAddress,
    });
    res.json({ email: raw, message: 'Saved. You will receive an email and can get in-app notifications when a student submits.' });
  } catch (e) {
    console.error('POST notification-email:', e);
    res.status(500).json({ error: 'Failed to save. Try again.' });
  }
});

// Audit log (admin only) — filters, pagination, stats, export
function parseAuditLogDetails(details: string | null): Record<string, unknown> | null {
  if (details == null) return null;
  try {
    const parsed = JSON.parse(details);
    return typeof parsed === 'object' && parsed !== null ? parsed : { value: parsed };
  } catch {
    return { raw: details };
  }
}

adminRouter.get('/audit/stats', requireRole('ADMIN'), async (_req, res) => {
  try {
    const all = await prisma.auditLog.groupBy({
      by: ['action'],
      _count: { id: true },
    });
    const stats: Record<string, number> = { total: 0 };
    for (const row of all) {
      stats[row.action] = row._count.id;
      stats.total += row._count.id;
    }
    res.json(stats);
  } catch (e) {
    console.error('GET /audit/stats:', e);
    res.status(500).json({ error: 'Failed to load audit stats' });
  }
});

adminRouter.get('/audit/export/csv', requireRole('ADMIN'), async (req, res) => {
  try {
    const where = buildAuditWhere(req.query as Record<string, string>);
    const logs = await prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 10000,
      include: { actor: { select: { name: true, email: true } } },
    });
    const escape = (v: unknown): string => {
      const s = v == null ? '' : String(v);
      return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const headers = ['Time', 'Action', 'Actor', 'Email', 'Entity Type', 'Entity ID', 'IP', 'Details'];
    const rows = logs.map((log) => [
      new Date(log.createdAt).toISOString(),
      log.action,
      log.actor?.name ?? '',
      log.actor?.email ?? '',
      log.entityType,
      log.entityId ?? '',
      log.ip ?? '',
      log.details ?? '',
    ]);
    const csv = [headers.map(escape).join(','), ...rows.map((r) => r.map(escape).join(','))].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('\uFEFF' + csv);
  } catch (e) {
    console.error('GET /audit/export/csv:', e);
    res.status(500).json({ error: 'Export failed' });
  }
});

adminRouter.get('/audit/export/pdf', requireRole('ADMIN'), async (req, res) => {
  try {
    const where = buildAuditWhere(req.query as Record<string, string>);
    const logs = await prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 500,
      include: { actor: { select: { name: true, email: true } } },
    });
    const PDFDocument = (await import('pdfkit')).default;
    const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.pdf"`);
    doc.pipe(res);
    const pageW = 842;
    const margin = 40;
    const contentW = pageW - margin * 2;
    doc.fontSize(16).fillColor('#0f172a').font('Helvetica-Bold').text('Audit Log — Immutable Ledger', margin, 40, { align: 'center', width: contentW });
    doc.fontSize(9).fillColor('#64748b').font('Helvetica').text(`Generated: ${new Date().toISOString()} · Append-only, tamper-evident`, margin, 58, { align: 'center', width: contentW });
    let y = 85;
    const colWidths = [42, 95, 75, 95, 55, 70, 55, 120];
    const headers = ['Time', 'Action', 'Actor', 'Email', 'Entity', 'Entity ID', 'IP', 'Details'];
    doc.rect(margin, y, contentW, 22).fillAndStroke('#0f172a', '#0f172a');
    let x = margin;
    for (let c = 0; c < headers.length; c++) {
      doc.fontSize(8).fillColor('#ffffff').font('Helvetica-Bold').text(headers[c]!, x + 4, y + 6, { width: colWidths[c]! - 8 });
      x += colWidths[c]!;
    }
    y += 22;
    for (const log of logs) {
      if (y > 520) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: 40 });
        y = 40;
        doc.rect(margin, y, contentW, 22).fillAndStroke('#0f172a', '#0f172a');
        let hx = margin;
        for (let c = 0; c < headers.length; c++) {
          doc.fontSize(8).fillColor('#ffffff').font('Helvetica-Bold').text(headers[c]!, hx + 4, y + 6, { width: colWidths[c]! - 8 });
          hx += colWidths[c]!;
        }
        y += 22;
      }
      x = margin;
      const detailsStr = log.details ? (log.details.length > 40 ? log.details.slice(0, 37) + '…' : log.details) : '—';
      const row = [
        new Date(log.createdAt).toLocaleString(),
        log.action,
        log.actor?.name ?? '—',
        log.actor?.email ?? '—',
        log.entityType,
        (log.entityId ?? '—').slice(0, 12),
        (log.ip ?? '—').slice(0, 14),
        detailsStr,
      ];
      doc.rect(margin, y, contentW, 18).strokeColor('#e2e8f0').stroke();
      for (let c = 0; c < row.length; c++) {
        doc.fontSize(7).fillColor('#0f172a').font('Helvetica').text(row[c]!, x + 4, y + 4, { width: colWidths[c]! - 8 });
        x += colWidths[c]!;
      }
      y += 18;
    }
    doc.fontSize(8).fillColor('#64748b').font('Helvetica').text(`Total: ${logs.length} entries. This log is append-only and cannot be modified.`, margin, y + 10, { width: contentW });
    doc.end();
  } catch (e) {
    console.error('GET /audit/export/pdf:', e);
    res.status(500).json({ error: 'PDF export failed' });
  }
});

function buildAuditWhere(q: Record<string, string>) {
  const where: { action?: string; createdAt?: { gte?: Date; lte?: Date }; OR?: unknown[] } = {};
  if (q.action && q.action.trim()) where.action = q.action.trim();
  if (q.dateFrom?.trim() || q.dateTo?.trim()) {
    const createdAt: { gte?: Date; lte?: Date } = {};
    if (q.dateFrom?.trim()) {
      const d = new Date(q.dateFrom.trim());
      d.setHours(0, 0, 0, 0);
      createdAt.gte = d;
    }
    if (q.dateTo?.trim()) {
      const d = new Date(q.dateTo.trim());
      d.setHours(23, 59, 59, 999);
      createdAt.lte = d;
    }
    where.createdAt = createdAt;
  }
  return where;
}

adminRouter.get('/audit', requireRole('ADMIN'), async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
  const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
  const where = buildAuditWhere(req.query as Record<string, string>);
  const logs = await prisma.auditLog.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit,
    include: { actor: { select: { name: true, email: true } } },
  });
  const search = (req.query.search as string)?.trim().toLowerCase();
  let filtered = logs;
  if (search && search.length >= 2) {
    filtered = logs.filter((log) => {
      const actorName = log.actor?.name?.toLowerCase() ?? '';
      const actorEmail = log.actor?.email?.toLowerCase() ?? '';
      const entityId = (log.entityId ?? '').toLowerCase();
      const detailsStr = (log.details ?? '').toLowerCase();
      return actorName.includes(search) || actorEmail.includes(search) || entityId.includes(search) || detailsStr.includes(search);
    });
  }
  const parsed = filtered.map((log) => ({
    ...log,
    details: parseAuditLogDetails(log.details),
  }));
  res.json(parsed);
});
