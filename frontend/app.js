/**
 * No web3 library, on purpose.
 *
 * The server holds the Bebop key, owns the 1 RPS gate, and does every RPC read, so the
 * browser only needs EIP-1193 (window.ethereum) to sign and broadcast. /api/quote returns
 * ready-to-send calldata; nothing here builds a transaction.
 *
 * Quotes are fetched on click only. A Bebop quote is firm for ~60s and caching one to
 * re-evaluate later is toxic flow their docs explicitly ban, so there is no polling and no
 * socket — just a countdown that disables the button when the quote goes stale.
 */

const $ = (id) => document.getElementById(id);

let cfg = null;
let account = null;
let quote = null;
let expiryTimer = null;

// ---------------------------------------------------------------- formatting

const nf = (min, max) => new Intl.NumberFormat("en-US", { minimumFractionDigits: min, maximumFractionDigits: max });
const num = (v, dp = 4) => (v == null || Number.isNaN(v) ? "—" : nf(Math.min(dp, 2), dp).format(v));
const usd = (v) => (v == null ? "—" : nf(2, 2).format(v));
const pct = (v, dp = 2) => (v == null ? "—" : `${nf(dp, dp).format(v * 100)}%`);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");

/** Health-factor colour. Below ~1.15 a modest price move liquidates you. */
function hfClass(hf) {
  if (hf == null || hf === "Infinity") return "";
  const v = Number(hf);
  return v >= 1.5 ? "good" : v >= 1.15 ? "warn" : "bad";
}
const hfText = (hf) => (hf == null ? "—" : hf === "Infinity" ? "∞" : num(Number(hf), 3));

const kv = (k, v, cls = "") => `<div class="kv"><span class="k">${k}</span><span class="v ${cls}">${v}</span></div>`;

function msg(el, text, kind = "err") {
  el.innerHTML = text ? `<div class="msg ${kind}">${text}</div>` : "";
}

// ---------------------------------------------------------------- wallet

async function eth(method, params = []) {
  if (!window.ethereum) throw new Error("No injected wallet found. Install MetaMask or Rabby.");
  return window.ethereum.request({ method, params });
}

/**
 * Put the wallet on the network the server is serving, then prove it actually got there.
 *
 * Matching chainId is not sufficient on a fork. A wallet already has Base 8453 registered
 * against the *public* RPC, so wallet_switchEthereumChain succeeds while the wallet keeps
 * talking to mainnet — and you would then sign real transactions against a factory that
 * only exists on your fork. Comparing block heights is the only way to catch that.
 *
 * Every wallet action funnels through here, so there is no path that skips the check.
 */
async function ensureChain() {
  const want = cfg.wallet;
  if ((await eth("eth_chainId")) !== want.chainId) {
    try {
      await eth("wallet_switchEthereumChain", [{ chainId: want.chainId }]);
    } catch (e) {
      // 4902 = chain unknown to the wallet. Some wallets bury the code one level down.
      const code = e?.code ?? e?.data?.originalError?.code;
      if (code !== 4902) throw e;
      await eth("wallet_addEthereumChain", [want]);
    }
  }
  if (!cfg.isLocalFork) return;

  const walletHead = parseInt(await eth("eth_blockNumber"), 16);
  const serverHead = Number(cfg.blockNumber);
  if (Math.abs(walletHead - serverHead) > 50) {
    throw new Error(
      `Wallet is on ${want.chainName} but its RPC is at block ${walletHead}, while the fork is at ${serverHead}. ` +
        `It is pointed at real Base, not your anvil fork. In MetaMask: Networks → Base → edit, and select the ` +
        `RPC ${want.rpcUrls[0]} (add it if it isn't listed).`,
    );
  }
}

async function connect() {
  const [addr] = await eth("eth_requestAccounts");
  await ensureChain();
  await onAccount(addr);
}

