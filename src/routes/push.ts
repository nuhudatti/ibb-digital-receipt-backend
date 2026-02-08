import { Router } from 'express';
import { prisma } from '../lib/db.js';
import { config } from '../config.js';
import { validateEmail } from '../services/email.js';

export const pushRouter = Router();

/** Public: get VAPID public key so frontend can create push subscription */
pushRouter.get('/vapid-public-key', (_req, res) => {
  if (!config.vapidPublicKey) {
    res.json({ vapidPublicKey: null });
    return;
  }
  res.json({ vapidPublicKey: config.vapidPublicKey });
});

/** Public: save push subscription for an email (student opts in for instant notification) */
pushRouter.post('/subscribe', async (req, res) => {
  const { email, subscription } = req.body;
  const emailResult = validateEmail(String(email ?? '').trim());
  if (!emailResult.valid) {
    res.status(400).json({ error: emailResult.error ?? 'Valid email is required' });
    return;
  }
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (!endpoint || !p256dh || !auth) {
    res.status(400).json({ error: 'Invalid subscription: endpoint and keys.p256dh, keys.auth required' });
    return;
  }
  try {
    await prisma.pushSubscription.upsert({
      where: { endpoint },
      create: {
        email: emailResult.normalized!,
        endpoint,
        p256dh,
        auth,
      },
      update: {
        email: emailResult.normalized!,
        p256dh,
        auth,
      },
    });
    res.json({ ok: true, message: 'Notifications enabled. You will get an alert when your receipt is approved.' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to save subscription' });
  }
});
