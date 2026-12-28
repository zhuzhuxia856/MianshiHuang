import { randomBytes, scryptSync } from 'node:crypto';

const password = process.env.COACH_ADMIN_PASSWORD;
if (!password || password.length < 12 || password.length > 200) {
  console.error('先将 12 至 200 位的密码放入临时 COACH_ADMIN_PASSWORD 环境变量，再运行此脚本');
  process.exit(1);
}
const salt = randomBytes(24);
const derived = scryptSync(password, salt, 64);
console.log(`scrypt:${salt.toString('base64url')}:${derived.toString('base64url')}`);
