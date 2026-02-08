import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { prisma } from '../lib/db.js';
import { config } from '../config.js';
import { sha256String } from '../lib/hash.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logoPath = path.join(__dirname, '..', '..', 'assets', 'nacos-logo.png');

async function nextReceiptNumber(): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `RCP-${year}-`;
  const last = await prisma.receipt.findFirst({
    where: { receiptNumber: { startsWith: prefix } },
    orderBy: { receiptNumber: 'desc' },
  });
  const nextSeq = last
    ? parseInt(last.receiptNumber.slice(prefix.length), 10) + 1
    : 1;
  return `${prefix}${String(nextSeq).padStart(5, '0')}`;
}

export async function createReceiptForSubmission(submissionId: string): Promise<{
  id: string;
  receiptNumber: string;
  verificationToken: string;
}> {
  const submission = await prisma.submission.findUnique({
    where: { id: submissionId },
    include: { approvedBy: true, feeSchedule: true },
  });
  if (!submission || submission.status !== 'PENDING') {
    throw new Error('Invalid submission for receipt');
  }
  const receiptNumber = await nextReceiptNumber();
  const verificationToken = uuidv4();
  const receipt = await prisma.receipt.create({
    data: {
      submissionId,
      receiptNumber,
      verificationToken,
    },
  });
  return {
    id: receipt.id,
    receiptNumber: receipt.receiptNumber,
    verificationToken: receipt.verificationToken,
  };
}

export async function getReceiptByVerificationToken(token: string) {
  return prisma.receipt.findUnique({
    where: { verificationToken: token },
    include: {
      submission: {
        include: {
          approvedBy: { select: { name: true, email: true } },
          feeSchedule: true,
        },
      },
    },
  });
}

