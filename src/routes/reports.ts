/**
 * Reports & Analytics API (Layer 2) — strategic dashboard, time series, breakdowns, audit trail, export.
 * Auth: APPROVER or ADMIN for all report endpoints.
 */

import { Router, type Request } from 'express';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth.js';
import { prisma } from '../lib/db.js';
import { Prisma } from '@prisma/client';

export const reportsRouter = Router();
reportsRouter.use(requireAuth, requireRole('APPROVER', 'ADMIN'));

// ——— Shared filter builder (query params) ———
type FilterParams = {
  academicSession?: string;
  level?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
};

function buildWhereFromQuery(req: Request): Prisma.SubmissionWhereInput {
  const q = req.query as FilterParams;
  const where: Prisma.SubmissionWhereInput = {};

  if (q.status && ['PENDING', 'APPROVED', 'REJECTED'].includes(q.status)) {
    where.status = q.status;
  }
  if (q.academicSession?.trim()) where.academicSession = q.academicSession.trim();
  if (q.level?.trim()) where.level = q.level.trim();
  if (q.dateFrom?.trim() || q.dateTo?.trim()) {
    const submittedAt: Prisma.DateTimeFilter = {};
    if (q.dateFrom?.trim()) {
      const d = new Date(q.dateFrom.trim());
      d.setHours(0, 0, 0, 0);
      submittedAt.gte = d;
    }
    if (q.dateTo?.trim()) {
      const d = new Date(q.dateTo.trim());
      d.setHours(23, 59, 59, 999);
      submittedAt.lte = d;
    }
    where.submittedAt = submittedAt;
  }
  return where;
}

// Apply search filter in-memory (case-insensitive, partial) for approver list
function applySearchFilter<T extends { studentRegNo: string; studentName: string; submissionCode: string; studentEmail?: string | null; academicSession?: string | null; level?: string | null }>(
  list: T[],
  search: string
): T[] {
  if (!search || search.length < 2) return list;
  const q = search.toLowerCase().trim();
  return list.filter(
    (s) =>
      s.studentRegNo.toLowerCase().includes(q) ||
      s.studentName.toLowerCase().includes(q) ||
      s.submissionCode.toLowerCase().includes(q) ||
      (s.studentEmail && s.studentEmail.toLowerCase().includes(q)) ||
      (s.academicSession && s.academicSession.toLowerCase().includes(q)) ||
      (s.level && s.level.toLowerCase().includes(q))
  );
}

