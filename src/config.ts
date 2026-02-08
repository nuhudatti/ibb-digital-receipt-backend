import 'dotenv/config';

const getEnv = (key: string, defaultValue?: string): string => {
  const v = process.env[key] ?? defaultValue;
  if (!v) throw new Error(`Missing env: ${key}`);
  return v;
};

const getEnvOptional = (key: string): string | undefined => process.env[key];

// All QR codes, receipt links, and emails use these. Set FRONTEND_URL (and optionally PUBLIC_VERIFY_BASE_URL) for production so links point to your live app.
const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:5173';
const publicVerifyBaseUrl =
  process.env.PUBLIC_VERIFY_BASE_URL ?? `${frontendUrl.replace(/\/$/, '')}/verify`;

export const config = {
  port: parseInt(process.env.PORT ?? '4000', 10),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  databaseUrl: getEnv('DATABASE_URL'),
  jwtSecret: getEnv('JWT_SECRET'),
  frontendUrl: frontendUrl.trim(),
  publicVerifyBaseUrl: publicVerifyBaseUrl.trim(),
  uploadMaxMb: parseInt(process.env.UPLOAD_MAX_MB ?? '10', 10),
  uploadDir: process.env.UPLOAD_DIR ?? 'uploads',
  institutionName: process.env.INSTITUTION_NAME ?? 'Nigeria Association of Computing Students (NACOS)',
  institutionDepartment: process.env.INSTITUTION_DEPARTMENT ?? 'Department',
  academicSession: process.env.ACADEMIC_SESSION ?? '2023/2024',

  // Email: use Resend (best deliverability) or SMTP. At least one recommended for approval notifications.
  resendApiKey: getEnvOptional('RESEND_API_KEY'),
  smtpHost: getEnvOptional('SMTP_HOST'),
  smtpPort: parseInt(process.env.SMTP_PORT ?? '587', 10),
  smtpSecure: process.env.SMTP_SECURE === 'true',
  smtpUser: getEnvOptional('SMTP_USER'),
  smtpPass: getEnvOptional('SMTP_PASS'),
  fromEmail: getEnvOptional('FROM_EMAIL') ?? getEnvOptional('RESEND_FROM') ?? 'noreply@example.com',
  fromName: getEnvOptional('FROM_NAME') ?? 'IBBUL Receipt System',

  // Web push (optional): VAPID keys for instant phone notification when receipt is approved.
  vapidPublicKey: getEnvOptional('VAPID_PUBLIC_KEY'),
  vapidPrivateKey: getEnvOptional('VAPID_PRIVATE_KEY'),

  // Registration number: only allow CSC department. Pattern e.g. U24/fns/csc/1001. Set REG_NO_PATTERN to override (regex string); empty = allow any.
  regNoPattern: getEnvOptional('REG_NO_PATTERN') ?? '^u\\d{2}/fns/csc/\\d+$',
  regNoExample: getEnvOptional('REG_NO_EXAMPLE') ?? 'U24/fns/csc/1001',
} as const;