export async function getReceiptsByRegNo(regNo: string) {
  const trimmed = regNo.trim();
  if (!trimmed) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM Receipt r INNER JOIN Submission s ON r.submissionId = s.id
    WHERE LOWER(s.studentRegNo) = LOWER(${trimmed})
    ORDER BY r.generatedAt DESC
  `;
  if (rows.length === 0) return [];
  return prisma.receipt.findMany({
    where: { id: { in: rows.map((r) => r.id) } },
    include: {
      submission: {
        include: {
          approvedBy: { select: { name: true } },
          feeSchedule: true,
        },
      },
    },
    orderBy: { generatedAt: 'desc' },
  });
}

export function getVerificationUrl(token: string): string {
  const base = config.publicVerifyBaseUrl.replace(/\/$/, '');
  return `${base}/${token}`;
}

/** Short verification fingerprint (cryptographic, unforgeable). Match this on receipt PDF and verify page. */
export function verificationFingerprint(receiptId: string, token: string): string {
  return sha256String(receiptId + token).slice(0, 16).toUpperCase();
}

const RECEIPT_APPROVED_BY_KEY = 'receipt_approved_by_name';
const RECEIPT_APPROVAL_POST_KEY = 'receipt_approval_post';
const RECEIPT_FEE_TYPE_KEY = 'receipt_fee_type_label';

export async function generateReceiptPdfBuffer(verificationToken: string): Promise<Buffer> {
  const receipt = await getReceiptByVerificationToken(verificationToken);
  if (!receipt) throw new Error('Receipt not found');

  const [nameSetting, postSetting, feeTypeSetting] = await Promise.all([
    prisma.systemSetting.findUnique({ where: { key: RECEIPT_APPROVED_BY_KEY } }),
    prisma.systemSetting.findUnique({ where: { key: RECEIPT_APPROVAL_POST_KEY } }),
    prisma.systemSetting.findUnique({ where: { key: RECEIPT_FEE_TYPE_KEY } }),
  ]);
  const approvedByDisplayName = nameSetting?.value?.trim() || null;
  const approvalPost = postSetting?.value?.trim() || null;
  const receiptFeeTypeLabel = feeTypeSetting?.value?.trim() || null;

  const verifyUrl = getVerificationUrl(verificationToken);
  const qrBuffer = await QRCode.toBuffer(verifyUrl, { type: 'png', margin: 1, width: 140, errorCorrectionLevel: 'H' });

  const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: true });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk) => chunks.push(chunk));

  const sub = receipt.submission;
  const approver = sub?.approvedBy;
  const approvedByLabel = (approvedByDisplayName || approver?.name) ?? '—';
  const feeSchedule = sub?.feeSchedule;
  const feeName = receiptFeeTypeLabel || feeSchedule?.name || 'DEPARTMENTAL';
  const currency = feeSchedule?.currency ?? 'NGN';
  const amount = (sub?.amount ?? 0).toString();
  const fingerprint = verificationFingerprint(receipt.id, verificationToken);

  const pageW = 595;
  const pageH = 842;
  const margin = 45;
  const contentW = pageW - margin * 2;

  // Institutional palette: authority, print-safe, minimal
  const colors = {
    navy: '#1a365d',
    navyLight: '#2c5282',
    white: '#ffffff',
    text: '#1a1a1a',
    textSecondary: '#4a5568',
    textMuted: '#6b7280',
    border: '#2d3748',
    watermark: '#e8eaed',
    accentGold: '#b8860b',
  };

  await new Promise<void>((resolve, reject) => {
    doc.on('end', () => resolve());
    doc.on('error', reject);

    // --- Watermark: very subtle, low visual weight ---
    doc.save();
    doc.translate(pageW / 2, pageH / 2).rotate(-35);
    doc.fontSize(26).fillColor(colors.watermark).font('Helvetica-Bold')
      .text('OFFICIAL RECEIPT – VERIFY VIA QR CODE', -280, -10, { width: 560, align: 'center' });
    doc.restore();

    // --- Logo at top center (on white) ---
    const logoSize = 70;
    const logoX = (pageW - logoSize) / 2;
    const logoY = 36;
    try {
      doc.image(logoPath, logoX, logoY, { width: logoSize, height: logoSize });
    } catch {
      // Logo file missing: skip
    }

    // --- Header: solid navy band, white text (anchors document, signals authority) ---
    const headerStartY = logoY + logoSize + 6;
    const headerH = 58;
    doc.rect(0, headerStartY, pageW, headerH).fill(colors.navy);
    doc.fillColor(colors.white).font('Helvetica-Bold').fontSize(13)
      .text(config.institutionName.toUpperCase(), margin, headerStartY + 8, { width: contentW, align: 'center' });
    const sessionLabel = (sub?.academicSession || config.academicSession) + ' SESSION';
    doc.font('Helvetica').fontSize(11)
      .text(sessionLabel, margin, headerStartY + 26, { width: contentW, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(14)
      .text('DEPARTMENTAL RECEIPT', margin, headerStartY + 42, { width: contentW, align: 'center' });
    doc.rect(0, headerStartY + headerH, pageW, 2).fill(colors.accentGold);

    // --- Security line (body starts: dark gray, not colored) ---
    const securityY = headerStartY + headerH + 14;
    doc.fillColor(colors.textSecondary).fontSize(9).font('Helvetica')
      .text(`Receipt No: ${receipt.receiptNumber}  |  Submission ID: ${sub.submissionCode}  |  Verification: ${fingerprint}`, margin, securityY, { width: contentW, align: 'center' });

    // --- Body: black/dark gray on white, print-safe ---
    const boxTop = securityY + 18;
    const boxH = 122;
    doc.strokeColor(colors.border).lineWidth(0.5).rect(margin, boxTop, contentW, boxH).stroke();
    doc.fillColor(colors.text).fontSize(11).font('Helvetica-Bold').text('Student & Payment Details', margin + 10, boxTop + 8);
    doc.font('Helvetica').fontSize(11).fillColor(colors.text);
    doc.text(`Matric. No: ${sub.studentRegNo.toUpperCase()}`, margin + 10, boxTop + 30);
    doc.text(`Student: ${sub.studentName.toUpperCase()}`, margin + 10, boxTop + 50);
    doc.text(`Level: ${sub?.level?.trim() ? sub.level.trim() : '—'}`, margin + 10, boxTop + 68);
    doc.font('Helvetica-Bold').text('Fee Type:', margin + 10, boxTop + 86);
    doc.font('Helvetica').text(feeName, margin + 82, boxTop + 86);
    doc.text(`Amount: ${currency} ${Number(amount).toLocaleString()}`, margin + 10, boxTop + 102);

    // ========== CENTER SECTION: QR + writeup + Departmental Approval + Approved by (centered on page) ==========
    const boxBottom = boxTop + boxH;
    const footerY = pageH - 44;
    const sectionHeight = 238;
    const bottomY = boxBottom + Math.max(24, (footerY - 24 - boxBottom - sectionHeight) / 2);
    const qrSize = 88;
    const qrX = pageW - margin - qrSize;
    const statementW = qrX - margin - 16;

    doc.image(qrBuffer, qrX, bottomY, { width: qrSize, height: qrSize });
    doc.fontSize(9).fillColor(colors.textSecondary).font('Helvetica-Bold')
      .text('Scan to verify authenticity', qrX, bottomY + qrSize + 4, { width: qrSize, align: 'center' });

    doc.fontSize(10).fillColor(colors.text).font('Helvetica')
      .text('This receipt was generated electronically. Any alteration renders it invalid. Verification must be done via QR code or official portal. The system — not paper — is the authority.', margin, bottomY + 2, { width: statementW, align: 'left' });

    const deptTitleY = bottomY + 108;
    doc.fontSize(12).fillColor(colors.text).font('Helvetica-Bold').text('Departmental Approval (Physical Confirmation)', margin, deptTitleY);
    doc.font('Helvetica').fontSize(10).fillColor(colors.textSecondary)
      .text('Present this printout to department for signature and official stamp. Department may scan QR to verify before stamping.', margin, deptTitleY + 22, { width: contentW });

    const signY = deptTitleY + 48;
    doc.fontSize(11).fillColor(colors.text).font('Helvetica').text('Signature:', margin, signY - 2);
    const signLineX0 = margin + 68;
    const signLineX1 = margin + contentW / 2 - 24;
    doc.strokeColor(colors.border).lineWidth(0.4).moveTo(signLineX0, signY + 8).lineTo(signLineX1, signY + 8).stroke();

    doc.fontSize(11).fillColor(colors.text).font('Helvetica').text('Official stamp:', margin + contentW / 2 + 8, signY - 2);
    const stampX = margin + contentW / 2 + 86;
    const stampW = contentW / 2 - 94;
    const stampH = 42;
    doc.fontSize(9).fillColor(colors.textMuted).text('(Stamp here)', stampX, signY + stampH / 2 - 4, { width: stampW, align: 'center' });

    const approvalY = signY + 54;
    doc.fontSize(11).fillColor(colors.text).font('Helvetica');
    doc.text('Approved By:', margin, approvalY);
    doc.text(approvedByLabel, margin, approvalY + 18);
    if (approvalPost) {
      doc.text(approvalPost, margin, approvalY + 36);
    }
    const dateY = approvalPost ? approvalY + 54 : approvalY + 38;
    doc.text(`Approval date & time: ${sub.approvedAt ? sub.approvedAt.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'medium', hour12: false }) : '—'}`, margin, dateY);

    doc.fontSize(8).fillColor(colors.textMuted).font('Helvetica');
    doc.text('Generated and verified through the Official Departmental Receipt System  •  Immutable • Auditable • Cryptographically verifiable', margin, footerY, { width: contentW, align: 'center' });
    const footerLine2Y = footerY + 20;
    doc.fontSize(7).fillColor(colors.textMuted)
      .text('Valid only when verified online.', margin, footerLine2Y, { width: contentW, align: 'center' });

    doc.end();
  });

  return Buffer.concat(chunks);
}