async function onAccount(addr) {
  account = addr;
  $("connect").textContent = short(addr);
  $("faucet").hidden = !cfg.faucet;
  await Promise.all([loadBalances(), loadPositions()]);
}

/**
 * Read balances from the RPC the server uses, not from the wallet. MetaMask reports the
 * native balance from its own indexer on recognised chains, so on a fork it shows 0 ETH
 * however much the chain actually holds.
 */
async function loadBalances() {
  if (!account) return;
  const b = await (await fetch(`/api/balances?address=${account}`)).json();
  if (b.error) return;
  const badge = $("balanceBadge");
  badge.hidden = false;
  badge.textContent = `${num(Number(b.eth), 3)} ETH · ${nf(0, 0).format(Number(b.usdc))} USDC`;
  badge.className = `badge ${Number(b.eth) > 0.01 ? "ok" : "bad"}`;
}

async function runFaucet() {
  const btn = $("faucet");
  btn.disabled = true;
  btn.textContent = "Funding…";
  try {
    const res = await fetch("/api/faucet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: account }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    await loadBalances();
    msg($("formMsg"), `Funded: ${num(Number(body.eth), 3)} ETH, ${nf(0, 0).format(Number(body.usdc))} USDC. MetaMask may still show 0 ETH — it reads native balance from its own indexer, not your fork. The header badge is the real figure.`, "info");
  } catch (e) {
    msg($("formMsg"), e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Faucet";
  }
}

/** Send a tx and wait for the receipt. Polling beats a socket for a handful of txs. */
async function send(tx, label) {
  await ensureChain(); // the user can switch networks between quote and click
  const hash = await eth("eth_sendTransaction", [{ from: account, to: tx.to, data: tx.data }]);
  for (let i = 0; i < 120; i++) {
    const r = await eth("eth_getTransactionReceipt", [hash]);
    if (r) {
      if (BigInt(r.status) === 0n) throw new Error(`${label} reverted (${hash})`);
      return hash;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label} not mined within 120s (${hash})`);
}

// ---------------------------------------------------------------- config

async function loadConfig() {
  cfg = await (await fetch("/api/config")).json();

  $("chainBadge").textContent = cfg.blockNumber
    ? `${cfg.wallet.chainName} · block ${cfg.blockNumber}`
    : "RPC unreachable";
  $("chainBadge").className = `badge ${cfg.blockNumber ? "ok" : "bad"}`;

  $("bebopBadge").textContent = cfg.hasApiKey ? `bebop: ${cfg.bebopSource || "authed"}` : "bebop: no key";
  $("bebopBadge").className = `badge ${cfg.hasApiKey ? "ok" : "bad"}`;
  if (!cfg.hasApiKey) $("api").value = "jam";

  $("factoryBadge").textContent = cfg.factory ? `factory ${short(cfg.factory)}` : "no factory";
  $("factoryBadge").className = `badge ${cfg.factory ? "ok" : "bad"}`;

  $("market").innerHTML = cfg.markets
    .map((m) => `<option value="${m.name}">${m.name} — lltv ${m.lltv} · max ${num(m.maxLeverage, 2)}×</option>`)
    .join("");
  syncMarket();

  if (!cfg.factory) {
    msg($("formMsg"), "No PositionFactory deployed. Run <code>make anvil</code> then <code>make deploy-local</code>.", "info");
  }
}

/** Leverage ceiling is 1/(1-lltv); past it a position opens already liquidatable. */
function syncMarket() {
  const m = cfg.markets.find((x) => x.name === $("market").value);
  if (!m) return;
  const max = Math.floor((m.maxLeverage - 0.1) * 10) / 10;
  const lev = $("leverage");
  lev.max = String(max);
  if (Number(lev.value) > max) lev.value = String(max);
  $("levMax").textContent = `max ${num(m.maxLeverage, 2)}×`;
  $("equitySuffix").textContent = m.loan;
  $("equitySym").textContent = `— you supply ${m.loan}, long ${m.collateral}`;
  syncLev();
}
const syncLev = () => ($("levVal").textContent = Number($("leverage").value).toFixed(1));

// ---------------------------------------------------------------- quote

async function getQuote() {
  const btn = $("getQuote");
  msg($("formMsg"), "");
  if (!account) return msg($("formMsg"), "Connect a wallet first.");

  btn.disabled = true;
  btn.textContent = "Quoting…";
  clearInterval(expiryTimer);

  try {
    // Prompts the wallet to switch if needed, rather than failing later at send time.
    await ensureChain();
    const res = await fetch("/api/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        market: $("market").value,
        api: $("api").value,
        equity: $("equity").value,
        leverage: Number($("leverage").value),
        maxSlippage: Number($("slippage").value),
        minHealthFactor: Number($("minHf").value),
        owner: account,
        index: 0,
      }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || "quote failed");
    quote = body;
    renderQuote();
  } catch (e) {
    quote = null;
    $("quoteBody").innerHTML = `<div class="empty">No quote.</div>`;
    $("expiryBadge").hidden = true;
    msg($("formMsg"), e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Get quote";
  }
}

function renderQuote() {
  const { market: m, swap: s, health: h, position: p, tx } = quote;
  const drop = h.priceDropToLiquidation;

  // The contract asserts minHealthFactor as a postcondition, so a quote can price fine and
  // still revert on open. Say so here instead of letting the user find out by burning gas.
  // Closed form for the ceiling: HF = L*lltv/(L-1) >= minHf  =>  L <= minHf/(minHf - lltv).
  const willRevert = h.postHf != null && h.postHf < h.minHf;
  const levCeiling = h.minHf > m.lltv ? h.minHf / (h.minHf - m.lltv) : m.maxLeverage;

  $("quoteBody").innerHTML = `
    <div class="body">
      <div class="hero">
        <span class="big">${num(s.sell, 2)}</span><span class="mono-dim">${m.loanSymbol}</span>
        <span class="arrow">→</span>
        <span class="big">${num(s.minOut, 6)}</span><span class="mono-dim">${m.collateralSymbol}</span>
      </div>

      <div class="grid">
        <div>
          <div class="sub">Execution</div>
          ${kv("Price", `${usd(s.executionPrice)} ${m.loanSymbol}`)}
          ${kv("Oracle price", `${usd(m.oraclePrice)} ${m.loanSymbol}`)}
          ${kv("vs oracle", pct(s.executionPrice / m.oraclePrice - 1, 3), s.executionPrice > m.oraclePrice ? "warn" : "good")}
          ${kv("Price impact", s.priceImpact == null ? "—" : pct(s.priceImpact, 4))}
          ${kv("Slippage room", s.slippageRoom === 0 ? '<span class="good">0% (firm)</span>' : pct(s.slippageRoom / 100, 3))}
          ${kv("Expected out", `${num(s.expected, 6)} ${m.collateralSymbol}`)}
          ${kv("Guaranteed out", `${num(s.minOut, 6)} ${m.collateralSymbol}`)}
        </div>

        <div>
          <div class="sub">Health</div>
          ${kv("Health factor", `<span class="${hfClass(h.preHf)}">${hfText(h.preHf)}</span><span class="arrow">→</span><span class="${hfClass(h.postHf)}">${hfText(h.postHf)}</span>`)}
          ${kv("Min accepted", num(h.minHf, 2), willRevert ? "bad" : "")}
          ${kv("Leverage ceiling", `${num(levCeiling, 2)}×`, willRevert ? "bad" : "")}
          ${kv("LLTV", pct(m.lltv, 0))}
          ${kv("Liquidation price", `${usd(h.liquidationPrice)} ${m.loanSymbol}`)}
          ${kv("Buffer to liq.", drop == null ? "—" : pct(drop, 1), drop != null && drop < 0.15 ? "bad" : drop != null && drop < 0.3 ? "warn" : "good")}
        </div>

        <div>
          <div class="sub">Position after</div>
          ${kv("Collateral", `${num(h.postCollateral, 6)} ${m.collateralSymbol}`)}
          ${kv("Debt", `${usd(h.postDebt)} ${m.loanSymbol}`)}
          ${kv("Exposure", `${usd(h.exposure)} ${m.loanSymbol}`)}
          ${kv("Equity added", `${usd(h.equityAdded)} ${m.loanSymbol}`)}
          ${kv("Total equity", `${usd(h.postEquity)} ${m.loanSymbol}`)}
          ${kv("Leverage", h.postLeverage == null ? "—" : `${num(h.postLeverage, 2)}×`)}
        </div>

        <div>
          <div class="sub">Market</div>
          ${kv("Borrow APY", pct(m.borrowApy), m.borrowApy > 0.15 ? "warn" : "")}
          ${kv("Supply APY", pct(m.supplyApy))}
          ${kv("Utilisation", pct(m.utilization, 1))}
          ${kv("Free liquidity", `${usd(m.liquidity)} ${m.loanSymbol}`)}
          ${kv("Max leverage", `${num(m.maxLeverage, 2)}×`)}
        </div>
      </div>

      <div class="sub">Routing</div>
      ${kv("Position", `<code class="mono-dim">${p.address}</code>`)}
      ${kv("Venue", `<code class="mono-dim">${s.venue}</code>`)}
      ${kv("Approval target", `<code class="mono-dim">${s.approvalTarget}</code>`)}
      ${kv("Quote id", `<code class="mono-dim">${s.quoteId}</code>`)}

      ${s.warnings?.length ? `<div class="msg err" style="margin-top:.9rem">${s.warnings.map((w) => w.message).join("<br>")}</div>` : ""}

      <div class="actions">
        <div id="txMsg">${
          willRevert
            ? `<div class="msg err">Post-open health factor ${num(h.postHf, 3)} is below your minimum ${num(h.minHf, 2)}. The contract asserts this and would revert. Drop to ${num(Math.floor(levCeiling * 10) / 10, 1)}× or lower, or reduce the minimum health factor.</div>`
            : ""
        }</div>
        ${tx.approve ? `<button class="ghost" id="approveBtn">Approve ${num(h.equity, 2)} ${m.loanSymbol}</button>` : ""}
        <button id="openBtn"${willRevert ? " disabled" : ""}>${
          willRevert
            ? "Health factor too low"
            : `${h.preDebt > 0 ? "Add to" : "Open"} position${h.postLeverage ? ` — ${num(h.postLeverage, 1)}× after` : ""}`
        }</button>
      </div>
    </div>`;

  if (tx.approve) $("approveBtn").onclick = () => runTx(tx.approve, "Approval", false);
  if (!willRevert) $("openBtn").onclick = () => runTx(tx.open, "Open", true);

  startCountdown();
}

/** A quote is dead at `expiry`; the contract also carries it as `deadline`. */
function startCountdown() {
  const badge = $("expiryBadge");
  badge.hidden = false;
  const tick = () => {
    const left = quote.swap.expiry - Math.floor(Date.now() / 1000);
    if (left <= 0) {
      clearInterval(expiryTimer);
      badge.textContent = "expired — re-quote";
      badge.className = "badge bad";
      const b = $("openBtn");
      if (b) { b.disabled = true; b.textContent = "Quote expired"; }
      return;
    }
    badge.textContent = `expires in ${left}s`;
    badge.className = `badge ${left < 15 ? "bad" : "ok"}`;
  };
  tick();
  expiryTimer = setInterval(tick, 1000);
}

async function runTx(tx, label, isOpen) {
  const out = $("txMsg");
  const btn = isOpen ? $("openBtn") : $("approveBtn");
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = `${label}…`;
  try {
    const hash = await send(tx, label);
    msg(out, `${label} confirmed: <code>${hash}</code>`, "info");
    if (isOpen) {
      clearInterval(expiryTimer);
      $("expiryBadge").hidden = true;
      await Promise.all([loadPositions(), loadBalances()]);
    } else {
      btn.remove();
    }
  } catch (e) {
    msg(out, e.message);
    btn.disabled = false;
    btn.textContent = original;
  }
}

// ---------------------------------------------------------------- positions

async function loadPositions() {
  const el = $("positionsBody");
  if (!account) return (el.innerHTML = `<div class="empty">Connect a wallet to load positions.</div>`);
  el.innerHTML = `<div class="empty">Loading…</div>`;

  try {
    const res = await fetch(`/api/positions?owner=${account}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);

    if (!body.positions.length) {
      el.innerHTML = `<div class="empty">No open positions.<br><span class="mono-dim">Positions live at clone addresses owned by you, not at your wallet — Morpho's UI won't show them.</span></div>`;
      return;
    }

    el.innerHTML = `<table>
      <thead><tr>
        <th>Market</th><th>Collateral</th><th>Debt</th><th>Exposure</th>
        <th>Leverage</th><th>LTV</th><th>Health</th><th>Liq. price</th><th></th>
      </tr></thead>
      <tbody>${body.positions
        .map(
          (p, i) => `<tr>
          <td>${p.market}<div class="mono-dim">#${p.index} ${short(p.address)}</div></td>
          <td>${num(p.collateral, 6)}<div class="mono-dim">${p.collateralSymbol}</div></td>
          <td>${usd(p.debt)}<div class="mono-dim">${p.loanSymbol}</div></td>
          <td>${usd(p.exposure)}<div class="mono-dim">eq ${usd(p.equity)}</div></td>
          <td>${p.leverage == null ? "—" : num(p.leverage, 2) + "×"}</td>
          <td>${pct(p.ltv, 1)}<div class="mono-dim">of ${pct(p.lltv, 0)}</div></td>
          <td class="${hfClass(p.healthFactor)}">${hfText(p.healthFactor)}</td>
          <td>${usd(p.liquidationPrice)}<div class="mono-dim">now ${usd(p.oraclePrice)}</div></td>
          <td><button class="small ghost" data-verify="${i}">verify</button></td>
        </tr>
        <tr id="verify-${i}" hidden><td colspan="9">
          <div class="verify">
            <p>Read this position straight off the chain. Every number above comes from these calls.</p>
            <div class="kv"><span class="k">position clone</span><span class="v"><code>${p.address}</code></span></div>
            ${p.verify.map((v) => `<label>${v.label}</label><pre>${v.cmd}</pre>`).join("")}
          </div>
        </td></tr>`,
        )
        .join("")}</tbody></table>`;

    // One delegated handler beats a listener per row.
    el.querySelectorAll("[data-verify]").forEach((b) => {
      b.onclick = () => {
        const row = $(`verify-${b.dataset.verify}`);
        row.hidden = !row.hidden;
        b.textContent = row.hidden ? "verify" : "hide";
      };
    });
  } catch (e) {
    el.innerHTML = `<div class="body"><div class="msg err">${e.message}</div></div>`;
  }
}

// ---------------------------------------------------------------- wiring

const guard = (fn) => async () => {
  try {
    await fn();
  } catch (e) {
    msg($("formMsg"), e.message);
  }
};

$("connect").onclick = guard(connect);
$("faucet").onclick = runFaucet;
$("getQuote").onclick = getQuote;
$("refreshPos").onclick = loadPositions;
$("market").onchange = syncMarket;
$("leverage").oninput = syncLev;

window.ethereum?.on?.("accountsChanged", () => location.reload());
window.ethereum?.on?.("chainChanged", () => location.reload());

await loadConfig();
// Reconnect silently if the wallet is already authorised for this origin.
if (window.ethereum) {
  const [addr] = await eth("eth_accounts");
  if (addr) await onAccount(addr); // already authorised for this origin

}
