/**
 * Notification service: email (and optional web push) when a receipt is approved.
 * Supports Resend (best deliverability) or SMTP. All students receive the email reliably.
 */
import { config } from '../config.js';

const RESEND_API = 'https://api.resend.com/emails';

export interface ReceiptApprovedPayload {
  to: string;
  studentName: string;
  receiptNumber: string;
  verifyUrl: string;
  submissionCode: string;
}

function isValidEmail(email: string): boolean {
  const trimmed = email.trim().toLowerCase();
  // RFC 5322–style; strict enough to reject invalid addresses
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return re.test(trimmed) && trimmed.length <= 254;
}

export function validateEmail(email: string): { valid: boolean; normalized?: string; error?: string } {
  const trimmed = (email ?? '').trim();
  if (!trimmed) return { valid: false, error: 'Email is required' };
  if (!isValidEmail(trimmed)) return { valid: false, error: 'Please enter a valid email address' };
  return { valid: true, normalized: trimmed.toLowerCase() };
}

/** Resend expects "Display Name <email@domain.com>". For resend.dev use simple format. */
function getResendFrom(): string {
  const email = (config.fromEmail ?? '').trim();
  if (!email || !email.includes('@')) return 'IBBUL Receipt System <onboarding@resend.dev>';
  // Resend test domain: use "Name <onboarding@resend.dev>" (no fancy chars in name to avoid issues)
  if (email.includes('resend.dev')) return `IBBUL Receipt System <${email}>`;
  return `${(config.fromName ?? 'IBBUL').replace(/[<>]/g, '')} <${email}>`;
}

async function sendViaResend(payload: ReceiptApprovedPayload): Promise<{ ok: boolean; error?: string }> {
  const key = config.resendApiKey;
  if (!key) return { ok: false, error: 'RESEND_API_KEY not set' };
  const from = getResendFrom();
  const res = await fetch(RESEND_API, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [payload.to],
      subject: `Your receipt is ready — ${payload.receiptNumber}`,
      html: buildApprovalHtml(payload),
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    console.error('[email] Resend failed:', res.status, body);
    let errMsg = body;
    try {
      const j = JSON.parse(body);
      if (j.message) errMsg = j.message;
    } catch (_) {}
    if (res.status === 403 && /only send testing emails to your own|verify a domain/i.test(errMsg)) {
      return {
        ok: false,
        error: 'Resend test mode: you can only send to your Resend account email. To send to any student, verify a domain at resend.com/domains and set RESEND_FROM to an email on that domain (e.g. receipts@yourdomain.com). See NOTIFICATIONS_SETUP.md.',
      };
    }
    return { ok: false, error: `Resend ${res.status}: ${errMsg}` };
  }
  console.info('[email] Resend accepted, id:', body || '(no id)');
  return { ok: true };
}

