import { Router } from 'express';
import { getReceiptByVerificationToken, getVerificationUrl, verificationFingerprint } from '../services/receipt.js';

export const verifyRouter = Router();

// Public verification: no auth. Used by QR code and public verify page.
verifyRouter.get('/:token', async (req, res) => {
  const token = req.params.token;
  const receipt = await getReceiptByVerificationToken(token);
  if (!receipt) {
    res.status(404).json({
      valid: false,
      error: 'Receipt not found or invalid verification code.',
    });
    return;
  }
  const sub = receipt.submission;
  res.json({
    valid: true,
    receiptNumber: receipt.receiptNumber,
    submissionCode: sub.submissionCode,
    verificationFingerprint: verificationFingerprint(receipt.id, token),
    studentName: sub.studentName.toLowerCase(),
    studentRegNo: sub.studentRegNo.toUpperCase(),
    academicSession: sub.academicSession ?? null,
    level: sub.level ?? null,
    amount: sub.amount.toString(),
    currency: sub.feeSchedule.currency,
    approvedBy: sub.approvedBy?.name ?? null,
    approvedAt: sub.approvedAt ?? null,
    generatedAt: receipt.generatedAt,
    verificationUrl: getVerificationUrl(token),
  });
});
