/**
 * DukaanMitra AI Technologies Private Limited
 * Unified Foreground Production Process Supervisor & Launcher (PID 1)
 */
import { spawn, spawnSync, execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const coreDist = path.join(rootDir, 'apps', 'core-engine', 'dist', 'index.js');
const coreDir = path.join(rootDir, 'apps', 'core-engine');
const aiDir = path.join(rootDir, 'apps', 'ai-services');

const corePort = String(process.env.PORT || '3000');
const aiPort = String(process.env.AI_BRAIN_PORT || '8000');
const pythonBin = process.env.PYTHON_BIN || 'python';
const dbPath =
  process.env.DUKAANMITRA_DB ||
  (rootDir === '/app' ? '/app/data/dukaanmitra.db' : path.join(rootDir, 'data', 'dukaanmitra.db'));

console.log('================================================================');
console.log('  🚀  DukaanMitra AI Technologies Private Limited               ');
console.log('       Unified Enterprise Production Supervisor (v1.0.0)       ');
console.log('================================================================');

// 0. Clean old processes on target ports if running on Windows
console.log(`[LAUNCHER] Step 0: Freeing production ports (${aiPort}, ${corePort})...`);
try {
  if (process.platform === 'win32') {
    const findPorts = (port) => {
      try {
        const out = execSync(`netstat -ano | findstr :${port}`, { encoding: 'utf-8' });
        const lines = out.split('\n').filter((l) => l.includes('LISTENING'));
        return lines.map((l) => l.trim().split(/\s+/).pop()).filter(Boolean);
      } catch (_) {
        return [];
      }
    };
    [aiPort, corePort].forEach((port) => {
      const pids = [...new Set(findPorts(port))];
      pids.forEach((pid) => {
        try {
          console.log(`[LAUNCHER] Terminating previous process PID ${pid} on port ${port}...`);
          execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
        } catch (_) {}
      });
    });
  }
} catch (e) {
  console.log('[LAUNCHER] Port cleanup notice:', e.message);
}

// 1. Verify build
console.log('[LAUNCHER] Step 1: Checking Core Engine build artifacts...');
try {
  if (!fs.existsSync(coreDist)) {
    console.log('[LAUNCHER] Building TypeScript core-engine...');
    execSync('npm --prefix apps/core-engine run build', { cwd: rootDir, stdio: 'inherit' });
  } else {
    console.log('[LAUNCHER] Core engine build verified at:', coreDist);
  }
} catch (err) {
  console.error('[LAUNCHER] Build verification error:', err.message);
  process.exit(1);
}

// 2. Initialize Database and WAL Mode idempotently at DUKAANMITRA_DB
console.log(`[LAUNCHER] Step 2: Initializing SQLite schemas and platform tables at ${dbPath}...`);
try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const initScript = [
    'import os, sqlite3, app, superintelligence, company_entity, dukaanmitra_platform',
    'db_path = app.DB_PATH',
    'os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)',
    'conn = sqlite3.connect(db_path)',
    'conn.execute("PRAGMA journal_mode=WAL;")',
    'conn.close()',
    'app.init_db()',
    'superintelligence.init_superintelligence_db(db_path)',
    'company_entity.init_company_db(db_path)',
    'dukaanmitra_platform.init_platform_db(db_path)',
    'print(f"Database ready in WAL mode at {db_path} with all platform tables.")',
  ].join('; ');
  const initResult = spawnSync(pythonBin, ['-c', initScript], {
    cwd: aiDir,
    stdio: 'inherit',
    env: { ...process.env, DUKAANMITRA_DB: dbPath, PYTHONUNBUFFERED: '1' },
  });
  if (initResult.error) {
    throw initResult.error;
  }
  if (initResult.status !== 0) {
    throw new Error(`Database init exited with code ${initResult.status}`);
  }
} catch (err) {
  console.warn('[LAUNCHER] Database initialization warning:', err.message);
}

