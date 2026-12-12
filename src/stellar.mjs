import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const RPC_URL = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = process.env.STELLAR_HORIZON_URL || 'https://horizon-testnet.stellar.org';
export const FRIENDBOT_URL = process.env.STELLAR_FRIENDBOT_URL || 'https://friendbot.stellar.org';
export const NETWORK_PASSPHRASE = Networks.TESTNET;
export const NATIVE_TOKEN_CONTRACT = Asset.native().contractId(NETWORK_PASSPHRASE);
export const STROOPS_PER_XLM = 10_000_000n;

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localDir = path.join(rootDir, '.local');
const statePath = path.join(localDir, 'demo-state.json');
const server = new rpc.Server(RPC_URL);

export const REASONS = {
  0: 'Approved by policy',
  1: 'Invalid amount',
  2: 'Vault is paused by the owner',
  3: 'Agent mandate has expired',
  4: 'Recipient is not on the owner allowlist',
  5: 'Amount exceeds the per-payment cap',
  6: 'Amount exceeds the remaining period budget',
  7: 'Vault balance is too low',
};

export function xlmToStroops(value) {
  const text = String(value).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) {
    throw new Error(`Invalid XLM amount: ${value}`);
  }
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(fraction.padEnd(7, '0'));
}

export function stroopsToXlm(value) {
  const amount = BigInt(value);
  const sign = amount < 0n ? '-' : '';
  const absolute = amount < 0n ? -amount : amount;
  const whole = absolute / STROOPS_PER_XLM;
  const fraction = String(absolute % STROOPS_PER_XLM).padStart(7, '0').replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function purposeHash(text) {
  return createHash('sha256').update(String(text)).digest();
}

const addr = (value) => nativeToScVal(value, { type: 'address' });
const i128 = (value) => nativeToScVal(BigInt(value), { type: 'i128' });
const u64 = (value) => nativeToScVal(BigInt(value), { type: 'u64' });
const bool = (value) => nativeToScVal(Boolean(value), { type: 'bool' });
const bytes32 = (value) => xdr.ScVal.scvBytes(Buffer.from(value));

async function withRetry(label, task, attempts = 7) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const message = String(error?.message || error);
      const retryable = /fetch failed|socket|ECONNRESET|ETIMEDOUT|EAI_AGAIN|Account not found|429|502|503|504/i.test(message)
        || [429, 502, 503, 504].includes(error?.response?.status);
      if (!retryable || attempt === attempts) throw error;
      const delay = Math.min(12_000, 750 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
      console.warn(`[orbitguard] ${label} failed (${message}); retry ${attempt}/${attempts - 1} in ${delay}ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

function jsonSafe(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  }
  return value;
}

async function buildTransaction(sourceKeypair, operation) {
  const account = await withRetry('getAccount', () => server.getAccount(sourceKeypair.publicKey()));
  return new TransactionBuilder(account, {
    fee: '100000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(300)
    .build();
}

async function waitForTransaction(hash) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await withRetry('getTransaction', () => server.getTransaction(hash));
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return result;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${hash} failed on-chain: ${result.resultXdr?.toXDR('base64') || 'no result XDR'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  throw new Error(`Timed out waiting for transaction ${hash}`);
}

export async function submitOperation(sourceKeypair, operation, signers = [sourceKeypair]) {
  const transaction = await buildTransaction(sourceKeypair, operation);
  const prepared = await withRetry('prepareTransaction', () => server.prepareTransaction(transaction));
  prepared.sign(...signers);
  const sent = await withRetry('sendTransaction', () => server.sendTransaction(prepared));
  if (sent.status === 'ERROR') {
    throw new Error(`Transaction submission failed: ${sent.errorResult?.toXDR('base64') || sent.status}`);
  }
  const result = await waitForTransaction(sent.hash);
  return {
    hash: sent.hash,
    ledger: result.ledger,
    returnValue: result.returnValue ? scValToNative(result.returnValue) : null,
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${sent.hash}`,
  };
}

export async function simulateOperation(sourceKeypair, operation) {
  const transaction = await buildTransaction(sourceKeypair, operation);
  const simulation = await withRetry('simulateTransaction', () => server.simulateTransaction(transaction));
  if (rpc.Api.isSimulationError(simulation)) {
    return { ok: false, error: simulation.error, raw: simulation };
  }
  return {
    ok: true,
    value: simulation.result?.retval ? scValToNative(simulation.result.retval) : null,
    raw: simulation,
  };
}

function contractCall(contractId, method, args) {
  return new Contract(contractId).call(method, ...args);
}

export async function invoke(state, signerName, method, args) {
  const signer = Keypair.fromSecret(state.accounts[signerName].secret);
  const result = await submitOperation(signer, contractCall(state.contractId, method, args));
  const { returnValue, ...publicResult } = result;
  return {
    ...publicResult,
    value: returnValue != null ? jsonSafe(returnValue) : null,
  };
}

export async function simulateCall(state, signerName, method, args) {
  const signer = Keypair.fromSecret(state.accounts[signerName].secret);
  const result = await simulateOperation(signer, contractCall(state.contractId, method, args));
  return { ...result, value: jsonSafe(result.value) };
}

async function friendbot(publicKey) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
      const body = await response.json().catch(() => ({}));
      if (response.ok) return body.hash || null;
      lastError = new Error(`Friendbot returned ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
  }
  throw lastError;
}

async function loadWasm() {
  const candidates = [
    path.join(rootDir, 'target/wasm32v1-none/release/orbit_guard.wasm'),
    path.join(rootDir, 'artifacts/orbit_guard.wasm'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFile(candidate);
  }
  const encodedPath = path.join(rootDir, 'artifacts/orbit_guard.wasm.b64');
  if (existsSync(encodedPath)) {
    return Buffer.from((await readFile(encodedPath, 'utf8')).replace(/\s/g, ''), 'base64');
  }
  throw new Error('Contract WASM not found. Run `stellar contract build --package orbit-guard` first.');
}

export async function loadState() {
  if (!existsSync(statePath)) return null;
  return JSON.parse(await readFile(statePath, 'utf8'));
}

export async function saveState(state) {
  await mkdir(localDir, { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await chmod(statePath, 0o600).catch(() => {});
}

function newAccount() {
  const keypair = Keypair.random();
  return { publicKey: keypair.publicKey(), secret: keypair.secret() };
}

export async function bootstrap({ force = false, onProgress = () => {} } = {}) {
  const existing = await loadState();
  if (existing?.contractId && existing?.evidence?.depositTx && !force) return existing;

  const resuming = Boolean(existing && (!existing.contractId || !existing.evidence?.depositTx));
  const accounts = resuming ? existing.accounts : {
    owner: newAccount(),
    agent: newAccount(),
    provider: newAccount(),
    stranger: newAccount(),
  };
  const evidence = resuming ? { ...existing.evidence } : {};
  let state = resuming ? existing : {
    version: 1,
    network: 'testnet',
    createdAt: new Date().toISOString(),
    contractId: null,
    nativeTokenContract: NATIVE_TOKEN_CONTRACT,
    accounts,
    evidence,
    activity: [],
  };
  state.accounts = accounts;
  state.evidence = evidence;
  state.activity ||= [];

  for (const [name, account] of Object.entries(accounts)) {
    if (evidence[`${name}FundingTx`]) continue;
    onProgress(`Funding ${name} with Friendbot…`);
    evidence[`${name}FundingTx`] = await friendbot(account.publicKey);
    await saveState(state);
  }

  const owner = Keypair.fromSecret(accounts.owner.secret);
  if (!state.contractId) {
    let wasmHash;
    if (evidence.wasmHash && evidence.uploadTx) {
      wasmHash = Buffer.from(evidence.wasmHash, 'hex');
    } else {
      onProgress('Uploading OrbitGuard WASM to Stellar testnet…');
      const wasm = await loadWasm();
      const upload = await submitOperation(owner, Operation.uploadContractWasm({ wasm }));
      evidence.uploadTx = upload.hash;
      wasmHash = Buffer.isBuffer(upload.returnValue)
        ? upload.returnValue
        : Buffer.from(upload.returnValue);
      evidence.wasmHash = wasmHash.toString('hex');
      await saveState(state);
    }

    const expiresAt = Math.floor(Date.now() / 1000) + 30 * 86_400;
    onProgress('Deploying the policy vault…');
    const deploy = await submitOperation(
      owner,
      Operation.createCustomContract({
        address: new Address(owner.publicKey()),
        wasmHash,
        constructorArgs: [
          addr(accounts.owner.publicKey),
          addr(accounts.agent.publicKey),
          addr(NATIVE_TOKEN_CONTRACT),
          i128(xlmToStroops('5')),
          i128(xlmToStroops('12')),
          u64(86_400),
          u64(expiresAt),
        ],
      }),
    );
    state.contractId = typeof deploy.returnValue === 'string' ? deploy.returnValue : deploy.returnValue.toString();
    evidence.deployTx = deploy.hash;
    await saveState(state);
  }

  if (!evidence.allowlistTx) {
    onProgress('Allowlisting the demo data provider…');
    const allow = await invoke(state, 'owner', 'set_recipient', [addr(accounts.provider.publicKey), bool(true)]);
    evidence.allowlistTx = allow.hash;
    await saveState(state);
  }

  if (!evidence.depositTx) {
    onProgress('Depositing 100 testnet XLM into the vault…');
    const deposit = await invoke(state, 'owner', 'deposit', [addr(accounts.owner.publicKey), i128(xlmToStroops('100'))]);
    evidence.depositTx = deposit.hash;
    state.activity.push({
      id: randomUUID(),
      at: new Date().toISOString(),
      kind: 'bootstrap',
      title: 'Vault deployed and funded',
      detail: 'Owner deposited 100 testnet XLM. Agent cap: 5 XLM/payment, 12 XLM/day.',
      hash: deposit.hash,
      explorerUrl: deposit.explorerUrl,
    });
    await saveState(state);
  }
  onProgress('OrbitGuard is live on Stellar testnet.');
  return state;
}

async function horizonBalance(publicKey) {
  const response = await withRetry('horizonBalance', () => fetch(`${HORIZON_URL}/accounts/${publicKey}`), 4);
  if (!response.ok) return null;
  const account = await response.json();
  return account.balances.find((balance) => balance.asset_type === 'native')?.balance || null;
}

export async function publicSummary(state) {
  const [contractState, vaultBalance, providerBalance, agentBalance, ownerBalance] = await Promise.all([
    simulateCall(state, 'owner', 'state', []),
    simulateCall(state, 'owner', 'balance', []),
    horizonBalance(state.accounts.provider.publicKey),
    horizonBalance(state.accounts.agent.publicKey),
    horizonBalance(state.accounts.owner.publicKey),
  ]);
  if (!contractState.ok) throw new Error(contractState.error);
  if (!vaultBalance.ok) throw new Error(vaultBalance.error);
  const config = contractState.value;
  return {
    network: 'Stellar testnet',
    contractId: state.contractId,
    contractExplorerUrl: `https://stellar.expert/explorer/testnet/contract/${state.contractId}`,
    nativeTokenContract: state.nativeTokenContract,
    accounts: Object.fromEntries(
      Object.entries(state.accounts).map(([name, account]) => [name, account.publicKey]),
    ),
    balances: {
      vaultXlm: stroopsToXlm(vaultBalance.value),
      providerXlm: providerBalance,
      agentXlm: agentBalance,
      ownerXlm: ownerBalance,
    },
    policy: {
      perPaymentCapXlm: stroopsToXlm(config.per_payment_cap),
      periodCapXlm: stroopsToXlm(config.period_cap),
      periodSeconds: Number(config.period_seconds),
      periodStartedAt: Number(config.period_started_at),
      spentInPeriodXlm: stroopsToXlm(config.spent_in_period),
      remainingInPeriodXlm: stroopsToXlm(BigInt(config.period_cap) - BigInt(config.spent_in_period)),
      expiresAt: Number(config.expires_at),
      paused: config.paused,
      totalSpentXlm: stroopsToXlm(config.total_spent),
      paymentCount: Number(config.payment_count),
    },
    evidence: state.evidence,
    activity: [...state.activity].reverse(),
  };
}

