const assert = require('assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');

const ROOT = path.join(__dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'server', 'app.js');
const REQUEST_TIMEOUT_MS = 8000;
const PHASE_TIMEOUT_MS = 10000;
const HEALTH_TIMEOUT_MS = 20000;
const SHUTDOWN_GRACE_MS = 2000;

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runPhase(label, task) {
  try {
    return await withTimeout(Promise.resolve().then(task), PHASE_TIMEOUT_MS, label);
  } catch (error) {
    throw new Error(`[${label}] ${error.message}`);
  }
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(forceTimer);
      resolve();
    };

    const graceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, SHUTDOWN_GRACE_MS);

    const forceTimer = setTimeout(finish, SHUTDOWN_GRACE_MS + 5000);

    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch (error) {
      finish();
    }
  });
}

async function waitForHealth(baseUrl, timeoutMs = HEALTH_TIMEOUT_MS) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: controller.signal });
      if (response.ok) {
        return await response.json();
      }
    } catch (error) {
      // keep trying until timeout
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Server did not become healthy in time.');
}

async function requestJson(url, options = {}) {
  const { headers: customHeaders = {}, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...rest,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...customHeaders,
      },
    });

    const payload = await response.json();
    assert.ok(response.ok, payload.message || `Request failed: ${response.status}`);
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'netpulse-'));
  const dataFile = path.join(tempDir, 'state.json');
  const env = {
    ...process.env,
    PORT: '3100',
    TCP_PORT: '4101',
    UDP_PORT: '4102',
    HOST: '127.0.0.1',
    NETPULSE_DATA_FILE: dataFile,
  };

  let child = null;
  let serverReady = false;

  try {
    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
    });

    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });

    const baseUrl = 'http://127.0.0.1:3100';
    await waitForHealth(baseUrl);
    serverReady = true;

    const email = `student-${randomUUID()}@example.com`;
    const password = 'netpulse123';

    await runPhase('register', async () => {
      const register = await requestJson(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'NetPulse Tester',
          email,
          password,
        }),
      });
      assert.equal(register.ok, true);
    });

    const token = await runPhase('login', async () => {
      const login = await requestJson(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      assert.equal(login.ok, true);
      assert.ok(login.token);
      return login.token;
    });

    const authHeaders = {
      Authorization: `Bearer ${token}`,
    };

    await runPhase('http-telemetry', async () => {
      const httpTelemetry = await requestJson(`${baseUrl}/api/telemetry/http`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          deviceName: 'Smoke Sensor',
          metricName: 'temperature',
          value: 25.2,
          unit: '°C',
          threshold: 30,
          notes: 'Smoke test reading',
        }),
      });
      assert.equal(httpTelemetry.record.ingestChannel, 'HTTP');
    });

    await runPhase('tcp-relay', async () => {
      const relayTcp = await requestJson(`${baseUrl}/api/transport/send`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          protocol: 'TCP',
          deviceName: 'TCP Probe',
          metricName: 'latency',
          value: 1,
          unit: 'probe',
          notes: 'TCP relay',
        }),
      });
      assert.equal(relayTcp.transport, 'TCP');
    });

    await runPhase('udp-relay', async () => {
      const relayUdp = await requestJson(`${baseUrl}/api/transport/send`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          protocol: 'UDP',
          deviceName: 'UDP Probe',
          metricName: 'latency',
          value: 1,
          unit: 'probe',
          notes: 'UDP relay',
        }),
      });
      assert.equal(relayUdp.transport, 'UDP');
    });

    await runPhase('benchmark', async () => {
      const benchmark = await requestJson(`${baseUrl}/api/benchmark/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ iterations: 2, payloadSize: 64 }),
      });
      assert.ok(benchmark.tcp.averageRttMs >= 0);
      assert.ok(benchmark.udp.averageRttMs >= 0);
    });

    await runPhase('dashboard', async () => {
      const dashboard = await requestJson(`${baseUrl}/api/dashboard`, {
        method: 'GET',
        headers: authHeaders,
      });
      assert.ok(dashboard.dashboard.counts.telemetry >= 3);
      assert.ok(dashboard.dashboard.counts.benchmarks >= 2);
    });

    console.log('Smoke test passed.');
  } finally {
    if (child) {
      await stopServer(child);
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
