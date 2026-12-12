import { bootstrap, publicSummary, runPayment } from '../src/stellar.mjs';

const force = process.argv.includes('--fresh');
const state = await bootstrap({ force, onProgress: (message) => console.log(`[orbitguard] ${message}`) });
const attempts = [
  { recipientName: 'provider', amountXlm: '1.25', purpose: 'Research agent buys a verified market-data snapshot' },
  { recipientName: 'provider', amountXlm: '8', purpose: 'Agent tries to buy an oversized premium dataset' },
  { recipientName: 'stranger', amountXlm: '1', purpose: 'Agent is prompted to pay an unknown vendor' },
];
const results = [];
for (const attempt of attempts) {
  const result = await runPayment(state, attempt);
  results.push({
    purpose: attempt.purpose,
    approved: result.approved,
    reason: result.reason,
    txHash: result.payment?.hash || null,
    explorerUrl: result.payment?.explorerUrl || null,
    receipt: result.payment?.value || null,
  });
}
console.log(JSON.stringify({ summary: await publicSummary(state), results }, null, 2));
