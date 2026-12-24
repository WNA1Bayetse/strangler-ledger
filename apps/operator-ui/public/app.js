// StranglerLedger Operator Control Plane UI (zero inline scripts; strict CSP)

let accessToken = null;
let latestOverview = null;

function el(tag, attrs = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "disabled") node.disabled = Boolean(v);
    else node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = String(text);
  return node;
}

function showToast(msg, isError = false) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.style.borderColor = isError ? "#ef4444" : "#38bdf8";
  t.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add("hidden"), 4500);
}

function fmtMoney(minorStr, currency) {
  const neg = String(minorStr).startsWith("-");
  const clean = neg ? String(minorStr).slice(1) : String(minorStr);
  const val = BigInt(clean || "0");
  const whole = (val / 100n).toLocaleString("en-US");
  const frac = (val % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}${currency} ${whole}.${frac}`;
}

function randomIdemKey() {
  return `ui-idem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function ensureToken() {
  if (accessToken) return accessToken;
  const res = await fetch("/api/v1/auth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sub: "operator@acme.test",
      tenantId: "tenant_acme",
      role: "platform_admin",
    }),
  });
  if (!res.ok) throw new Error("Failed to acquire short-lived sandbox JWT");
  const data = await res.json();
  accessToken = data.token;
  return accessToken;
}

async function api(path, options = {}) {
  const token = await ensureToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };
  let res = await fetch(path, { ...options, headers });
  if (res.status === 401) {
    accessToken = null;
    const fresh = await ensureToken();
    headers.Authorization = `Bearer ${fresh}`;
    res = await fetch(path, { ...options, headers });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }
  return { data, headers: res.headers };
}

function pillClassForStatus(status) {
  if (["SETTLED", "PUBLISHED", "APPROVED", "MATCHED", "ADJUSTMENT_POSTED"].includes(status)) return "pill pill-ok";
  if (["COMPLIANCE_HELD", "OPEN", "PENDING_RAIL", "SUBMITTED", "LEASED"].includes(status)) return "pill pill-warn";
  if (["FAILED", "REVERSED", "REJECTED", "DEAD_LETTER", "TIMEOUT_UNKNOWN", "CRITICAL", "HIGH"].includes(status)) return "pill pill-danger";
  return "pill pill-info";
}

