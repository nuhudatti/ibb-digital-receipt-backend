#!/usr/bin/env node
/**
 * Create or reset the first admin user.
 * The backend must already be running (npm run dev in another terminal).
 */
const port = process.env.PORT || 4000;
const baseUrl = `http://localhost:${port}`;
const reset = process.env.SEED_RESET === '1' || process.env.SEED_RESET === 'true';

const body = {
  adminEmail: 'admin@university.edu',
  adminPassword: 'Admin123!',
  adminName: 'Admin',
  ...(reset ? { resetAdminPassword: true } : {}),
};

async function main() {
  console.log(reset ? 'Resetting admin password...' : 'Creating first admin...');
  console.log(`POST ${baseUrl}/api/auth/seed`);
  try {
    const res = await fetch(`${baseUrl}/api/auth/seed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('Seed failed:', data.error || res.statusText);
      if (data.hint) console.error(data.hint);
      process.exit(1);
    }
    console.log('Success:', data.message || data);
    console.log('Sign in with admin@university.edu / Admin123!');
  } catch (err) {
    console.error('Cannot reach the backend.');
    console.error('Start it first in another terminal:  npm run dev');
    console.error('Then run this again:  npm run seed');
    process.exit(1);
  }
}

main();
