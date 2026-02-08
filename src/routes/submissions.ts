import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { prisma } from '../lib/db.js';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth.js';
import { sha256Buffer } from '../lib/hash.js';
import { uploadsRoot, ensureUploadDir } from '../lib/upload.js';
import { config } from '../config.js';
import { writeAudit } from '../services/audit.js';
import { createReceiptForSubmission } from '../services/receipt.js';
import { sendReceiptApprovedEmail, sendNewSubmissionNotifyAdmin, validateEmail } from '../services/email.js';
import { sendPushToEmail } from '../services/push.js';

const ADMIN_NOTIFICATION_EMAIL_KEY = 'admin_notification_email';

ensureUploadDir();

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: config.uploadMaxMb * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = /^image\/(jpeg|jpg|png|gif|webp)$/i.test(file.mimetype);
    if (allowed) cb(null, true);
    else cb(new Error('Only image files (JPEG, PNG, GIF, WebP) are allowed'));
  },
});

export const submissionsRouter = Router();

function generateSubmissionCode(): string {
  const segment = () => Math.random().toString(36).slice(2, 6).toUpperCase();
  return `SUB-${segment()}-${segment()}`;
}

// Student: submit payment proof (authenticated optional — can submit without account)
submissionsRouter.post(
  '/',
  (req, res, next) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (token) {
      return requireAuth(req as AuthRequest, res, next);
    }
    next();
  },
  upload.single('image'),
  async (req: AuthRequest, res) => {
    try {
      if (!req.file?.buffer) {
        res.status(400).json({ error: 'Payment image is required' });
        return;
      }
      const studentRegNo = String(req.body.registrationNumber ?? req.body.regNo ?? '').trim();
      const studentName = String(req.body.studentName ?? req.body.name ?? '').trim();
      const emailResult = validateEmail(String(req.body.email ?? '').trim());
      if (!emailResult.valid) {
        res.status(400).json({ error: emailResult.error ?? 'Valid email is required' });
        return;
      }
      const studentEmail = emailResult.normalized!;
      const level = String(req.body.level ?? '').trim() || undefined;
      const academicSession = String(req.body.academicSession ?? req.body.session ?? '').trim() || undefined;
      if (!studentRegNo || !studentName) {
        res.status(400).json({ error: 'Registration number and student name are required' });
        return;
      }
      if (!level || !academicSession) {
        res.status(400).json({
          error: 'Level and Academic session are required.',
          hint: 'Please fill both fields (e.g. Level: 200, Academic session: 2023/2024).',
        });
        return;
      }

      // Only allow CSC department registration numbers (e.g. U24/fns/csc/1001)
      if (config.regNoPattern) {
        try {
          const re = new RegExp(config.regNoPattern, 'i');
          if (!re.test(studentRegNo)) {
            res.status(400).json({
              error: 'Only CSC department registration numbers are accepted.',
              regNoExample: config.regNoExample,
              hint: `Use format like ${config.regNoExample}. Other departments cannot submit here.`,
            });
            return;
          }
        } catch (_) {
          // invalid regex in config: skip validation
        }
      }

      const imageHash = sha256Buffer(req.file.buffer);

      const existing = await prisma.submission.findFirst({
        where: { imageHash },
      });
      if (existing) {
        res.status(409).json({
          error: 'Duplicate payment image. This image has already been submitted.',
          submissionCode: existing.submissionCode,
        });
        return;
      }

      // Block duplicate submission for same session/level (allow different session/level)
      const normSession = (academicSession ?? '').trim() || null;
      const normLevel = (level ?? '').trim() || null;
      const existingSameSessionLevel = await prisma.submission.findFirst({
        where: {
          studentRegNo,
          status: { in: ['PENDING', 'APPROVED'] },
          academicSession: normSession,
          level: normLevel,
        },
      });
      if (existingSameSessionLevel) {
        res.status(400).json({
          error: 'You already have a submission for this session and level.',
          hint: 'Use My Status to check it or submit for a different session/level.',
          submissionCode: existingSameSessionLevel.submissionCode,
        });
        return;
      }

      const currentFee = await prisma.feeSchedule.findFirst({
        where: { effectiveFrom: { lte: new Date() } },
        orderBy: { effectiveFrom: 'desc' },
      });
      if (!currentFee) {
        res.status(503).json({ error: 'No fee schedule configured. Contact administrator.' });
        return;
      }

      const amount = currentFee.amount;
      const submissionCode = generateSubmissionCode();
      const ext = path.extname(req.file.originalname) || '.jpg';
      const filename = `${submissionCode}${ext}`;
      const relativePath = path.join(new Date().toISOString().slice(0, 10), filename);
      const absolutePath = path.join(uploadsRoot, relativePath);
      const dir = path.dirname(absolutePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(absolutePath, req.file.buffer);

      const submission = await prisma.submission.create({
        data: {
          submissionCode,
          studentRegNo,
          studentName,
          studentEmail,
          level,
          academicSession,
          amount,
          imagePath: relativePath.replace(/\\/g, '/'),
          imageHash,
          feeScheduleId: currentFee.id,
          submittedById: req.user?.userId ?? undefined,
        },
        include: {
          feeSchedule: true,
        },
      });

      await writeAudit({
        action: 'SUBMISSION_CREATED',
        actorId: req.user?.userId ?? null, // null if guest submit
        entityType: 'submission',
        entityId: submission.id,
        details: {
          submissionCode: submission.submissionCode,
          studentRegNo: submission.studentRegNo,
          amount: submission.amount.toString(),
        },
        ip: req.ip ?? req.socket.remoteAddress,
      });

      // Notify admin by email when they have set "My alert email" (e.g. presiding officer)
      prisma.systemSetting
        .findUnique({ where: { key: ADMIN_NOTIFICATION_EMAIL_KEY } })
        .then((row) => {
          const adminEmail = row?.value?.trim().toLowerCase();
          if (!adminEmail) return;
          const staffVerifyUrl = `${config.frontendUrl.replace(/\/$/, '')}/staff/verify`;
          sendNewSubmissionNotifyAdmin({
            to: adminEmail,
            submissionCode: submission.submissionCode,
            studentName: submission.studentName,
            studentRegNo: submission.studentRegNo,
            amount: submission.amount.toString(),
            currency: submission.feeSchedule?.currency ?? 'NGN',
            staffVerifyUrl,
          }).catch((e) => console.error('[email] Admin new-submission alert failed:', e));
        })
        .catch(() => {});

      res.status(201).json({
        id: submission.id,
        submissionCode: submission.submissionCode,
        studentRegNo: submission.studentRegNo,
        studentName: submission.studentName,
        amount: submission.amount.toString(),
        status: submission.status,
        submittedAt: submission.submittedAt,
        message: 'Submission received. Awaiting verification.',
      });
    } catch (e) {
      console.error('Submission error:', e);
      const errMsg = e instanceof Error ? e.message : String(e);
      const isSchemaError = /Unknown arg|Unknown field|column.*studentEmail|no such column/i.test(errMsg);
      const message =
        isSchemaError
          ? 'Database schema is outdated. Please run "npm run db:push" in the backend folder and restart the server.'
          : (config.nodeEnv === 'development' ? errMsg : 'Submission failed');
      res.status(500).json({ error: message });
    }
  }
);

