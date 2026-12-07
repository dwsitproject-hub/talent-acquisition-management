/**
 * Create or reset a LOCAL sign-in for testers in the Zone B pilot (SSO is off there).
 *
 *   docker compose ... run --rm -e PILOT_EMAIL=tester@pilot.local -e PILOT_PASSWORD='...' backend \
 *     node scripts/set-local-password.js
 *
 * Optional: PILOT_ROLE (default SUPER_ADMIN), PILOT_FIRST_NAME, PILOT_LAST_NAME.
 * The password is read from env and never printed.
 *
 * Safety: refuses to run unless the database name contains "pilot" (so it cannot touch production by
 * accident). Set ALLOW_NON_PILOT_DB=true only if you really mean it.
 */
const bcrypt = require('bcryptjs');
const prisma = require('../src/config/prismaBase');

const ROLES = ['SUPER_ADMIN', 'CHRO', 'DEPARTMENT_HEAD', 'HRBP', 'TA_HO', 'TA_SITE', 'HIRING_MANAGER', 'INTERVIEWER'];

function dbName() {
  try {
    return new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '');
  } catch (_) {
    return '';
  }
}

async function main() {
  const email = (process.env.PILOT_EMAIL || '').trim().toLowerCase();
  const password = process.env.PILOT_PASSWORD || '';
  const role = (process.env.PILOT_ROLE || 'SUPER_ADMIN').trim();

  if (!email || !password) {
    console.error('PILOT_EMAIL and PILOT_PASSWORD are required');
    process.exit(1);
  }
  if (password.length < 12) {
    console.error('PILOT_PASSWORD must be at least 12 characters');
    process.exit(1);
  }
  if (!ROLES.includes(role)) {
    console.error(`PILOT_ROLE must be one of: ${ROLES.join(', ')}`);
    process.exit(1);
  }
  const name = dbName();
  if (!/pilot/i.test(name) && process.env.ALLOW_NON_PILOT_DB !== 'true') {
    console.error(`Refusing to run: database "${name}" does not look like a pilot database`);
    process.exit(1);
  }

  const hashed = await bcrypt.hash(password, 12);
  const existing = await prisma.user.findUnique({ where: { email } });
  const common = {
    password: hashed,
    isActive: true,
    isEmailVerified: true,
    emailVerifiedAt: existing?.emailVerifiedAt || new Date(),
    failedLoginCount: 0,
    lockedUntil: null,
  };

  if (existing) {
    await prisma.user.update({ where: { id: existing.id }, data: { ...common, role } });
    console.log(`Updated local sign-in for ${email} (role ${role}) in database "${name}"`);
  } else {
    await prisma.user.create({
      data: {
        email,
        firstName: process.env.PILOT_FIRST_NAME || 'Pilot',
        lastName: process.env.PILOT_LAST_NAME || 'Tester',
        role,
        ...common,
      },
    });
    console.log(`Created local sign-in for ${email} (role ${role}) in database "${name}"`);
  }
}

main()
  .catch((err) => {
    console.error('Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
