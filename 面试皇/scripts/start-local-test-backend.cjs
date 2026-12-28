const { app, safeStorage } = require('electron');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const dataDir = path.join(app.getPath('appData'), 'interview-coach-personal');
const statusDir = path.join(app.getPath('appData'), 'InterviewCoachDev');
const statusPath = path.join(statusDir, 'provider-start-status.json');
const adminHashPath = path.join(statusDir, 'admin-hash.enc');
const providerKeyPath = path.join(statusDir, 'provider-config.key');
const defaultBillingDb = path.join(process.env.LOCALAPPDATA || app.getPath('appData'),
  'InterviewCoachDev', 'billing-admin-8791.sqlite');
app.setPath('userData', dataDir);

function report(result) {
  mkdirSync(statusDir, { recursive: true });
  writeFileSync(statusPath, JSON.stringify(result));
}

app.whenReady().then(() => {
  const suppliedHash = process.env.COACH_ADMIN_PASSWORD_HASH;
  if (suppliedHash) {
    mkdirSync(statusDir, { recursive: true });
    writeFileSync(adminHashPath, safeStorage.encryptString(suppliedHash));
  }
  if (process.argv.includes('--save-admin-hash-only')) {
    if (!suppliedHash) throw new Error('缺少本地测试管理员密码哈希');
    report({ ok: true, adminHashSaved: true });
    app.quit();
    return;
  }
  const adminHash = suppliedHash || (existsSync(adminHashPath)
    ? safeStorage.decryptString(readFileSync(adminHashPath)) : '');
  if (!adminHash) throw new Error('缺少本地测试管理员密码哈希');
  const providerConfigKey = process.env.COACH_PROVIDER_CONFIG_KEY || (() => {
    mkdirSync(statusDir, { recursive: true });
    if (!existsSync(providerKeyPath)) {
      writeFileSync(providerKeyPath, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
    }
    return readFileSync(providerKeyPath, 'utf8').trim();
  })();
  const settings = {};
  let xfyunSecret = '';
  let llmKey = '';
  let hasManagedProvider = false;
  const backendDbPath = process.env.COACH_SERVER_DB || defaultBillingDb;
  if (existsSync(backendDbPath)) {
    const Database = require('better-sqlite3');
    const db = new Database(backendDbPath, { readonly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_config'").get()) {
        hasManagedProvider = Boolean(db.prepare('SELECT 1 FROM provider_config WHERE id = 1').get());
      }
    } finally { db.close(); }
  }
  const legacyDbPath = path.join(dataDir, 'coach.sqlite');
  if (!hasManagedProvider && existsSync(legacyDbPath)) {
    const Database = require('better-sqlite3');
    const db = new Database(legacyDbPath, { readonly: true });
    try {
      Object.assign(settings, JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'app'").get()?.value ?? '{}'));
      const readKey = (kind) => {
        const row = db.prepare('SELECT ciphertext FROM secrets WHERE kind = ?').get(kind);
        return row ? safeStorage.decryptString(row.ciphertext) : '';
      };
      xfyunSecret = readKey('xfyunSecret');
      llmKey = readKey('llm');
    } finally { db.close(); }
  }
  const backendDir = path.join(__dirname, '..', '面试皇后端');
  const child = spawn('node.exe', ['dist/server.js'], {
    cwd: backendDir, detached: true, windowsHide: true, stdio: 'ignore',
    env: {
      ...process.env,
      COACH_SERVER_HOST: '127.0.0.1',
      COACH_SERVER_PORT: process.env.COACH_SERVER_PORT || '8791',
      COACH_SERVER_DB: process.env.COACH_SERVER_DB || defaultBillingDb,
      COACH_DEV_AUTH: '1',
      COACH_EMAIL_AUTH_ENABLED: '1',
      COACH_TRUST_PROXY_HEADERS: '0',
      COACH_PUBLIC_URL: '',
      WECHAT_OPEN_APP_ID: '',
      WECHAT_OPEN_APP_SECRET: '',
      WECHAT_PAY_APP_ID: '',
      WECHAT_MCH_ID: '',
      COACH_ADMIN_USER: process.env.COACH_ADMIN_USER || 'owner',
      COACH_ADMIN_PASSWORD_HASH: adminHash,
      COACH_PROVIDER_CONFIG_KEY: providerConfigKey,
      COACH_LLM_BASE_URL: settings.llmBaseUrl || '',
      COACH_LLM_MODEL: settings.llmModel || '',
      COACH_VISION_MODEL: settings.visionModel || '',
      COACH_LLM_KEY: llmKey,
      COACH_XFYUN_APP_ID: settings.xfyunAppId || '',
      COACH_XFYUN_ACCESS_KEY_ID: settings.xfyunAccessKeyId || '',
      COACH_XFYUN_ACCESS_KEY_SECRET: xfyunSecret,
    },
  });
  child.once('error', (error) => {
    report({ ok: false, error: error.message });
    app.exit(1);
  });
  child.once('spawn', () => {
    child.unref();
    report({ ok: true, pid: child.pid, port: process.env.COACH_SERVER_PORT || '8791' });
    app.quit();
  });
}).catch((error) => {
  report({ ok: false, error: error.message });
  app.exit(1);
});
