const $ = (id) => document.getElementById(id);
let summary = null;
let busy = false;

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 4200);
}
function setBusy(value) {
  busy = value;
  document.querySelectorAll('button').forEach((button) => { button.disabled = value; });
}
function short(value) { return value ? `${value.slice(0, 8)}…${value.slice(-6)}` : '—'; }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
}
function render(data) {
  summary = data;
  $('status').textContent = 'Live on Stellar testnet';
  $('vault').textContent = data.balances.vaultXlm;
  $('perCap').textContent = data.policy.perPaymentCapXlm;
  $('remaining').textContent = data.policy.remainingInPeriodXlm;
  $('period').textContent = `of ${data.policy.periodCapXlm} XLM / ${Math.round(data.policy.periodSeconds / 3600)}h`;
  $('payments').textContent = data.policy.paymentCount;
  $('totalSpent').textContent = `total spent ${data.policy.totalSpentXlm} XLM`;
  $('perInput').value = data.policy.perPaymentCapXlm;
  $('periodInput').value = data.policy.periodCapXlm;
  $('periodSeconds').value = data.policy.periodSeconds;
  const badge = $('pausedBadge');
  badge.textContent = data.policy.paused ? 'PAUSED' : 'ACTIVE';
  badge.classList.toggle('paused', data.policy.paused);
  $('togglePause').textContent = data.policy.paused ? 'Resume agent' : 'Pause agent';
  $('contract').innerHTML = `<a href="${data.contractExplorerUrl}" target="_blank" rel="noreferrer">${short(data.contractId)}</a>`;
  $('owner').textContent = short(data.accounts.owner);
  $('agent').textContent = short(data.accounts.agent);
  $('provider').textContent = `${short(data.accounts.provider)} · ${data.balances.providerXlm ?? '—'} XLM`;
  $('activity').innerHTML = data.activity.length ? data.activity.map((item) => `
    <div class="event">
      <div class="event-top"><span class="kind ${escapeHtml(item.kind)}">${escapeHtml(item.kind)}</span><time>${new Date(item.at).toLocaleTimeString()}</time></div>
      <b>${escapeHtml(item.title)}</b>
      <p>${escapeHtml(item.detail)}</p>
      ${item.explorerUrl ? `<a href="${item.explorerUrl}" target="_blank" rel="noreferrer">View transaction ↗</a>` : ''}
      ${item.purposeHash ? `<p>Purpose hash: ${escapeHtml(item.purposeHash.slice(0, 16))}…</p>` : ''}
    </div>`).join('') : '<p class="empty">No activity yet.</p>';
}
async function api(path, options = {}) {
  const response = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}
async function load() {
  try {
    const status = await api('/api/status');
    $('status').textContent = status.message;
    render(await api('/api/state'));
  } catch (error) {
    $('status').textContent = error.message;
    setTimeout(load, 3000);
  }
}
async function act(path, body, success) {
  if (busy) return;
  setBusy(true);
  try {
    const data = await api(path, { method: 'POST', body: JSON.stringify(body || {}) });
    render(data.summary);
    toast(typeof success === 'function' ? success(data) : success);
  } catch (error) {
    toast(error.message);
  } finally { setBusy(false); }
}
document.querySelectorAll('[data-scenario]').forEach((button) => {
  button.addEventListener('click', () => act(`/api/scenario/${button.dataset.scenario}`, {}, (data) =>
    data.result.approved ? 'Payment approved and settled on testnet.' : `Blocked: ${data.result.reason}`));
});
$('savePolicy').addEventListener('click', () => act('/api/policy', {
  perPaymentCapXlm: $('perInput').value,
  periodCapXlm: $('periodInput').value,
  periodSeconds: Number($('periodSeconds').value),
  expiresAt: Math.floor(Date.now() / 1000) + 30 * 86400,
}, 'New mandate issued on-chain.'));
$('togglePause').addEventListener('click', () => act('/api/pause', { paused: !summary?.policy.paused }, 'Kill switch updated.'));
$('refresh').addEventListener('click', load);
load();