// ——— Dashboard: summary cards + alerts ———
reportsRouter.get('/dashboard', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const now = new Date();
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date(now);
    todayEnd.setHours(23, 59, 59, 999);
    const weekStart = new Date(now);
    weekStart.setDate(weekStart.getDate() - 7);

    const [
      totalPending,
      totalApproved,
      totalRejected,
      totalMoneyResult,
      todayCount,
      weekCount,
      approvalTimeRows,
      pendingOver24h,
      currentSessionValue,
    ] = await Promise.all([
      prisma.submission.count({ where: { ...where, status: 'PENDING' } }),
      prisma.submission.count({ where: { ...where, status: 'APPROVED' } }),
      prisma.submission.count({ where: { ...where, status: 'REJECTED' } }),
      prisma.submission.aggregate({
        where: { ...where, status: 'APPROVED' },
        _sum: { amount: true },
      }),
      prisma.submission.count({
        where: { ...where, submittedAt: { gte: todayStart, lte: todayEnd } },
      }),
      prisma.submission.count({
        where: { ...where, submittedAt: { gte: weekStart } },
      }),
      prisma.submission.findMany({
        where: { ...where, status: 'APPROVED', approvedAt: { not: null } },
        select: { submittedAt: true, approvedAt: true },
      }),
      prisma.submission.count({
        where: {
          ...where,
          status: 'PENDING',
          submittedAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
        },
      }),
      prisma.submission.findFirst({
        where: { academicSession: { not: null } },
        orderBy: { submittedAt: 'desc' },
        select: { academicSession: true },
      }),
    ]);

    const totalMoney = totalMoneyResult._sum?.amount ?? 0;
    const totalSubmissions = totalPending + totalApproved + totalRejected;

    let avgApprovalTimeHours: number | null = null;
    if (approvalTimeRows.length > 0) {
      const totalMs = approvalTimeRows.reduce((acc, r) => {
        const sub = r.submittedAt.getTime();
        const app = (r.approvedAt as Date).getTime();
        return acc + (app - sub);
      }, 0);
      avgApprovalTimeHours = totalMs / approvalTimeRows.length / (60 * 60 * 1000);
    }

    const currentSession = currentSessionValue?.academicSession ?? null;
    let sessionCount = 0;
    if (currentSession) {
      sessionCount = await prisma.submission.count({
        where: { ...where, academicSession: currentSession },
      });
    }

    const alerts: { type: string; count?: number; message: string }[] = [];
    if (pendingOver24h > 0) {
      alerts.push({ type: 'PENDING_OVER_24H', count: pendingOver24h, message: `${pendingOver24h} submission(s) pending over 24 hours` });
    }

    res.json({
      totalPending,
      totalApproved,
      totalRejected,
      totalSubmissions,
      totalMoney: typeof totalMoney === 'object' ? String(totalMoney) : String(totalMoney),
      submissionsToday: todayCount,
      submissionsThisWeek: weekCount,
      submissionsThisSession: sessionCount,
      currentSessionLabel: currentSession,
      avgApprovalTimeHours: avgApprovalTimeHours != null ? Math.round(avgApprovalTimeHours * 10) / 10 : null,
      alerts,
    });
  } catch (e) {
    console.error('GET /reports/dashboard:', e);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// ——— Time series: submissions / approved / rejected / money over time ———
reportsRouter.get('/series', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const groupBy = (req.query.groupBy as string) || 'day';
    const from = (req.query.from as string)?.trim();
    const to = (req.query.to as string)?.trim();

    const fromDate = from ? new Date(from) : new Date(0);
    const toDate = to ? new Date(to) : new Date();
    toDate.setHours(23, 59, 59, 999);

    const submissions = await prisma.submission.findMany({
      where: {
        ...where,
        submittedAt: { gte: fromDate, lte: toDate },
      },
      select: {
        submittedAt: true,
        approvedAt: true,
        status: true,
        amount: true,
      },
    });

    const bucketKey = (d: Date): string => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = d.getDate();
      if (groupBy === 'month') return `${y}-${m}`;
      if (groupBy === 'week') {
        const start = new Date(d);
        const dayOfWeek = start.getDay();
        const diff = start.getDate() - dayOfWeek + (dayOfWeek === 0 ? -6 : 1);
        start.setDate(diff);
        const sy = start.getFullYear();
        const sm = String(start.getMonth() + 1).padStart(2, '0');
        const sd = String(start.getDate()).padStart(2, '0');
        return `${sy}-${sm}-${sd}`;
      }
      return `${y}-${m}-${String(day).padStart(2, '0')}`;
    };

    const buckets: Record<string, { submissions: number; approved: number; rejected: number; money: number }> = {};
    for (const s of submissions) {
      const key = bucketKey(s.submittedAt);
      if (!buckets[key]) buckets[key] = { submissions: 0, approved: 0, rejected: 0, money: 0 };
      buckets[key].submissions += 1;
      if (s.status === 'APPROVED') {
        buckets[key].approved += 1;
        buckets[key].money += Number(s.amount);
      } else if (s.status === 'REJECTED') {
        buckets[key].rejected += 1;
      }
    }

    const sorted = Object.entries(buckets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, data]) => ({ period, ...data }));

    res.json({ groupBy, from: fromDate.toISOString(), to: toDate.toISOString(), series: sorted });
  } catch (e) {
    console.error('GET /reports/series:', e);
    res.status(500).json({ error: 'Failed to load series' });
  }
});

// ——— Breakdown: by level, by session ———
reportsRouter.get('/breakdown', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const by = (req.query.by as string) || 'level';
    const field = by === 'session' ? 'academicSession' : 'level';

    const list = await prisma.submission.findMany({
      where,
      select: {
        level: true,
        academicSession: true,
        status: true,
        amount: true,
      },
    });

    const keyField = field as 'level' | 'academicSession';
    const groups: Record<string, { count: number; approved: number; rejected: number; pending: number; money: number }> = {};
    for (const s of list) {
      const key = (s[keyField] as string) ?? '(blank)';
      if (!groups[key]) groups[key] = { count: 0, approved: 0, rejected: 0, pending: 0, money: 0 };
      groups[key].count += 1;
      if (s.status === 'APPROVED') {
        groups[key].approved += 1;
        groups[key].money += Number(s.amount);
      } else if (s.status === 'REJECTED') {
        groups[key].rejected += 1;
      } else {
        groups[key].pending += 1;
      }
    }

    const breakdown = Object.entries(groups)
      .map(([key, data]) => ({ key, ...data }))
      .sort((a, b) => b.count - a.count);

    res.json({ by: keyField, breakdown });
  } catch (e) {
    console.error('GET /reports/breakdown:', e);
    res.status(500).json({ error: 'Failed to load breakdown' });
  }
});

