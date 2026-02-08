import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import { authRouter } from './routes/auth.js';
import { submissionsRouter } from './routes/submissions.js';
import { receiptsRouter } from './routes/receipts.js';
import { adminRouter } from './routes/admin.js';
import { verifyRouter } from './routes/verify.js';
import { pushRouter } from './routes/push.js';
import { reportsRouter } from './routes/reports.js';
import { ensureUploadDir } from './lib/upload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

ensureUploadDir();

const app = express();
app.use(cors({ origin: config.frontendUrl, credentials: true }));
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, '..', config.uploadDir)));

app.use('/api/auth', authRouter);
app.use('/api/submissions', submissionsRouter);
app.use('/api/receipts', receiptsRouter);
app.use('/api/admin', adminRouter);
app.use('/api/verify', verifyRouter);
app.use('/api/push', pushRouter);
app.use('/api/reports', reportsRouter);

// Public: registration number format (CSC only — for submit form hint and validation)
app.get('/api/reg-no-format', (_req, res) => {
  res.json({
    example: config.regNoExample,
    message: 'Only CSC department (FNS) registration numbers accepted. Format: UYY/fns/csc/number (e.g. U24/fns/csc/1001).',
  });
});

// Public fee display (for submit form before login)
app.get('/api/fee', async (_req, res) => {
  const { prisma } = await import('./lib/db.js');
  const fee = await prisma.feeSchedule.findFirst({
    where: { effectiveFrom: { lte: new Date() } },
    orderBy: { effectiveFrom: 'desc' },
  });
  if (!fee) {
    res.json({ amount: null, currency: 'NGN', name: null });
    return;
  }
  res.json({
    amount: fee.amount.toString(),
    currency: fee.currency,
    name: fee.name,
  });
});

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'receipt-verification-api' });
});

app.get('/api/health/db', async (_req, res) => {
  try {
    const { prisma } = await import('./lib/db.js');
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown';
    console.error('DB health check failed:', err);
    res.status(500).json({ status: 'error', database: 'disconnected', details: message });
  }
});

app.listen(config.port, () => {
  if (config.nodeEnv === 'development') {
    console.log(`Server running at http://localhost:${config.port}`);
  } else {
    console.log(`Server listening on port ${config.port}`);
  }
});
