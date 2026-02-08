import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const uploadsRoot = path.join(__dirname, '..', '..', config.uploadDir);

export function ensureUploadDir(): void {
  if (!fs.existsSync(uploadsRoot)) {
    fs.mkdirSync(uploadsRoot, { recursive: true });
  }
}

export function getAbsoluteImagePath(relativePath: string): string {
  return path.join(uploadsRoot, relativePath);
}