// ——— Audit trail for one entity (drill-down) ———
reportsRouter.get('/audit-trail', async (req: AuthRequest, res) => {
  try {
    const entityType = (req.query.entityType as string)?.trim() || 'submission';
    const entityId = (req.query.entityId as string)?.trim();
    if (!entityId) {
      res.status(400).json({ error: 'entityId required' });
      return;
    }

    const logs = await prisma.auditLog.findMany({
      where: { entityType, entityId },
      orderBy: { createdAt: 'asc' },
      include: { actor: { select: { name: true, email: true } } },
    });

    const parsed = logs.map((log) => ({
      ...log,
      details: log.details != null ? (() => { try { return JSON.parse(log.details); } catch { return log.details; } })() : null,
    }));

    res.json(parsed);
  } catch (e) {
    console.error('GET /reports/audit-trail:', e);
    res.status(500).json({ error: 'Failed to load audit trail' });
  }
});

// ——— List for reports table (filtered, with receipt info) ———
reportsRouter.get('/list', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const search = (req.query.search as string)?.trim();
    const limit = Math.min(parseInt(req.query.limit as string) || 500, 2000);

    let list = await prisma.submission.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
      take: limit,
      include: {
        feeSchedule: true,
        approvedBy: { select: { id: true, name: true, email: true } },
        receipt: { select: { id: true, receiptNumber: true, verificationToken: true } },
      },
    });

    if (search) list = applySearchFilter(list, search);

    const items = list.map((s) => ({
      id: s.id,
      submissionCode: s.submissionCode,
      studentRegNo: s.studentRegNo,
      studentName: s.studentName,
      studentEmail: s.studentEmail ?? null,
      amount: s.amount.toString(),
      currency: s.feeSchedule?.currency ?? 'NGN',
      status: s.status,
      submittedAt: s.submittedAt,
      approvedAt: s.approvedAt,
      approvedBy: s.approvedBy ? { name: s.approvedBy.name, email: s.approvedBy.email } : null,
      rejectionReason: s.rejectionReason,
      receiptNumber: s.receipt?.receiptNumber ?? null,
      verificationToken: s.receipt?.verificationToken ?? null,
      academicSession: s.academicSession ?? null,
      level: s.level ?? null,
    }));

    res.json({ items, total: items.length });
  } catch (e) {
    console.error('GET /reports/list:', e);
    res.status(500).json({ error: 'Failed to load list' });
  }
});

