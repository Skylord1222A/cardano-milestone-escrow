(() => {
  "use strict";

  const D = window.DASHBOARD;
  const qs = (sel, root = document) => root.querySelector(sel);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[ch]));

  const riskClass = (risk) =>
    risk >= 70 ? "risk-high" : risk >= 40 ? "risk-mid" : "risk-low";

  const txBadge = (status) => {
    const text = String(status);
    const cls = /reject|refused|fail/i.test(text)
      ? "bad"
      : /still locked|no tx/i.test(text)
        ? "neutral"
        : "good";
    return `<span class="tx-badge ${cls}">${esc(text)}</span>`;
  };

  const fail = (message) => {
    qsa(".loading").forEach((node) => {
      node.textContent = message;
      node.classList.remove("loading");
    });
  };

  if (!D) {
    fail("The evidence snapshot (data.js) did not load. Open the page from the docs/ directory.");
    return;
  }

  /* Guard cards */

  const guardCard = (c) => {
    const locked = c.decision === "LOCK";
    const flags = c.flags.length
      ? `<ul class="flag-list" aria-label="Hard flags">${c.flags
          .map((flag) => `<li class="chip flag">${esc(flag)}</li>`)
          .join("")}</ul>`
      : "";

    const amounts = c.amounts.length
      ? `<div class="amount-row">${c.amounts
          .map(
            (a) =>
              `<span class="amount"><span class="amount-label">${esc(a.label)}</span><span class="amount-value">${esc(a.value)}</span></span>`
          )
          .join("")}</div>`
      : "";

    const txs = c.txs.length
      ? `<details class="tx-details"><summary>Transaction evidence (${c.txs.length})</summary><ul class="tx-list">${c.txs
          .map(
            (t) =>
              `<li class="tx-item"><span class="tx-label">${esc(t.label)}</span><code class="tx-hash">${esc(
                t.hash
              )}</code>${txBadge(t.refused ? "rejected; not on chain" : "on chain")}</li>`
          )
          .join("")}</ul></details>`
      : `<div class="no-tx">No escrow transaction was built.</div>`;

    return `<article class="guard-card ${locked ? "locked" : "allowed"}">
      <div class="guard-top">
        <span class="pill ${locked ? "warn" : "good"}">${esc(c.decision)}</span>
        <span class="guard-id">${esc(c.id)}</span>
      </div>
      <h3 class="guard-title">${esc(c.title)}</h3>
      <p class="guard-kicker">Gemini risk assessment</p>
      <div class="score-line">
        <span class="risk-value">${c.risk}<small>/100 risk</small></span>
        <span class="conf">Confidence ${c.confidence}%</span>
      </div>
      <div class="meter ${riskClass(c.risk)}" role="img" aria-label="Risk ${c.risk} out of 100"><span style="width:${c.risk}%"></span></div>
      ${flags}
      <p class="guard-result">${esc(c.result)}</p>
      <p class="guard-detail">${esc(c.detail)}</p>
      ${amounts}
      ${txs}
    </article>`;
  };

  const guardGrid = qs("#guard-cards");
  if (guardGrid) {
    guardGrid.innerHTML = D.guard.map(guardCard).join("");
  }

  /* Governance table and filter */

  const govRow = (c) => {
    const flags = c.flags.length
      ? c.flags.map((flag) => `<span class="chip flag">${esc(flag)}</span>`).join("")
      : `<span class="flag-empty">—</span>`;
    const mode =
      c.mode === "hard"
        ? `<span class="chip hard">Hard flag</span>`
        : `<span class="chip model">Model</span>`;

    return `<tr data-mode="${esc(c.mode)}">
      <td class="case-cell">
        <span class="case-name">${esc(c.name)}</span>
        <span class="row-note">${esc(c.date)} · ${esc(c.loss)} · ${esc(c.note)}</span>
      </td>
      <td>
        <div class="score-cell">
          <span class="mini-meter ${riskClass(c.risk)}" role="img" aria-label="Risk ${c.risk} out of 100"><span style="width:${c.risk}%"></span></span>
          <span class="risk-num">${c.risk}</span>
        </div>
      </td>
      <td><span class="conf">${c.confidence}%</span></td>
      <td><div class="flag-wrap">${flags}</div></td>
      <td>${mode}</td>
      <td><span class="pill warn">${esc(c.decision)}</span></td>
    </tr>`;
  };

  const govRows = qs("#governance-rows");
  if (govRows) {
    govRows.innerHTML = D.governance.cases.map(govRow).join("");
  }

  const filterButtons = qsa(".filter");
  const filterCount = qs("#filter-count");
  const applyFilter = (mode) => {
    const rows = qsa("#governance-rows tr[data-mode]");
    let shown = 0;

    filterButtons.forEach((button) => {
      const active = button.dataset.filter === mode;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });

    rows.forEach((row) => {
      const show = mode === "all" || row.dataset.mode === mode;
      row.hidden = !show;
      if (show) shown += 1;
    });

    if (!filterCount) return;
    if (mode === "all") {
      filterCount.textContent = "Showing all 11 cases.";
    } else if (mode === "hard") {
      filterCount.textContent = `Showing ${shown} of 11 · hard-flag locks.`;
    } else {
      filterCount.textContent = `Showing ${shown} of 11 · model locks.`;
    }
  };

  filterButtons.forEach((button) => {
    button.addEventListener("click", () => applyFilter(button.dataset.filter));
  });
  applyFilter("all");

  /* Cheat attempts */

  const cheatCard = (a) => `<article class="cheat-card">
    <div class="cheat-top">
      <span class="cheat-icon" aria-hidden="true"><svg><use href="#i-x"></use></svg></span>
      <span class="pill bad">REFUSED</span>
    </div>
    <h3>${esc(a.label)}</h3>
    <p>${esc(a.detail)}</p>
    <div class="cheat-meta">
      <span class="chip plain">${esc(a.kind)}</span>
      <span class="cheat-status">${esc(a.status)}</span>
    </div>
    <code class="hash">${esc(a.tx)}</code>
    <span class="hash-label">attempt hash · not on chain</span>
  </article>`;

  const cheatGrid = qs("#cheat-grid");
  if (cheatGrid) {
    cheatGrid.innerHTML = D.cheats.attempts.map(cheatCard).join("");
  }

  const controlList = qs("#control-list");
  if (controlList) {
    controlList.innerHTML = D.cheats.controls
      .map(
        (c) =>
          `<li class="tx-item"><span class="tx-label">${esc(c.label)}</span><code class="tx-hash">${esc(
            c.tx
          )}</code>${txBadge(c.status)}</li>`
      )
      .join("");
  }

  const extraList = qs("#extra-list");
  if (extraList) {
    extraList.innerHTML = D.cheats.extras
      .map(
        (c) =>
          `<li class="tx-item"><span class="tx-label">${esc(c.label)}</span><code class="tx-hash">${esc(
            c.tx
          )}</code>${txBadge("rejected; not on chain")}</li>`
      )
      .join("");
  }

  /* Audit tabs */

  const tabs = qsa(".tab[data-case]");
  const panel = qs("#flow-panel");
  const caseOrder = ["large", "small", "backup"];

  const flowStep = (step) => {
    const txLine = step.tx
      ? `<div class="tx-line"><code>${esc(step.tx)}</code>${txBadge(step.txStatus)}</div>`
      : `<div class="tx-line">${txBadge(step.txStatus)}</div>`;

    return `<li class="timeline-item ${esc(step.kind)}">
      <span class="timeline-dot" aria-hidden="true"></span>
      <div class="timeline-body">
        <div class="step-top">
          <span class="step-label">${esc(step.label)}</span>
          <span class="step-when">${esc(step.when)}</span>
        </div>
        <div class="step-meta"><span>${esc(step.actor)}</span><span class="step-amount">${esc(step.amount)}</span></div>
        <p>${esc(step.why)}</p>
        ${txLine}
      </div>
    </li>`;
  };

  const auditTable = (flow) => {
    if (!flow.audit.length) {
      return `<p class="audit-empty">No audit detail was printed for this case. The transaction timeline above is the recorded evidence.</p>`;
    }

    return `<div class="audit-table-wrap"><table class="audit-table">
      <caption class="sr-only">Audit log for ${esc(flow.title)}</caption>
      <thead><tr>
        <th scope="col">Action</th>
        <th scope="col">Actor</th>
        <th scope="col">Amount</th>
        <th scope="col">When</th>
        <th scope="col">Why / detail</th>
      </tr></thead>
      <tbody>${flow.audit
        .map(
          (a) =>
            `<tr><td>${esc(a.action)}</td><td>${esc(a.actor)}</td><td>${esc(
              a.amount
            )}</td><td>${esc(a.when)}</td><td><span class="reason">${esc(a.detail)}</span></td></tr>`
        )
        .join("")}</tbody>
    </table></div>`;
  };

  const renderFlow = (key) => {
    const flow = D.flows[key];
    if (!flow || !panel) return;

    panel.innerHTML = `<div class="flow-head">
      <div>
        <p class="card-eyebrow">${esc(flow.tab)}</p>
        <h3 class="flow-title">${esc(flow.title)}</h3>
        <p class="flow-sub">${esc(flow.subtitle)}</p>
      </div>
      <span class="flow-amount">${esc(flow.amount)}</span>
    </div>
    <p class="flow-note">${esc(flow.note)}</p>
    <ol class="timeline">${flow.steps.map(flowStep).join("")}</ol>
    <div class="audit-block">
      <h4>Audit log</h4>
      <p class="audit-note">${esc(flow.auditNote)}</p>
      ${auditTable(flow)}
    </div>`;

    panel.setAttribute("aria-labelledby", `tab-${key}`);

    tabs.forEach((tab) => {
      const active = tab.dataset.case === key;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    });
  };

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => renderFlow(tab.dataset.case));
    tab.addEventListener("keydown", (event) => {
      const index = caseOrder.indexOf(tab.dataset.case);
      if (index === -1) return;
      let next = null;

      if (event.key === "ArrowRight") next = caseOrder[(index + 1) % caseOrder.length];
      if (event.key === "ArrowLeft") next = caseOrder[(index - 1 + caseOrder.length) % caseOrder.length];
      if (event.key === "Home") next = caseOrder[0];
      if (event.key === "End") next = caseOrder[caseOrder.length - 1];
      if (!next) return;

      event.preventDefault();
      renderFlow(next);
      const target = tabs.find((item) => item.dataset.case === next);
      if (target) target.focus();
    });
  });

  renderFlow("large");
})();