export async function runPayment(state, { recipientName = 'provider', recipient, amountXlm, purpose }) {
  const recipientAddress = recipient || state.accounts[recipientName].publicKey;
  const amount = xlmToStroops(amountXlm);
  const hash = purposeHash(purpose);
  const check = await simulateCall(state, 'agent', 'check', [addr(recipientAddress), i128(amount)]);
  if (!check.ok) throw new Error(check.error);
  const decision = check.value;
  const reason = REASONS[decision.reason_code] || `Reason ${decision.reason_code}`;

  if (!decision.approved) {
    const simulation = await simulateCall(state, 'agent', 'pay', [
      addr(recipientAddress),
      i128(amount),
      bytes32(hash),
    ]);
    const activity = {
      id: randomUUID(),
      at: new Date().toISOString(),
      kind: 'blocked',
      title: `Blocked ${amountXlm} XLM payment`,
      detail: `${reason}. Purpose: ${purpose}`,
      recipient: recipientAddress,
      amountXlm: String(amountXlm),
      purpose,
      purposeHash: hash.toString('hex'),
      reasonCode: decision.reason_code,
      simulationError: simulation.ok ? null : simulation.error,
    };
    state.activity.push(activity);
    await saveState(state);
    return { approved: false, decision, reason, activity };
  }

  const payment = await invoke(state, 'agent', 'pay', [
    addr(recipientAddress),
    i128(amount),
    bytes32(hash),
  ]);
  const activity = {
    id: randomUUID(),
    at: new Date().toISOString(),
    kind: 'payment',
    title: `Paid ${amountXlm} XLM`,
    detail: `Purpose: ${purpose}`,
    recipient: recipientAddress,
    amountXlm: String(amountXlm),
    purpose,
    purposeHash: hash.toString('hex'),
    hash: payment.hash,
    explorerUrl: payment.explorerUrl,
    receipt: payment.value,
  };
  state.activity.push(activity);
  await saveState(state);
  return { approved: true, decision, reason, payment, activity };
}