// ——— Fuzzy suggestion when no exact match (e.g. reg no typo) ———
reportsRouter.get('/suggest', async (req: AuthRequest, res) => {
  try {
    const q = (req.query.q as string)?.trim();
    if (!q || q.length < 2) {
      res.json({ suggestions: [] });
      return;
    }
    const list = await prisma.submission.findMany({
      select: { studentRegNo: true, studentName: true, submissionCode: true },
      take: 100,
    });
    const lower = q.toLowerCase();
    const scored = list
      .map((s) => {
        const reg = s.studentRegNo.toLowerCase();
        const name = s.studentName.toLowerCase();
        const code = s.submissionCode.toLowerCase();
        let score = 0;
        if (reg.includes(lower) || reg === lower) score = 10;
        else if (reg.startsWith(lower) || lower.startsWith(reg.slice(0, 5))) score = 5;
        if (name.includes(lower)) score = Math.max(score, 4);
        if (code.includes(lower)) score = Math.max(score, 3);
        return { ...s, score };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(({ studentRegNo, studentName, submissionCode }) => ({ studentRegNo, studentName, submissionCode }));

    res.json({ suggestions: scored });
  } catch (e) {
    console.error('GET /reports/suggest:', e);
    res.status(500).json({ error: 'Failed to suggest' });
  }
});

// ——— Export CSV ———
reportsRouter.get('/export/csv', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const search = (req.query.search as string)?.trim();

    let list = await prisma.submission.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
      include: {
        feeSchedule: true,
        approvedBy: { select: { name: true } },
        receipt: true,
      },
    });
    if (search) list = applySearchFilter(list, search);

    const headers = [
      'Submission Code',
      'Student Reg No',
      'Student Name',
      'Email',
      'Level',
      'Academic Session',
      'Amount',
      'Currency',
      'Status',
      'Submitted At',
      'Approved At',
      'Approved By',
      'Rejection Reason',
      'Receipt Number',
    ];
    const escape = (v: unknown): string => {
      const s = v == null ? '' : String(v);
      if (/[,"\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    };
    const rows = list.map((s) => [
      s.submissionCode,
      s.studentRegNo,
      s.studentName,
      s.studentEmail ?? '',
      s.level ?? '',
      s.academicSession ?? '',
      s.amount.toString(),
      s.feeSchedule?.currency ?? 'NGN',
      s.status,
      s.submittedAt.toISOString(),
      s.approvedAt ? s.approvedAt.toISOString() : '',
      s.approvedBy?.name ?? '',
      s.rejectionReason ?? '',
      s.receipt?.receiptNumber ?? '',
    ]);
    const csv = [headers.map(escape).join(','), ...rows.map((r) => r.map(escape).join(','))].join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="submissions-export-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('\uFEFF' + csv);
  } catch (e) {
    console.error('GET /reports/export/csv:', e);
    res.status(500).json({ error: 'Export failed' });
  }
});

// ——— Export Excel (pivot-ready, formulas, colored formatting) ———
reportsRouter.get('/export/excel', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const search = (req.query.search as string)?.trim();

    let list = await prisma.submission.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
      take: 10000,
      include: {
        feeSchedule: true,
        approvedBy: { select: { name: true } },
        receipt: true,
      },
    });
    if (search) list = applySearchFilter(list, search);

    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Digital Receipt & Payment Verification System';
    workbook.created = new Date();
    workbook.views = [{ activeTab: 0, visibility: 'visible' }];

    const pending = list.filter((s) => s.status === 'PENDING').length;
    const approved = list.filter((s) => s.status === 'APPROVED').length;
    const rejected = list.filter((s) => s.status === 'REJECTED').length;
    const totalMoney = list.filter((s) => s.status === 'APPROVED').reduce((sum, s) => sum + Number(s.amount), 0);

    const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FF0f172a' } };
    const headerFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    const summaryHeaderFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFb8860b' } };
    const summaryHeaderFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 12 };

    // Data sheet FIRST so it opens by default with all submission data
    const dataSheet = workbook.addWorksheet('Data', { views: [{ state: 'frozen', ySplit: 1 }] });
    const colHeaders = [
      'Submission Code', 'Student Reg No', 'Student Name', 'Email', 'Level', 'Academic Session',
      'Amount', 'Currency', 'Status', 'Submitted At', 'Approved At', 'Approved By', 'Rejection Reason', 'Receipt Number',
    ];
    dataSheet.columns = [
      { width: 16 }, { width: 22 }, { width: 28 }, { width: 28 }, { width: 12 }, { width: 14 },
      { width: 12 }, { width: 8 }, { width: 12 }, { width: 22 }, { width: 22 }, { width: 20 }, { width: 28 }, { width: 18 },
    ];
    const headerRow = dataSheet.addRow(colHeaders);
    headerRow.font = headerFont;
    headerRow.fill = headerFill;
    headerRow.alignment = { horizontal: 'left', wrapText: true };

    for (const s of list) {
      dataSheet.addRow([
        String(s.submissionCode),
        String(s.studentRegNo),
        String(s.studentName),
        s.studentEmail != null ? String(s.studentEmail) : '',
        s.level != null ? String(s.level) : '',
        s.academicSession != null ? String(s.academicSession) : '',
        Number(s.amount),
        s.feeSchedule?.currency ?? 'NGN',
        String(s.status),
        s.submittedAt instanceof Date ? s.submittedAt.toISOString() : String(s.submittedAt),
        s.approvedAt != null ? (s.approvedAt instanceof Date ? s.approvedAt.toISOString() : String(s.approvedAt)) : '',
        s.approvedBy?.name ?? '',
        s.rejectionReason ?? '',
        s.receipt?.receiptNumber ?? '',
      ]);
    }
    const lastDataRow = list.length + 1;
    dataSheet.addRow([]);
    const totalRow = dataSheet.addRow([
      '', '', 'Total (approved)', '', '', '',
      { formula: `SUMIF(I2:I${lastDataRow},"APPROVED",G2:G${lastDataRow})` },
      '', '', '', '', '', '', '',
    ]);
    totalRow.font = { bold: true };
    totalRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFf1f5f9' } };

    // Summary sheet second (overview)
    const summarySheet = workbook.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 1 }] });
    summarySheet.columns = [{ width: 32 }, { width: 22 }];
    summarySheet.addRow(['Report', 'Submissions Export']);
    summarySheet.getCell('A1').font = summaryHeaderFont;
    summarySheet.getCell('A1').fill = summaryHeaderFill;
    summarySheet.mergeCells('A1:B1');
    summarySheet.addRow(['Generated', new Date().toISOString()]);
    summarySheet.addRow([]);
    summarySheet.addRow(['Metric', 'Value']);
    summarySheet.getRow(4).font = headerFont;
    summarySheet.getRow(4).fill = headerFill;
    summarySheet.addRow(['Total submissions', list.length]);
    summarySheet.addRow(['Pending', pending]);
    summarySheet.getCell('A6').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFfef3c7' } };
    summarySheet.addRow(['Approved', approved]);
    summarySheet.getCell('A7').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFd1fae5' } };
    summarySheet.addRow(['Rejected', rejected]);
    summarySheet.getCell('A8').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFfee2e2' } };
    summarySheet.addRow(['Total amount (approved) NGN', totalMoney]);
    summarySheet.getCell('A9').font = { bold: true };

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="submissions-export-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    await workbook.xlsx.write(res);
  } catch (e) {
    console.error('GET /reports/export/excel:', e);
    res.status(500).json({ error: 'Excel export failed' });
  }
});