function renderOverview(data) {
  latestOverview = data;

  const tbBalanced = data.trialBalance.every((r) => r.isBalanced);
  const tbPill = document.getElementById("pill-trial-balance");
  tbPill.textContent = tbBalanced ? "Trial Balance: BALANCED (Δ=0)" : "Trial Balance: DRIFT!";
  tbPill.className = tbBalanced ? "pill pill-ok" : "pill pill-danger";

  const auditPill = document.getElementById("pill-audit-chain");
  auditPill.textContent = data.auditVerification.valid
    ? `Audit Chain: VALID (${data.auditVerification.checkedCount})`
    : "Audit Chain: BROKEN!";
  auditPill.className = data.auditVerification.valid ? "pill pill-ok" : "pill pill-danger";

  document.getElementById("pill-routing").textContent = `Rail: ${data.routingConfig.mode}`;

  document.getElementById("kpi-tb").textContent = tbBalanced ? "BALANCED" : "IMBALANCED";
  document.getElementById("kpi-holds").textContent = String(
    data.holds.filter((h) => h.status === "OPEN").length,
  );
  document.getElementById("kpi-exceptions").textContent = String(
    data.exceptions.filter((e) => e.status === "OPEN").length,
  );
  document.getElementById("kpi-audit").textContent = String(data.auditVerification.checkedCount);

  // Accounts table
  const acctTbody = document.getElementById("accounts-tbody");
  acctTbody.innerHTML = "";
  for (const row of data.accounts) {
    const tr = document.createElement("tr");
    tr.append(
      el("td", { class: "mono" }, row.account.code),
      el("td", {}, row.account.name),
      el("td", {}, row.account.accountType),
      el("td", {}, row.account.currency),
      el("td", { class: "num mono" }, fmtMoney(row.balance.totalDebitsMinor, row.balance.currency)),
      el("td", { class: "num mono" }, fmtMoney(row.balance.totalCreditsMinor, row.balance.currency)),
      el("td", { class: "num mono" }, row.balance.formatted),
      el("td", { class: "num" }, String(row.balance.postingCount)),
    );
    acctTbody.appendChild(tr);
  }

  // Transfer dropdowns
  const srcSel = document.getElementById("txf-source");
  const dstSel = document.getElementById("txf-dest");
  if (srcSel.options.length === 0) {
    for (const row of data.accounts) {
      if (row.account.code.includes("CLEARING") || row.account.code.includes("FEE")) continue;
      srcSel.appendChild(el("option", { value: row.account.id }, `${row.account.code} (${row.balance.formatted})`));
      dstSel.appendChild(el("option", { value: row.account.id }, `${row.account.code} (${row.balance.formatted})`));
    }
    const merchantOpt = [...srcSel.options].find((o) => o.textContent.includes("MERCHANT"));
    const vendorOpt = [...dstSel.options].find((o) => o.textContent.includes("VENDOR"));
    if (merchantOpt) srcSel.value = merchantOpt.value;
    if (vendorOpt) dstSel.value = vendorOpt.value;
  }

  // Outbox table
  const outboxTbody = document.getElementById("outbox-tbody");
  outboxTbody.innerHTML = "";
  for (const evt of data.outboxEvents) {
    const tr = document.createElement("tr");
    const statusTd = document.createElement("td");
    statusTd.appendChild(el("span", { class: pillClassForStatus(evt.status) }, evt.status));
    tr.append(
      el("td", { class: "mono" }, evt.id.slice(0, 14)),
      el("td", {}, evt.eventType),
      el("td", { class: "mono" }, evt.aggregateId.slice(0, 14)),
      statusTd,
      el("td", { class: "num" }, `${evt.attempts}/${evt.maxAttempts}`),
      el("td", { class: "mono" }, evt.createdAt.slice(0, 19).replace("T", " ")),
    );
    outboxTbody.appendChild(tr);
  }

  // Transfers table
  const txfTbody = document.getElementById("transfers-tbody");
  txfTbody.innerHTML = "";
  for (const t of data.transfers) {
    const tr = document.createElement("tr");
    const statusTd = document.createElement("td");
    statusTd.appendChild(el("span", { class: pillClassForStatus(t.status) }, t.status));
    const actionTd = document.createElement("td");
    if (t.status === "SUBMITTED" || t.status === "TIMEOUT_UNKNOWN") {
      const btn = el("button", { class: "btn btn-ok btn-sm" }, "Settle");
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/v1/transfers/${t.id}/settle`, { method: "POST" });
          showToast(`Transfer ${t.id.slice(0, 10)} settled`);
          await refreshAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actionTd.appendChild(btn);
    } else {
      actionTd.textContent = "—";
    }
    tr.append(
      el("td", { class: "mono" }, t.id.slice(0, 14)),
      el("td", {}, t.selectedRail),
      el("td", {}, t.railMode),
      el("td", { class: "mono" }, t.railReference || "pending"),
      el("td", { class: "num mono" }, fmtMoney(t.amountMinor, t.currency)),
      statusTd,
      actionTd,
    );
    txfTbody.appendChild(tr);
  }

  // Recon exceptions table
  const excTbody = document.getElementById("exceptions-tbody");
  excTbody.innerHTML = "";
  for (const e of data.exceptions) {
    const tr = document.createElement("tr");
    const sevTd = document.createElement("td");
    sevTd.appendChild(el("span", { class: pillClassForStatus(e.severity) }, e.severity));
    const statusTd = document.createElement("td");
    statusTd.appendChild(el("span", { class: pillClassForStatus(e.status) }, e.status));
    const actionTd = document.createElement("td");
    if (e.status === "OPEN") {
      const ackBtn = el("button", { class: "btn btn-secondary btn-sm" }, "Acknowledge");
      ackBtn.addEventListener("click", async () => {
        try {
          await api(`/api/v1/reconciliation/exceptions/${e.id}/resolve`, {
            method: "POST",
            body: JSON.stringify({ status: "ACKNOWLEDGED", note: "Acknowledged by treasury ops" }),
          });
          showToast(`Exception ${e.id.slice(0, 10)} acknowledged`);
          await refreshAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actionTd.appendChild(ackBtn);
    } else {
      actionTd.textContent = e.resolvedBy || "—";
    }
    const expAct = `${e.expectedAmountMinor ?? "—"} / ${e.actualAmountMinor ?? "—"}`;
    tr.append(
      el("td", { class: "mono" }, e.id.slice(0, 12)),
      el("td", {}, e.classification),
      sevTd,
      el("td", { class: "mono" }, e.externalRef || "—"),
      el("td", { class: "mono" }, expAct),
      el("td", {}, e.details),
      statusTd,
      actionTd,
    );
    excTbody.appendChild(tr);
  }

  // Compliance holds table
  const holdsTbody = document.getElementById("holds-tbody");
  holdsTbody.innerHTML = "";
  for (const h of data.holds) {
    const tr = document.createElement("tr");
    const statusTd = document.createElement("td");
    statusTd.appendChild(el("span", { class: pillClassForStatus(h.status) }, h.status));
    const decTd = document.createElement("td");
    if (h.status === "OPEN") {
      const approve = el("button", { class: "btn btn-ok btn-sm" }, "Approve");
      const reject = el("button", { class: "btn btn-danger btn-sm" }, "Reject");
      approve.addEventListener("click", () => decideHold(h.id, "APPROVED"));
      reject.addEventListener("click", () => decideHold(h.id, "REJECTED"));
      decTd.append(approve, document.createTextNode(" "), reject);
    } else {
      decTd.textContent = h.decidedBy || "—";
    }
    tr.append(
      el("td", { class: "mono" }, h.id.slice(0, 12)),
      el("td", { class: "mono" }, h.transferId.slice(0, 12)),
      el("td", {}, h.ruleCode),
      el("td", { class: "num" }, String(h.riskScore)),
      el("td", {}, h.reason),
      statusTd,
      decTd,
    );
    holdsTbody.appendChild(tr);
  }

  // Routing form sync
  document.getElementById("rt-mode").value = data.routingConfig.mode;
  document.getElementById("rt-canary").value = String(data.routingConfig.canaryPercent);
  document.getElementById("rt-shadow-primary").value = data.routingConfig.shadowPrimary;

  // Shadow logs
  const shTbody = document.getElementById("shadow-tbody");
  shTbody.innerHTML = "";
  for (const s of data.shadowLogs) {
    const tr = document.createElement("tr");
    const pTd = document.createElement("td");
    pTd.appendChild(el("span", { class: s.matched ? "pill pill-ok" : "pill pill-danger" }, s.matched ? "MATCH" : "DIFF"));
    tr.append(
      el("td", { class: "mono" }, s.transferId.slice(0, 14)),
      el("td", {}, `${s.primaryRail} (${s.primaryStatus})`),
      el("td", {}, `${s.shadowRail} (${s.shadowStatus})`),
      pTd,
      el("td", {}, s.diffSummary || "Exact outcome parity"),
      el("td", { class: "mono" }, s.createdAt.slice(0, 19).replace("T", " ")),
    );
    shTbody.appendChild(tr);
  }
}

async function decideHold(holdId, decision) {
  try {
    await api(`/api/v1/compliance/holds/${holdId}/decision`, {
      method: "POST",
      body: JSON.stringify({
        decision,
        note: `Reviewed in Operator UI (${decision})`,
      }),
    });
    showToast(`Compliance hold ${decision}`);
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function loadAuditAndFrameworks() {
  const [{ data: auditData }, { data: fwData }] = await Promise.all([
    api("/api/v1/audit/events"),
    api("/api/v1/compliance/frameworks"),
  ]);

  const tbody = document.getElementById("audit-tbody");
  tbody.innerHTML = "";
  for (const ev of auditData.events.slice(0, 30)) {
    const tr = document.createElement("tr");
    tr.append(
      el("td", { class: "num mono" }, String(ev.seq)),
      el("td", {}, ev.action),
      el("td", {}, `${ev.actorId} (${ev.actorRole})`),
      el("td", { class: "mono" }, `${ev.resourceType}:${ev.resourceId.slice(0, 10)}`),
      el("td", { class: "mono" }, `${ev.entryHash.slice(0, 16)}…`),
      el("td", { class: "mono" }, ev.createdAt.slice(0, 19).replace("T", " ")),
    );
    tbody.appendChild(tr);
  }

  const grid = document.getElementById("frameworks-grid");
  grid.innerHTML = "";
  for (const [fw, controls] of Object.entries(fwData.frameworks)) {
    const card = el("div", { class: "fw-card" });
    card.appendChild(el("h3", {}, fw.replaceAll("_", " ")));
    for (const c of controls) {
      const item = el("div", { class: "fw-item" });
      item.append(
        el("strong", {}, `${c.controlId}: `),
        el("span", {}, c.title),
      );
      card.appendChild(item);
    }
    grid.appendChild(card);
  }
}

async function refreshAll() {
  try {
    const { data } = await api("/api/v1/overview");
    renderOverview(data);
    await loadAuditAndFrameworks();
  } catch (err) {
    showToast(err.message, true);
  }
}

// Event bindings
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
  });
});

document.getElementById("txf-idem").value = randomIdemKey();
document.getElementById("btn-new-idem").addEventListener("click", () => {
  document.getElementById("txf-idem").value = randomIdemKey();
});
document.getElementById("btn-refresh").addEventListener("click", refreshAll);

document.getElementById("btn-process-outbox").addEventListener("click", async () => {
  try {
    const { data } = await api("/api/v1/outbox/process", { method: "POST" });
    showToast(`Outbox processed: ${data.summary.published} published, ${data.summary.retried} retried`);
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById("transfer-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!latestOverview) return;
  const clearingAcct = latestOverview.accounts.find((a) => a.account.code.includes("CLEARING"));
  if (!clearingAcct) {
    showToast("Clearing account not found", true);
    return;
  }
  const idemKey = document.getElementById("txf-idem").value.trim();
  const payload = {
    sourceAccountId: document.getElementById("txf-source").value,
    destinationAccountId: document.getElementById("txf-dest").value,
    clearingAccountId: clearingAcct.account.id,
    amountMinor: document.getElementById("txf-amount").value,
    currency: "USD",
    counterpartyName: document.getElementById("txf-counterparty").value,
    description: document.getElementById("txf-desc").value,
    processOutboxNow: true,
  };
  try {
    const { data, headers } = await api("/api/v1/transfers", {
      method: "POST",
      headers: { "Idempotency-Key": idemKey },
      body: JSON.stringify(payload),
    });
    const replayed = headers.get("Idempotent-Replayed") === "true";
    document.getElementById("txf-result").textContent = replayed
      ? `REPLAYED safely (no double-post) · Transfer ${data.transfer.id.slice(0, 14)}`
      : `Created ${data.transfer.id.slice(0, 14)} · Status: ${data.transfer.status}`;
    showToast(replayed ? "Idempotent replay returned existing transfer" : "Transfer submitted");
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById("btn-run-recon").addEventListener("click", async () => {
  if (!latestOverview) return;
  const rail = latestOverview.routingConfig.mode === "MODERN_ONLY" ? "MODERN_PARTNER" : "LEGACY_CORE";
  const records = [
    {
      externalRef: `SIM-ORPHAN-${Date.now().toString().slice(-5)}`,
      transferId: null,
      amountMinor: "4200",
      currency: "USD",
      railStatus: "SETTLED",
      valueDate: new Date().toISOString().slice(0, 10),
    },
  ];
  const sample = latestOverview.transfers.find((t) => t.railReference);
  if (sample) {
    records.push({
      externalRef: sample.railReference,
      transferId: sample.id,
      amountMinor: String(Math.max(1, Number(sample.amountMinor) - 175)),
      currency: sample.currency,
      railStatus: "SETTLED",
      valueDate: new Date().toISOString().slice(0, 10),
    });
  }
  try {
    const { data } = await api("/api/v1/reconciliation/runs", {
      method: "POST",
      body: JSON.stringify({
        rail,
        statementRef: `UI-SIM-${Date.now()}`,
        slaMinutes: 30,
        records,
      }),
    });
    showToast(`Recon complete: ${data.run.matchedCount} matched, ${data.run.exceptionCount} exception(s)`);
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById("btn-verify-audit").addEventListener("click", async () => {
  try {
    const { data } = await api("/api/v1/audit/verify");
    showToast(
      data.valid
        ? `SHA-256 audit chain verified intact (${data.checkedCount} events)`
        : `TAMPER DETECTED at seq=${data.brokenAtSeq}`,
      !data.valid,
    );
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById("routing-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/v1/routing", {
      method: "PUT",
      body: JSON.stringify({
        mode: document.getElementById("rt-mode").value,
        canaryPercent: Number(document.getElementById("rt-canary").value),
        shadowPrimary: document.getElementById("rt-shadow-primary").value,
      }),
    });
    showToast("Strangler routing policy updated");
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
});

refreshAll();
