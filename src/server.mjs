import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bootstrap,
  loadState,
  publicSummary,
  runPayment,
  setPaused,
  setRecipient,
  updatePolicy,
} from './stellar.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(rootDir, 'public');
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';

let state = null;
let bootStatus = { phase: 'starting', message: 'Preparing Stellar testnet demo…' };
let mutationQueue = Promise.resolve();

function withLock(task) {
  const run = mutationQueue.then(task, task);
  mutationQueue = run.catch(() => {});
  return run;
}

async function ensureState() {
  if (state) return state;
  state = await loadState();
  if (!state?.contractId || !state?.evidence?.depositTx) {
    state = await bootstrap({
      onProgress: (message) => {
        bootStatus = { phase: 'bootstrapping', message };
        console.log(`[orbitguard] ${message}`);
      },
    });
  }
  bootStatus = { phase: 'ready', message: 'Live on Stellar testnet' };
  return state;
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function serveStatic(request, response, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const filePath = path.normalize(path.join(publicDir, relative));
  if (!filePath.startsWith(publicDir)) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const body = await readFile(filePath);
    response.writeHead(200, {
      'content-type': contentTypes[path.extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const scenarios = {
  'buy-data': {
    recipientName: 'provider',
    amountXlm: '1.25',
    purpose: 'Research agent buys a verified market-data snapshot',
  },
  'overspend': {
    recipientName: 'provider',
    amountXlm: '8',
    purpose: 'Agent tries to buy an oversized premium dataset',
  },
  stranger: {
    recipientName: 'stranger',
    amountXlm: '1',
    purpose: 'Agent is prompted to pay an unknown vendor',
  },
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  try {
    if (url.pathname === '/api/status') {
      return sendJson(response, 200, bootStatus);
    }
    if (url.pathname === '/api/state') {
      const current = await ensureState();
      return sendJson(response, 200, await publicSummary(current));
    }
    if (request.method === 'POST' && url.pathname.startsWith('/api/scenario/')) {
      const name = url.pathname.split('/').at(-1);
      const scenario = scenarios[name];
      if (!scenario) return sendJson(response, 404, { error: 'Unknown scenario' });
      const result = await withLock(async () => runPayment(await ensureState(), scenario));
      return sendJson(response, 200, { result, summary: await publicSummary(state) });
    }
    if (request.method === 'POST' && url.pathname === '/api/pay') {
      const body = await readJson(request);
      const result = await withLock(async () => runPayment(await ensureState(), {
        recipientName: body.recipientName || 'provider',
        recipient: body.recipient,
        amountXlm: body.amountXlm,
        purpose: body.purpose || 'Agent payment',
      }));
      return sendJson(response, 200, { result, summary: await publicSummary(state) });
    }
    if (request.method === 'POST' && url.pathname === '/api/policy') {
      const body = await readJson(request);
      const result = await withLock(async () => updatePolicy(await ensureState(), body));
      return sendJson(response, 200, { result, summary: await publicSummary(state) });
    }
    if (request.method === 'POST' && url.pathname === '/api/pause') {
      const body = await readJson(request);
      const result = await withLock(async () => setPaused(await ensureState(), body.paused));
      return sendJson(response, 200, { result, summary: await publicSummary(state) });
    }
    if (request.method === 'POST' && url.pathname === '/api/recipient') {
      const body = await readJson(request);
      const result = await withLock(async () => setRecipient(await ensureState(), body.recipientName, body.allowed));
      return sendJson(response, 200, { result, summary: await publicSummary(state) });
    }
    if (request.method === 'POST' && url.pathname === '/api/reset') {
      const result = await withLock(async () => {
        bootStatus = { phase: 'bootstrapping', message: 'Deploying a fresh testnet vault…' };
        state = await bootstrap({ force: true, onProgress: (message) => { bootStatus = { phase: 'bootstrapping', message }; } });
        bootStatus = { phase: 'ready', message: 'Live on Stellar testnet' };
        return { contractId: state.contractId };
      });
      return sendJson(response, 200, { result, summary: await publicSummary(state) });
    }
    return serveStatic(request, response, url.pathname);
  } catch (error) {
    console.error(error);
    return sendJson(response, 500, { error: error.message || String(error) });
  }
});

server.listen(port, host, () => {
  console.log(`OrbitGuard demo: http://${host}:${port}`);
  ensureState().catch((error) => {
    bootStatus = { phase: 'error', message: error.message || String(error) };
    console.error('[orbitguard] bootstrap failed', error);
  });
});