// List: approver/admin see all (optional filter); anyone can query by registrationNumber (public status check)
submissionsRouter.get('/', async (req: AuthRequest, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) return requireAuth(req, res, next);
  next();
}, async (req: AuthRequest, res) => {
  const role = req.user?.role;
  const status = req.query.status as string | undefined;
  const regNo = (req.query.registrationNumber as string)?.trim();
  const academicSession = (req.query.academicSession as string)?.trim();
  const level = (req.query.level as string)?.trim();
  const dateFrom = (req.query.dateFrom as string)?.trim();
  const dateTo = (req.query.dateTo as string)?.trim();

  const where: Record<string, unknown> = {};
  if (status && ['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    where.status = status;
  }
  if (academicSession) where.academicSession = academicSession;
  if (level) where.level = level;
  if (dateFrom || dateTo) {
    const submittedAt: { gte?: Date; lte?: Date } = {};
    if (dateFrom) {
      const d = new Date(dateFrom);
      d.setHours(0, 0, 0, 0);
      submittedAt.gte = d;
    }
    if (dateTo) {
      const d = new Date(dateTo);
      d.setHours(23, 59, 59, 999);
      submittedAt.lte = d;
    }
    where.submittedAt = submittedAt;
  }
  const searchQuery = (req.query.search as string)?.trim();
  let list: Awaited<ReturnType<typeof prisma.submission.findMany>>;

  if (role === 'APPROVER' || role === 'ADMIN') {
    list = await prisma.submission.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
      include: {
        feeSchedule: true,
        approvedBy: { select: { id: true, name: true, email: true } },
        receipt: { select: { id: true, receiptNumber: true, verificationToken: true } },
      },
    });
    if (searchQuery && searchQuery.length >= 3) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (s) =>
          s.studentRegNo.toLowerCase().includes(q) ||
          s.studentName.toLowerCase().includes(q) ||
          s.submissionCode.toLowerCase().includes(q) ||
          (s.academicSession && s.academicSession.toLowerCase().includes(q)) ||
          (s.level && s.level.toLowerCase().includes(q))
      );
    }
  } else {
    // student or unauthenticated: smart filter — contains (substring) so e.g. "110" finds .../1105, "u22/fns" finds cohort
    if (!regNo) {
      res.json([]);
      return;
    }
    const trimmed = regNo.trim();
    // LIKE contains: escape % and _ so user input is literal; wrap with % so we match anywhere in matric
    const escapeLike = (s: string) => s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const pattern = '%' + escapeLike(trimmed).toLowerCase() + '%';
    const ids = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM Submission WHERE LOWER(studentRegNo) LIKE ${pattern}
      ORDER BY submittedAt DESC
    `;
    const idList = ids.map((r) => r.id);
    if (idList.length === 0) {
      res.json([]);
      return;
    }
    list = await prisma.submission.findMany({
      where: { id: { in: idList }, ...where },
      orderBy: { submittedAt: 'desc' },
      include: {
        feeSchedule: true,
        approvedBy: { select: { id: true, name: true, email: true } },
        receipt: { select: { id: true, receiptNumber: true, verificationToken: true } },
      },
    });
  }

  const items = list.map((s) => ({
    id: s.id,
    submissionCode: s.submissionCode,
    studentRegNo: s.studentRegNo,
    studentName: s.studentName,
    studentEmail: s.studentEmail ?? null,
    amount: s.amount.toString(),
    status: s.status,
    submittedAt: s.submittedAt,
    approvedAt: s.approvedAt,
    approvedBy: s.approvedBy ? { name: s.approvedBy.name, email: s.approvedBy.email } : null,
    rejectionReason: s.rejectionReason,
    hasReceipt: !!s.receipt,
    receiptNumber: s.receipt?.receiptNumber ?? null,
    verificationToken: s.receipt?.verificationToken ?? null,
    academicSession: s.academicSession ?? null,
    level: s.level ?? null,
  }));

  res.json(items);
});

// Quick stats for Verify Payments (pending, approved today, rejected) — auth required
submissionsRouter.get('/stats', requireAuth, requireRole('APPROVER', 'ADMIN'), async (_req, res) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    const [pending, approvedToday, rejected] = await Promise.all([
      prisma.submission.count({ where: { status: 'PENDING' } }),
      prisma.submission.count({
        where: {
          status: 'APPROVED',
          approvedAt: { gte: todayStart, lte: todayEnd },
        },
      }),
      prisma.submission.count({ where: { status: 'REJECTED' } }),
    ]);
    res.json({ pending, approvedToday, rejected });
  } catch (e) {
    console.error('GET /submissions/stats:', e);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

// Bulk approve (ADMIN only) — same as single approve per submission
submissionsRouter.post(
  '/bulk-approve',
  requireAuth,
  requireRole('ADMIN'),
  async (req: AuthRequest, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    const uniqueIds = [...new Set(ids)].filter((id) => typeof id === 'string' && id.length > 0);
    if (uniqueIds.length === 0) {
      res.status(400).json({ error: 'No submission IDs provided.' });
      return;
    }
    const submissions = await prisma.submission.findMany({
      where: { id: { in: uniqueIds }, status: 'PENDING' },
      include: { receipt: true },
    });
    const results: { id: string; submissionCode: string; ok: boolean; error?: string }[] = [];
    for (const sub of submissions) {
      try {
        const receipt = await createReceiptForSubmission(sub.id);
        await prisma.submission.update({
          where: { id: sub.id },
          data: {
            status: 'APPROVED',
            approvedById: req.user!.userId,
            approvedAt: new Date(),
            rejectionReason: null,
          },
        });
        await writeAudit({
          action: 'SUBMISSION_APPROVED',
          actorId: req.user!.userId,
          entityType: 'submission',
          entityId: sub.id,
          details: { submissionCode: sub.submissionCode, receiptNumber: receipt.receiptNumber },
          ip: req.ip ?? req.socket.remoteAddress,
        });
        const verifyUrl = `${config.frontendUrl.replace(/\/$/, '')}/verify/${receipt.verificationToken}`;
        if (sub.studentEmail) {
          await sendReceiptApprovedEmail({
            to: sub.studentEmail,
            studentName: sub.studentName,
            receiptNumber: receipt.receiptNumber,
            verifyUrl,
            submissionCode: sub.submissionCode,
          }).catch(() => {});
          sendPushToEmail(sub.studentEmail, {
            title: 'Receipt approved',
            body: `Your receipt ${receipt.receiptNumber} is ready.`,
            url: verifyUrl,
          }).catch(() => {});
        }
        results.push({ id: sub.id, submissionCode: sub.submissionCode, ok: true });
      } catch (e) {
        results.push({
          id: sub.id,
          submissionCode: sub.submissionCode,
          ok: false,
          error: e instanceof Error ? e.message : 'Failed',
        });
      }
    }
    const approved = results.filter((r) => r.ok).length;
    res.json({
      message: `Approved ${approved} of ${submissions.length} submission(s).`,
      results,
    });
  }
);

// Bulk reject (ADMIN only)
submissionsRouter.post(
  '/bulk-reject',
  requireAuth,
  requireRole('ADMIN'),
  async (req: AuthRequest, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    const reason = String(req.body.reason ?? '').trim() || 'Rejected by authority';
    const uniqueIds = [...new Set(ids)].filter((id) => typeof id === 'string' && id.length > 0);
    if (uniqueIds.length === 0) {
      res.status(400).json({ error: 'No submission IDs provided.' });
      return;
    }
    const submissions = await prisma.submission.findMany({
      where: { id: { in: uniqueIds }, status: 'PENDING' },
    });
    for (const sub of submissions) {
      await prisma.submission.update({
        where: { id: sub.id },
        data: {
          status: 'REJECTED',
          approvedById: req.user!.userId,
          approvedAt: new Date(),
          rejectionReason: reason,
        },
      });
      await writeAudit({
        action: 'SUBMISSION_REJECTED',
        actorId: req.user!.userId,
        entityType: 'submission',
        entityId: sub.id,
        details: { submissionCode: sub.submissionCode, reason },
        ip: req.ip ?? req.socket.remoteAddress,
      });
    }
    res.json({
      message: `Rejected ${submissions.length} submission(s).`,
      count: submissions.length,
    });
  }
);

// Get one submission (for approver view or student status)
submissionsRouter.get('/:id', requireAuth, async (req: AuthRequest, res) => {
  const id = req.params.id;
  const sub = await prisma.submission.findUnique({
    where: { id },
    include: {
      feeSchedule: true,
      approvedBy: { select: { id: true, name: true, email: true } },
      receipt: true,
    },
  });
  if (!sub) {
    res.status(404).json({ error: 'Submission not found' });
    return;
  }
  const role = req.user!.role;
  if (role === 'STUDENT' && sub.studentRegNo) {
    const regNo = req.query.registrationNumber as string | undefined;
    if (regNo && regNo.trim() !== sub.studentRegNo) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
  }
  res.json({
    id: sub.id,
    submissionCode: sub.submissionCode,
    studentRegNo: sub.studentRegNo,
    studentName: sub.studentName,
    amount: sub.amount.toString(),
    imagePath: `/uploads/${sub.imagePath}`,
    imageHash: sub.imageHash,
    status: sub.status,
    submittedAt: sub.submittedAt,
    approvedAt: sub.approvedAt,
    approvedBy: sub.approvedBy ? { name: sub.approvedBy.name, email: sub.approvedBy.email } : null,
    rejectionReason: sub.rejectionReason,
    academicSession: sub.academicSession ?? null,
    level: sub.level ?? null,
    receipt: sub.receipt
      ? {
          receiptNumber: sub.receipt.receiptNumber,
          verificationToken: sub.receipt.verificationToken,
          generatedAt: sub.receipt.generatedAt,
        }
      : null,
  });
});

// Approve (immutable once done)
submissionsRouter.post(
  '/:id/approve',
  requireAuth,
  requireRole('APPROVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    const id = req.params.id;
    const submission = await prisma.submission.findUnique({ where: { id }, include: { receipt: true } });
    if (!submission) {
      res.status(404).json({ error: 'Submission not found' });
      return;
    }
    if (submission.status !== 'PENDING') {
      res.status(400).json({ error: 'Submission is not pending. It has already been approved or rejected.' });
      return;
    }
    const receipt = await createReceiptForSubmission(submission.id);
    await prisma.submission.update({
      where: { id },
      data: {
        status: 'APPROVED',
        approvedById: req.user!.userId,
        approvedAt: new Date(),
        rejectionReason: null,
      },
    });

    await writeAudit({
      action: 'SUBMISSION_APPROVED',
      actorId: req.user!.userId,
      entityType: 'submission',
      entityId: submission.id,
      details: {
        submissionCode: submission.submissionCode,
        receiptNumber: receipt.receiptNumber,
        approverId: req.user!.userId,
      },
      ip: req.ip ?? req.socket.remoteAddress,
    });

    // Notify student: email (await so we can report success/failure) + web push in background
    const verifyUrl = `${config.frontendUrl.replace(/\/$/, '')}/verify/${receipt.verificationToken}`;
    let emailResult: { sent: boolean; error?: string } = { sent: false };
    if (submission.studentEmail) {
      console.info('[approval] Sending receipt-approved email to', submission.studentEmail);
      emailResult = await sendReceiptApprovedEmail({
        to: submission.studentEmail,
        studentName: submission.studentName,
        receiptNumber: receipt.receiptNumber,
        verifyUrl,
        submissionCode: submission.submissionCode,
      });
      sendPushToEmail(submission.studentEmail, {
        title: 'Receipt approved',
        body: `Your receipt ${receipt.receiptNumber} is ready. Tap to view.`,
        url: verifyUrl,
      }).catch(() => {});
    } else {
      console.warn('[approval] No student email on this submission — notification skipped.');
      emailResult = { sent: false, error: 'No email on this submission (submit again with email field).' };
    }

    const emailMsg = emailResult.sent
      ? ' Email sent to student.'
      : ` Email not sent${emailResult.error ? `: ${emailResult.error}` : ''}.`;

    res.json({
      message: 'Approved. Receipt generated.' + emailMsg,
      submissionCode: submission.submissionCode,
      receiptNumber: receipt.receiptNumber,
      verificationToken: receipt.verificationToken,
      emailSent: emailResult.sent,
      emailError: emailResult.error ?? undefined,
    });
  }
);

// Reject
submissionsRouter.post(
  '/:id/reject',
  requireAuth,
  requireRole('APPROVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    const id = req.params.id;
    const { reason } = req.body;
    const submission = await prisma.submission.findUnique({ where: { id } });
    if (!submission) {
      res.status(404).json({ error: 'Submission not found' });
      return;
    }
    if (submission.status !== 'PENDING') {
      res.status(400).json({ error: 'Submission is not pending.' });
      return;
    }
    await prisma.submission.update({
      where: { id },
      data: {
        status: 'REJECTED',
        approvedById: req.user!.userId,
        approvedAt: new Date(),
        rejectionReason: String(reason ?? '').trim() || 'Rejected by authority',
      },
    });

    await writeAudit({
      action: 'SUBMISSION_REJECTED',
      actorId: req.user!.userId,
      entityType: 'submission',
      entityId: submission.id,
      details: {
        submissionCode: submission.submissionCode,
        reason: String(reason ?? '').trim(),
      },
      ip: req.ip ?? req.socket.remoteAddress,
    });

    res.json({ message: 'Submission rejected.', submissionCode: submission.submissionCode });
  }
);
