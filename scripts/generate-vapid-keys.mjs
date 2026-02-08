#!/usr/bin/env node
/**
 * Generate VAPID keys for web push notifications.
 * Run from the backend folder: node scripts/generate-vapid-keys.mjs
 * Then add the output to your .env as VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.
 */
import webpush from 'web-push';

const keys = webpush.generateVAPIDKeys();
console.log('\nAdd these to your backend/.env file:\n');
console.log('VAPID_PUBLIC_KEY=' + keys.publicKey);
console.log('VAPID_PRIVATE_KEY=' + keys.privateKey);
console.log('');