// ——— Export PDF (professional layout + visual summary charts) ———
reportsRouter.get('/export/pdf', async (req: AuthRequest, res) => {
  try {
    const where = buildWhereFromQuery(req);
    const search = (req.query.search as string)?.trim();

    let list = await prisma.submission.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
      take: 500,
      include: {
        feeSchedule: true,
        approvedBy: { select: { name: true } },
        receipt: true,
      },
    });
    if (search) list = applySearchFilter(list, search);

    const pending = list.filter((s) => s.status === 'PENDING').length;
    const approved = list.filter((s) => s.status === 'APPROVED').length;
    const rejected = list.filter((s) => s.status === 'REJECTED').length;
    const totalMoney = list.filter((s) => s.status === 'APPROVED').reduce((sum, s) => sum + Number(s.amount), 0);
    const total = list.length;
    const maxCount = Math.max(pending, approved, rejected, 1);

    const PDFDocument = (await import('pdfkit')).default;
    const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape', bufferPages: true });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="reports-${new Date().toISOString().slice(0, 10)}.pdf"`);
    doc.pipe(res);

    const pageW = 842;
    const pageH = 595;
    const margin = 40;
    const contentW = pageW - margin * 2;

    doc.fontSize(20).fillColor('#0f172a').font('Helvetica-Bold').text('Reports & Analytics', margin, 50, { width: contentW, align: 'center' });
    doc.fontSize(10).fillColor('#64748b').font('Helvetica').text(`Generated: ${new Date().toLocaleString()}`, margin, 72, { width: contentW, align: 'center' });
    let y = 100;

    doc.fontSize(11).fillColor('#0f172a').font('Helvetica-Bold').text('Summary', margin, y);
    y += 22;

    const boxH = 36;
    const boxGap = 12;
    const cols = 4;
    const boxW = (contentW - boxGap * (cols - 1)) / cols;
    const labels = ['Pending', 'Approved', 'Rejected', 'Total (NGN)'];
    const values = [String(pending), String(approved), String(rejected), totalMoney.toLocaleString('en-US', { minimumFractionDigits: 2 })];
    const boxColors = ['#fef3c7', '#d1fae5', '#fee2e2', '#f1f5f9'];
    const textColors = ['#92400e', '#065f46', '#991b1b', '#0f172a'];

    for (let i = 0; i < 4; i++) {
      const x = margin + i * (boxW + boxGap);
      doc.rect(x, y, boxW, boxH).fillAndStroke(boxColors[i]!, '#e2e8f0');
      doc.fontSize(9).fillColor('#475569').font('Helvetica').text(labels[i]!, x + 8, y + 6, { width: boxW - 16 });
      doc.fontSize(14).fillColor(textColors[i]!).font('Helvetica-Bold').text(values[i]!, x + 8, y + 20, { width: boxW - 16 });
    }
    y += boxH + 20;

    doc.fontSize(10).fillColor('#0f172a').font('Helvetica-Bold').text('Status breakdown (visual)', margin, y);
    y += 18;

    const trackWidth = 200;
    const barH = 14;
    const barGap = 6;
    const barColors = ['#d97706', '#0d9488', '#b91c1c'];
    const barLabels = ['Pending', 'Approved', 'Rejected'];
    const barValues = [pending, approved, rejected];
    for (let i = 0; i < 3; i++) {
      doc.fontSize(9).fillColor('#334155').font('Helvetica').text(barLabels[i]!, margin, y + 2, { width: 70 });
      const segmentW = maxCount > 0 ? (barValues[i]! / maxCount) * trackWidth : 0;
      doc.rect(margin + 72, y, trackWidth, barH).strokeColor('#e2e8f0').stroke();
      if (segmentW > 0) doc.rect(margin + 72, y, segmentW, barH).fillAndStroke(barColors[i]!, barColors[i]!);
      doc.fontSize(9).fillColor('#475569').font('Helvetica').text(String(barValues[i]), margin + 72 + trackWidth + 8, y + 2, { width: 24, align: 'right' });
      y += barH + barGap;
    }
    y += 24;

    doc.fontSize(11).fillColor('#0f172a').font('Helvetica-Bold').text('Submissions (detail)', margin, y);
    y += 22;

    // Wide columns so full text fits (no truncation); landscape gives 762pt content width
    const colWidths = [72, 110, 140, 44, 62, 52, 90];
    const tableCols = ['Code', 'Reg No', 'Name', 'Level', 'Status', 'Amount', 'Receipt'];
    const x0 = margin;
    const rowH = 20;
    const fontSmall = 8;
    const fontHeader = 9;
    const cellPad = 6;
    const maxY = pageH - 50;

    doc.rect(x0, y, contentW, rowH).fillAndStroke('#0f172a', '#0f172a');
    let x = x0;
    for (let c = 0; c < tableCols.length; c++) {
      doc.fontSize(fontHeader).fillColor('#ffffff').font('Helvetica-Bold').text(tableCols[c]!, x + cellPad, y + 5, { width: colWidths[c]! - cellPad * 2, lineBreak: false });
      x += colWidths[c]!;
    }
    y += rowH;

    for (let i = 0; i < list.length; i++) {
      if (y + rowH > maxY) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: 40 });
        doc.fontSize(fontHeader).fillColor('#0f172a').font('Helvetica-Bold').text('Submissions (continued)', margin, 45);
        y = 58;
        doc.rect(x0, y, contentW, rowH).fillAndStroke('#0f172a', '#0f172a');
        x = x0;
        for (let c = 0; c < tableCols.length; c++) {
          doc.fontSize(fontHeader).fillColor('#ffffff').font('Helvetica-Bold').text(tableCols[c]!, x + cellPad, y + 5, { width: colWidths[c]! - cellPad * 2, lineBreak: false });
          x += colWidths[c]!;
        }
        y += rowH;
      }
      const s = list[i]!;
      const rowY = y;
      doc.rect(x0, rowY, contentW, rowH).strokeColor('#e2e8f0').stroke();
      x = x0;
      const trunc = (str: string, maxLen: number) => (str.length <= maxLen ? str : str.slice(0, maxLen - 1) + '…');
      const cells = [
        trunc(s.submissionCode, 14),
        trunc(s.studentRegNo, 22),
        trunc(s.studentName, 28),
        trunc(s.level ?? '—', 10),
        s.status,
        s.amount.toString(),
        trunc(s.receipt?.receiptNumber ?? '—', 16),
      ];
      for (let c = 0; c < cells.length; c++) {
        const w = colWidths[c]! - cellPad * 2;
        doc.fontSize(fontSmall).fillColor('#0f172a').font('Helvetica').text(cells[c]!, x + cellPad, rowY + 5, { width: w, lineBreak: false });
        x += colWidths[c]!;
      }
      y += rowH;
    }

    if (list.length > 0) {
      y += 12;
      doc.fontSize(9).fillColor('#64748b').font('Helvetica').text(
        `Total rows: ${list.length}. Total amount (approved): ${totalMoney.toLocaleString('en-US', { minimumFractionDigits: 2 })} NGN.`,
        margin,
        y,
        { width: contentW }
      );
    }
    if (list.length >= 500) {
      doc.fontSize(9).fillColor('#64748b').font('Helvetica').text('For full data use CSV or Excel export.', margin, doc.y + 6, { width: contentW });
    }

    doc.end();
  } catch (e) {
    console.error('GET /reports/export/pdf:', e);
    res.status(500).json({ error: 'PDF export failed' });
  }
});