export async function updatePolicy(state, { perPaymentCapXlm, periodCapXlm, periodSeconds, expiresAt }) {
  const result = await invoke(state, 'owner', 'set_policy', [
    i128(xlmToStroops(perPaymentCapXlm)),
    i128(xlmToStroops(periodCapXlm)),
    u64(periodSeconds),
    u64(expiresAt),
  ]);
  state.activity.push({
    id: randomUUID(),
    at: new Date().toISOString(),
    kind: 'policy',
    title: 'Owner issued a new mandate',
    detail: `${perPaymentCapXlm} XLM/payment, ${periodCapXlm} XLM per ${periodSeconds}s.`,
    hash: result.hash,
    explorerUrl: result.explorerUrl,
  });
  await saveState(state);
  return result;
}

export async function setPaused(state, paused) {
  const result = await invoke(state, 'owner', 'set_paused', [bool(paused)]);
  state.activity.push({
    id: randomUUID(),
    at: new Date().toISOString(),
    kind: 'policy',
    title: paused ? 'Owner paused the agent' : 'Owner resumed the agent',
    detail: paused ? 'The kill switch is on. No agent payment can pass.' : 'Payments are allowed again within policy.',
    hash: result.hash,
    explorerUrl: result.explorerUrl,
  });
  await saveState(state);
  return result;
}

export async function setRecipient(state, recipientName, allowed) {
  const recipient = state.accounts[recipientName].publicKey;
  const result = await invoke(state, 'owner', 'set_recipient', [addr(recipient), bool(allowed)]);
  state.activity.push({
    id: randomUUID(),
    at: new Date().toISOString(),
    kind: 'policy',
    title: `${allowed ? 'Allowlisted' : 'Removed'} ${recipientName}`,
    detail: recipient,
    hash: result.hash,
    explorerUrl: result.explorerUrl,
  });
  await saveState(state);
  return result;
}