// 3. Launch AI Brain & Micro-Modules Service (FastAPI) in the foreground
console.log(`[LAUNCHER] Step 3: Launching AI Superintelligence Brain on :${aiPort}...`);
const aiProcess = spawn(pythonBin, ['-m', 'uvicorn', 'app:app', '--port', aiPort, '--host', '0.0.0.0'], {
  cwd: aiDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    AI_BRAIN_PORT: aiPort,
    DUKAANMITRA_DB: dbPath,
  },
});

// 4. Launch Core Engine Service (Node.js) in the foreground
console.log(`[LAUNCHER] Step 4: Launching Core Engine & WhatsApp Router on :${corePort}...`);
const coreProcess = spawn(process.execPath, [coreDist], {
  cwd: coreDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || 'production',
    PORT: corePort,
    AI_BRAIN_PORT: aiPort,
    AI_SERVICES_URL: process.env.AI_SERVICES_URL || `http://127.0.0.1:${aiPort}`,
    DUKAANMITRA_DB: dbPath,
    QUEUE_MODE: process.env.QUEUE_MODE || 'memory',
  },
});

console.log('\n[LAUNCHER] Foreground supervisor running both services:');
console.log(`  -> Enterprise Web Portal & App:      http://localhost:${aiPort}`);
console.log(`  -> Public Verification Portal:       http://localhost:${aiPort}/verify`);
console.log(`  -> Corporate Verification API:       http://localhost:${aiPort}/api/v1/public/verify/corporate`);
console.log(`  -> Merchant Self-Serve Access:       http://localhost:${aiPort}/api/v1/access/otp-request`);
console.log(`  -> AI WhatsApp Bot Gateway:          http://localhost:${aiPort}/api/v1/whatsapp/webhook`);
console.log(`  -> Core Engine Unified Health:       http://localhost:${corePort}/api/v1/health`);
console.log(`  -> Core POS Engine & Templates:      http://localhost:${corePort}/api/templates`);
console.log(`  -> SQLite Database Path:             ${dbPath}\n`);

const children = [
  { name: 'AI Services (FastAPI)', proc: aiProcess },
  { name: 'Core Engine (Node.js)', proc: coreProcess },
];

let isShuttingDown = false;
let desiredExitCode = 0;
let forceKillTimer = null;

function isAlive(proc) {
  return proc && proc.exitCode === null && proc.signalCode === null && !proc.killed;
}

function finalizeIfAllExited() {
  const anyRunning = children.some(({ proc }) => proc.exitCode === null && proc.signalCode === null);
  if (!anyRunning) {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    process.exit(desiredExitCode);
  }
}

function shutdown(signal, exitCode) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  desiredExitCode = exitCode;
  console.log(`\n[SUPERVISOR] Stopping managed services (${signal})...`);

  for (const { name, proc } of children) {
    if (isAlive(proc)) {
      console.log(`[SUPERVISOR] Forwarding ${signal} to ${name} (PID ${proc.pid})...`);
      try {
        proc.kill(signal);
      } catch (err) {
        console.error(`[SUPERVISOR] Failed to signal ${name}: ${err.message}`);
      }
    }
  }

  forceKillTimer = setTimeout(() => {
    for (const { name, proc } of children) {
      if (isAlive(proc)) {
        console.error(`[SUPERVISOR] Force-killing ${name} (PID ${proc.pid}) after timeout...`);
        try {
          proc.kill('SIGKILL');
        } catch (_) {}
      }
    }
    process.exit(desiredExitCode);
  }, 10000);

  finalizeIfAllExited();
}

for (const { name, proc } of children) {
  proc.on('error', (err) => {
    console.error(`[SUPERVISOR] ${name} process error: ${err.message}`);
    if (!isShuttingDown) {
      shutdown('SIGTERM', 1);
    } else {
      finalizeIfAllExited();
    }
  });

  proc.on('exit', (code, signal) => {
    console.log(`[SUPERVISOR] ${name} exited (code=${code}, signal=${signal})`);
    if (!isShuttingDown) {
      console.error(`[SUPERVISOR] Unexpected exit from ${name}; terminating remaining services...`);
      const nonZeroCode = typeof code === 'number' && code !== 0 ? code : 1;
      shutdown('SIGTERM', nonZeroCode);
    } else {
      finalizeIfAllExited();
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
