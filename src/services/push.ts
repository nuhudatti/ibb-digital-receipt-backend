/**
 * Web push: send instant notification to student's device when receipt is approved
 * (notification on phone without opening email).
 */
import webpush from 'web-push';
import { prisma } from '../lib/db.js';
import { config } from '../config.js';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
}

function isPushConfigured(): boolean {
  return !!(config.vapidPublicKey && config.vapidPrivateKey);
}

export async function sendPushToEmail(email: string | null | undefined, payload: PushPayload): Promise<void> {
  if (!isPushConfigured() || !email?.trim()) return;
  const normalized = email.trim().toLowerCase();
  const subs = await prisma.pushSubscription.findMany({
    where: { email: normalized },
  });
  if (subs.length === 0) return;
  webpush.setVapidDetails(
    'mailto:noreply@example.com',
    config.vapidPublicKey!,
    config.vapidPrivateKey!
  );
  const payloadStr = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || config.frontendUrl,
  });
  await Promise.allSettled(
    subs.map((sub) =>
      webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        payloadStr
      )
    )
  );
}