function buildApprovalHtml(payload: ReceiptApprovedPayload): string {
  const { studentName, receiptNumber, verifyUrl, submissionCode } = payload;
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#1a1a1a;max-width:560px;margin:0 auto;padding:24px;">
  <div style="background:#1a365d;color:#fff;padding:20px;text-align:center;border-radius:8px 8px 0 0;">
    <strong>Receipt approved</strong>
  </div>
  <div style="background:#f7fafc;padding:24px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;">
    <p>Hello ${escapeHtml(studentName)},</p>
    <p>Your payment has been verified. Your official receipt is ready.</p>
    <p><strong>Receipt number:</strong> ${escapeHtml(receiptNumber)}<br>
    <strong>Reference:</strong> ${escapeHtml(submissionCode)}</p>
    <p>
      <a href="${escapeHtml(verifyUrl)}" style="display:inline-block;background:#1a365d;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;font-weight:600;">View &amp; download receipt</a>
    </p>
    <p style="font-size:14px;color:#4a5568;">You can also open this link on your phone to view or download the receipt:<br>
    <a href="${escapeHtml(verifyUrl)}">${escapeHtml(verifyUrl)}</a></p>
    <p style="font-size:12px;color:#718096;margin-top:24px;">This is an automated message. Do not reply to this email.</p>
  </div>
</body>
</html>`.trim();
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sendViaSmtp(payload: ReceiptApprovedPayload): Promise<{ ok: boolean; error?: string }> {
  if (!config.smtpHost) return { ok: false, error: 'SMTP not configured' };
  try {
    const nodemailer = await import('nodemailer');
    const transport = nodemailer.default.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth: config.smtpUser && config.smtpPass ? { user: config.smtpUser, pass: config.smtpPass } : undefined,
    });
    await transport.sendMail({
      from: `${config.fromName} <${config.fromEmail}>`,
      to: payload.to,
      subject: `Your receipt is ready — ${payload.receiptNumber}`,
      html: buildApprovalHtml(payload),
    });
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[email] SMTP failed:', msg);
    return { ok: false, error: msg };
  }
}

export type SendEmailResult = { sent: boolean; error?: string };

/** Send a single HTML email (used for admin new-submission alert). */
async function sendGenericEmail(to: string, subject: string, html: string): Promise<{ ok: boolean; error?: string }> {
  if (!config.resendApiKey && !config.smtpHost) return { ok: false, error: 'No email configured' };
  const from = getResendFrom();
  if (config.resendApiKey) {
    const res = await fetch(RESEND_API, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    const body = await res.text();
    if (!res.ok) {
      let errMsg = body;
      try {
        const j = JSON.parse(body);
        if (j.message) errMsg = j.message;
      } catch (_) {}
      return { ok: false, error: errMsg };
    }
    return { ok: true };
  }
  const nodemailer = await import('nodemailer');
  const transport = nodemailer.default.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    auth: config.smtpUser && config.smtpPass ? { user: config.smtpUser, pass: config.smtpPass } : undefined,
  });
  await transport.sendMail({ from: `${config.fromName} <${config.fromEmail}>`, to, subject, html });
  return { ok: true };
}

export interface NewSubmissionNotifyPayload {
  to: string;
  submissionCode: string;
  studentName: string;
  studentRegNo: string;
  amount: string;
  currency: string;
  staffVerifyUrl: string;
}

/** Notify admin when a student submits — email so they see it in the app and get notification. */
export async function sendNewSubmissionNotifyAdmin(payload: NewSubmissionNotifyPayload): Promise<SendEmailResult> {
  const { to, submissionCode, studentName, studentRegNo, amount, currency, staffVerifyUrl } = payload;
  const subject = `New submission — ${submissionCode} — ${studentName}`;
  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#1a1a1a;max-width:560px;margin:0 auto;padding:24px;">
  <div style="background:#1a365d;color:#fff;padding:20px;text-align:center;border-radius:8px 8px 0 0;">
    <strong>New payment submission</strong>
  </div>
  <div style="background:#f7fafc;padding:24px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;">
    <p>A student has submitted payment proof for verification.</p>
    <p><strong>Reference:</strong> ${escapeHtml(submissionCode)}<br>
    <strong>Student:</strong> ${escapeHtml(studentName)}<br>
    <strong>Reg. no:</strong> ${escapeHtml(studentRegNo)}<br>
    <strong>Amount:</strong> ${escapeHtml(currency)} ${escapeHtml(amount)}</p>
    <p>
      <a href="${escapeHtml(staffVerifyUrl)}" style="display:inline-block;background:#1a365d;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;font-weight:600;">Open Verify Payments</a>
    </p>
    <p style="font-size:12px;color:#718096;margin-top:24px;">This is an automated alert. You can change or remove this email in Admin → Notification email.</p>
  </div>
</body>
</html>`.trim();
  try {
    const result = await sendGenericEmail(to, subject, html);
    if (result.ok) console.info('[email] New-submission alert sent to admin:', to);
    return result.ok ? { sent: true } : { sent: false, error: result.error };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    console.error('[email] Admin alert failed:', err);
    return { sent: false, error: err };
  }
}

/**
 * Send "receipt approved" email to the student. Uses Resend if configured, else SMTP.
 * Returns whether it was sent and any error message.
 */
export async function sendReceiptApprovedEmail(payload: ReceiptApprovedPayload): Promise<SendEmailResult> {
  const to = (payload.to ?? '').trim().toLowerCase();
  if (!to) {
    console.warn('[email] No recipient address — approval email skipped.');
    return { sent: false, error: 'No recipient email' };
  }
  if (!config.resendApiKey && !config.smtpHost) {
    console.warn('[email] No RESEND_API_KEY or SMTP configured. Add one to backend/.env');
    return { sent: false, error: 'No email configured (add RESEND_API_KEY or SMTP_* to .env)' };
  }
  try {
    const result = config.resendApiKey
      ? await sendViaResend({ ...payload, to })
      : await sendViaSmtp({ ...payload, to });
    if (result.ok) console.info('[email] Receipt-approved email sent to', to);
    return result.ok ? { sent: true } : { sent: false, error: result.error };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    console.error('[email] Send failed:', err);
    return { sent: false, error: err };
  }
}
