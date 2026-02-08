import { Router } from 'express';
import { requireAuth, type AuthRequest } from '../middleware/auth.js';
import {
  getReceiptsByRegNo,
  getReceiptByVerificationToken,
  getVerificationUrl,
  generateReceiptPdfBuffer,
} from '../services/receipt.js';

export const receiptsRouter = Router();

// Get receipts for a registration number (public — students can check without account)
receiptsRouter.get('/by-reg/:regNo', async (req, res) => {
  const regNo = req.params.regNo?.trim();
  if (!regNo) {
    res.status(400).json({ error: 'Registration number required' });
    return;
  }
  const receipts = await getReceiptsByRegNo(regNo);
  const list = receipts.map((r) => ({
    receiptNumber: r.receiptNumber,
    verificationToken: r.verificationToken,
    verificationUrl: getVerificationUrl(r.verificationToken),
    amount: r.submission.amount.toString(),
    currency: r.submission.feeSchedule.currency,
    studentName: r.submission.studentName,
    studentRegNo: r.submission.studentRegNo,
    approvedBy: r.submission.approvedBy?.name,
    generatedAt: r.generatedAt,
  }));
  res.json(list);
});

// Download PDF (public — verification token is unguessable; supports QR/share)
receiptsRouter.get('/:token/pdf', async (req, res) => {
  const token = req.params.token;
  const receipt = await getReceiptByVerificationToken(token);
  if (!receipt) {
    res.status(404).json({ error: 'Receipt not found' });
    return;
  }
  try {
    const buffer = await generateReceiptPdfBuffer(token);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="receipt-${receipt.receiptNumber}.pdf"`
    );
    res.send(buffer);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to generate PDF' });
  }
});
