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
/** Sent with every request. The server keeps no notion of a "current" network. */
let net = localStorage.getItem("network") === "fork" ? "fork" : "mainnet";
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
  const want = active().wallet;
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
  if (net !== "fork") return;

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
  /* faucet visibility is owned by renderNetwork */
  await Promise.all([loadBalances(), loadPositions()]);
}

/**
 * Read balances from the RPC the server uses, not from the wallet. MetaMask reports the
 * native balance from its own indexer on recognised chains, so on a fork it shows 0 ETH
 * however much the chain actually holds.
 */
async function loadBalances() {
  if (!account) return;
  const b = await (await fetch(`/api/balances?address=${account}&network=${net}`)).json();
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
  // Forward the gas fields the server computed. MetaMask prices chain 8453 with its own
  // gas API, which knows real Base and not the fork, and shows "Network fee: Unavailable"
  // if left to estimate.
  const hash = await eth("eth_sendTransaction", [
    { from: account, to: tx.to, data: tx.data, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas },
  ]);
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

const active = () => cfg.networks[net];

async function loadConfig() {
  cfg = await (await fetch("/api/config")).json();

  $("bebopBadge").textContent = cfg.hasApiKey ? `bebop: ${cfg.bebopSource || "authed"}` : "bebop: no key";
  $("bebopBadge").className = `badge ${cfg.hasApiKey ? "ok" : "bad"}`;
  if (!cfg.hasApiKey) $("api").value = "jam";

  $("market").innerHTML = cfg.markets
    .map((m) => `<option value="${m.name}">${m.name} — lltv ${m.lltv} · max ${num(m.maxLeverage, 2)}×</option>`)
    .join("");
  syncMarket();
  renderNetwork();
}

/** Everything that differs between the two chains lives here. */
function renderNetwork() {
  const n = active();

  document.querySelectorAll("#networkSwitch button").forEach((b) => {
    b.classList.toggle("on", b.dataset.net === net);
  });

  $("chainBadge").textContent = n.live
    ? `${n.label} · block ${n.blockNumber}`
    : net === "fork"
      ? "fork stopped"
      : "RPC unreachable";
  $("chainBadge").className = `badge ${n.live ? "ok" : "bad"}`;

  $("factoryBadge").textContent = n.factory ? `factory ${short(n.factory)}` : "no factory";
  $("factoryBadge").className = `badge ${n.factory ? "ok" : "bad"}`;
  $("factoryBadge").title = n.factory ?? "";

  // Greyed rather than hidden: on mainnet the absence of a faucet is the point.
  const f = $("faucet");
  f.hidden = false;
  f.disabled = !n.faucet;
  f.title = n.faucet ? "Top up ETH + USDC on the fork" : "No faucet on mainnet — this is real money";

  document.body.classList.toggle("is-fork", net === "fork");
}

async function switchNetwork(target) {
  if (target === net) return;
  const buttons = [...document.querySelectorAll("#networkSwitch button")];
  buttons.forEach((b) => (b.disabled = true));
  msg($("formMsg"), "");

  // Clear anything belonging to the chain we are leaving.
  quote = null;
  clearInterval(expiryTimer);
  $("expiryBadge").hidden = true;
  $("quoteBody").innerHTML = `<div class="empty">Switching network…</div>`;

  try {
    // Starting the fork also deploys its factory; stopping it frees the port and the RAM.
    const action = target === "fork" ? "start" : "stop";
    $("chainBadge").textContent = action === "start" ? "starting anvil…" : "stopping anvil…";
    $("chainBadge").className = "badge";
    const res = await fetch("/api/fork", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);

    net = target;
    localStorage.setItem("network", net);
    await loadConfig();
    if (account) {
      await ensureChain();
      await Promise.all([loadBalances(), loadPositions()]);
    }
    $("quoteBody").innerHTML = `<div class="empty">Set your parameters and get a quote.<br>Nothing is fetched until you click.</div>`;
  } catch (e) {
    await loadConfig();
    msg($("formMsg"), e.message);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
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

const openQuote = () =>
  getQuote($("getQuote"), {
    market: $("market").value,
    api: $("api").value,
    equity: $("equity").value,
    leverage: Number($("leverage").value),
    minHealthFactor: Number($("minHf").value),
    maxSlippage: Number($("slippage").value),
    index: 0,
  });

/** One request path for every mode; the server decides what the action is. */
async function getQuote(btn, body) {
  msg($("formMsg"), "");
  if (!account) return msg($("formMsg"), "Connect a wallet first.");

  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Quoting…";
  clearInterval(expiryTimer);

  try {
    // Prompts the wallet to switch if needed, rather than failing later at send time.
    await ensureChain();
    const res = await fetch("/api/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ network: net, api: $("api").value, owner: account, ...body }),
    });
    const parsed = await res.json();
    if (!res.ok) throw new Error(parsed.error || "quote failed");
    quote = parsed;
    renderQuote();
    $("quoteBody").scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (e) {
    quote = null;
    $("quoteBody").innerHTML = `<div class="empty">No quote.</div>`;
    $("expiryBadge").hidden = true;
    msg($("formMsg"), e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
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

  // Unwinding sells collateral back into the debt token, so the whole panel flips.
  const unwind = quote.mode !== "open";
  const sellSym = unwind ? m.collateralSymbol : m.loanSymbol;
  const buySym = unwind ? m.loanSymbol : m.collateralSymbol;
  const sellDp = unwind ? 6 : 2;
  const buyDp = unwind ? 2 : 6;
  // Execution price is always quoted as loan-per-collateral so it compares to the oracle.
  const execPrice = unwind ? (s.minOut === 0 ? 0 : s.minOut / s.sell) : s.executionPrice;

  $("quoteBody").innerHTML = `
    <div class="body">
      <div class="hero">
        <span class="big">${num(s.sell, sellDp)}</span><span class="mono-dim">${sellSym}</span>
        <span class="arrow">→</span>
        <span class="big">${num(s.minOut, buyDp)}</span><span class="mono-dim">${buySym}</span>
      </div>

      <div class="grid">
        <div>
          <div class="sub">Execution</div>
          ${kv("Price", `${usd(execPrice)} ${m.loanSymbol}`)}
          ${kv("Oracle price", `${usd(m.oraclePrice)} ${m.loanSymbol}`)}
          ${kv("vs oracle", pct(execPrice / m.oraclePrice - 1, 3), (unwind ? execPrice < m.oraclePrice : execPrice > m.oraclePrice) ? "warn" : "good")}
          ${kv("Price impact", s.priceImpact == null ? "—" : pct(s.priceImpact, 4))}
          ${kv("Slippage room", s.slippageRoom === 0 ? '<span class="good">0% (firm)</span>' : pct(s.slippageRoom / 100, 3))}
          ${kv("Expected out", `${num(s.expected, buyDp)} ${buySym}`)}
          ${kv("Guaranteed out", `${num(s.minOut, buyDp)} ${buySym}`)}
        </div>

        <div>
          <div class="sub">Health</div>
          ${kv("Health factor", `<span class="${hfClass(h.preHf)}">${hfText(h.preHf)}</span><span class="arrow">→</span><span class="${hfClass(h.postHf)}">${hfText(h.postHf)}</span>`)}
          ${unwind ? "" : kv("Min accepted", num(h.minHf, 2), willRevert ? "bad" : "")}
          ${unwind ? "" : kv("Leverage ceiling", `${num(levCeiling, 2)}×`, willRevert ? "bad" : "")}
          ${kv("LLTV", pct(m.lltv, 0))}
          ${kv("Liquidation price", `${usd(h.liquidationPrice)} ${m.loanSymbol}`)}
          ${kv("Buffer to liq.", drop == null ? "—" : pct(drop, 1), drop != null && drop < 0.15 ? "bad" : drop != null && drop < 0.3 ? "warn" : "good")}
        </div>

        <div>
          <div class="sub">Position after</div>
          ${kv("Collateral", `${num(h.preCollateral, 6)}<span class="arrow">→</span>${num(h.postCollateral, 6)}`)}
          ${kv("Debt", `${usd(h.preDebt)}<span class="arrow">→</span>${usd(h.postDebt)}`)}
          ${kv("Exposure", `${usd(h.exposure)} ${m.loanSymbol}`)}
          ${unwind
            ? kv("Paid out to you", `${usd(h.returned)} ${m.loanSymbol}`, "good")
            : kv("Equity added", `${usd(h.equityAdded)} ${m.loanSymbol}`)}
          ${kv("Total equity", `${usd(h.postEquity)} ${m.loanSymbol}`)}
          ${kv("Leverage", h.postLeverage == null ? "closed" : `${num(h.postLeverage, 2)}×`)}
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
        ${tx.approve ? `<button class="ghost" id="approveBtn">Approve ${num(h.equityAdded, 2)} ${m.loanSymbol}</button>` : ""}
        <button id="openBtn"${willRevert ? " disabled" : ""}>${
          willRevert
            ? "Health factor too low"
            : quote.mode === "close-full"
              ? `Close position — receive ${usd(h.returned)} ${m.loanSymbol}`
              : quote.mode === "close"
                ? `Close part — receive ${usd(h.returned)} ${m.loanSymbol}`
                : quote.mode === "deleverage"
                  ? `Deleverage to ${num(h.postLeverage, 2)}×`
                  : `${h.preDebt > 0 ? "Add to" : "Open"} position${h.postLeverage ? ` — ${num(h.postLeverage, 1)}× after` : ""}`
        }</button>
      </div>
    </div>`;

  if (tx.approve) $("approveBtn").onclick = () => runTx(tx.approve, "Approval", false);
  if (!willRevert) $("openBtn").onclick = () => runTx(tx.execute, "Open", true);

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
    const res = await fetch(`/api/positions?owner=${account}&network=${net}`);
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
          <td class="nowrap">
            <button class="small" data-manage="${i}">manage</button>
            <button class="small ghost" data-verify="${i}">verify</button>
          </td>
        </tr>
        <tr id="manage-${i}" hidden><td colspan="9">
          <div class="manage">
            <div class="field">
              <label for="cmode-${i}">Action</label>
              <select id="cmode-${i}">
                <option value="close">Close — take part of the position off, get equity back</option>
                <option value="deleverage">Deleverage — repay debt, keep equity in</option>
              </select>
            </div>
            <div class="field">
              <div class="lev-head">
                <label for="cfrac-${i}" style="margin:0"><span id="cfracLabel-${i}">Close</span></label>
                <b><span id="cfracVal-${i}">100</span>%</b>
              </div>
              <input type="range" id="cfrac-${i}" min="5" max="100" step="5" value="100">
            </div>
            <button data-quote-close="${i}">Quote</button>
          </div>
        </td></tr>
        <tr id="verify-${i}" hidden><td colspan="9">
          <div class="verify">
            <p>Read this position straight off the chain. Every number above comes from these calls.</p>
            <div class="kv"><span class="k">position clone</span><span class="v"><code>${p.address}</code></span></div>
            ${p.verify.map((v) => `<label>${v.label}</label><pre>${v.cmd}</pre>`).join("")}
          </div>
        </td></tr>`,
        )
        .join("")}</tbody></table>`;

    // Delegated handlers beat a listener per row.
    const toggle = (btn, prefix, key, open, shut) => {
      const row = $(`${prefix}-${btn.dataset[key]}`);
      row.hidden = !row.hidden;
      btn.textContent = row.hidden ? shut : open;
    };
    el.querySelectorAll("[data-verify]").forEach((b) => {
      b.onclick = () => toggle(b, "verify", "verify", "hide", "verify");
    });
    el.querySelectorAll("[data-manage]").forEach((b) => {
      b.onclick = () => toggle(b, "manage", "manage", "close", "manage");
    });

    body.positions.forEach((p, i) => {
      const frac = $(`cfrac-${i}`);
      const mode = $(`cmode-${i}`);
      const sync = () => {
        $(`cfracVal-${i}`).textContent = frac.value;
        $(`cfracLabel-${i}`).textContent = mode.value === "close" ? "Close" : "Repay debt";
      };
      frac.oninput = sync;
      mode.onchange = sync;
      sync();
    });
    el.querySelectorAll("[data-quote-close]").forEach((b) => {
      const i = b.dataset.quoteClose;
      const p = body.positions[i];
      b.onclick = () =>
        getQuote(b, {
          mode: $(`cmode-${i}`).value,
          market: p.market,
          index: p.index,
          fraction: Number($(`cfrac-${i}`).value) / 100,
          maxSlippage: Number($("slippage").value),
          minHealthFactor: Number($("minHf").value),
          equity: "0",
          leverage: 0,
        });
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
document.querySelectorAll("#networkSwitch button").forEach((b) => {
  b.onclick = () => switchNetwork(b.dataset.net);
});
$("getQuote").onclick = openQuote;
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
