'use strict';

const POLL_MS = 3000;
const REQUEST_TIMEOUT_MS = 5000;
const STALE_AFTER_MS = 10000;
const RESEARCH_POLL_MS = 30000;
const RESEARCH_STALE_AFTER_MS = 90000;

const API = Object.freeze({
  system: '/api/system/status',
  trading: '/api/trading/state',
  history: '/api/trading/history?limit=50',
  researchSessions: '/api/research/sessions',
  researchAcceptance: '/api/research/acceptance',

  microstructure: (symbol) =>
    '/api/trading/microstructure/' +
    encodeURIComponent(symbol),
});

let refreshing = false;
let selectedSymbol = 'BTCUSDT';
let pollTimer = null;
let freshnessTimer = null;
let lastSuccessfulRefreshAt = null;
let researchRefreshing = false;
let researchPollTimer = null;
let researchFreshnessTimer = null;
let researchLastSuccessfulRefreshAt = null;

const el = {};

document.addEventListener(
  'DOMContentLoaded',
  () => {
    [
      'banner',
      'refreshButton',
      'inspectButton',
      'symbolInput',
      'coreGate',
      'coreDetail',
      'exposureState',
      'exposureDetail',
      'reconState',
      'reconDetail',
      'riskState',
      'riskDetail',
      'healthBadge',
      'venue',
      'product',
      'positionMode',
      'binanceConfigured',
      'startupRecovery',
      'controlMode',
      'coreBlockers',
      'entryBadge',
      'runtimeState',
      'marketStatus',
      'depthStatus',
      'featureHealth',
      'entryBlockers',
      'positionCount',
      'positionsBody',
      'pendingCount',
      'pendingBody',
      'historyCount',
      'historyBody',
      'researchFreshnessBadge',
      'researchSessionCount',
      'researchSessionsBody',
      'researchGateBadge',
      'researchRegistryState',
      'preUsComparator',
      'finalComparator',
      'researchTransportState',
      'researchRegions',
      'researchBlockers',
      'researchLastUpdated',
      'runtimeCount',
      'runtimeCards',
      'lastUpdated',
      'freshnessBadge',
    ].forEach((id) => {
      el[id] = document.getElementById(id);
    });

    el.refreshButton.addEventListener(
      'click',
      () => {
        void refreshAll();
        void refreshResearch();
      },
    );

    el.inspectButton.addEventListener(
      'click',
      inspectSymbol,
    );

    el.symbolInput.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Enter') {
          inspectSymbol();
        }
      },
    );

    el.symbolInput.addEventListener(
      'input',
      () => {
        el.symbolInput.value =
          el.symbolInput.value.toUpperCase();
      },
    );

    void refreshAll();
    void refreshResearch();

    pollTimer = window.setInterval(
      () => void refreshAll(),
      POLL_MS,
    );

    freshnessTimer = window.setInterval(
      updateFreshnessIndicator,
      1000,
    );

    researchPollTimer = window.setInterval(
      () => void refreshResearch(),
      RESEARCH_POLL_MS,
    );

    researchFreshnessTimer = window.setInterval(
      updateResearchFreshnessIndicator,
      1000,
    );
  },
);

window.addEventListener(
  'beforeunload',
  () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
    }

    if (freshnessTimer !== null) {
      window.clearInterval(freshnessTimer);
    }

    if (researchPollTimer !== null) {
      window.clearInterval(researchPollTimer);
    }

    if (researchFreshnessTimer !== null) {
      window.clearInterval(researchFreshnessTimer);
    }
  },
);

// The /api routes need the JWT that the web dashboard (/dashboard/) stores after
// the Telegram /dashboard link is opened. Same origin, same localStorage key.
const TOKEN_KEY = 'rabtradebot.token';

function authHeaders() {
  const headers = { Accept: 'application/json' };
  const token = window.localStorage.getItem(TOKEN_KEY);
  if (token) {
    headers.Authorization = 'Bearer ' + token;
  }
  return headers;
}

async function getJson(url) {
  const controller = new AbortController();
  const timeout = window.setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS,
  );

  try {
    const response = await fetch(
      url,
      {
        method: 'GET',
        headers: authHeaders(),
        cache: 'no-store',
        signal: controller.signal,
      },
    );

    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }

    if (response.status === 401) {
      throw new Error(
        'Not signed in. Send /dashboard to the bot in Telegram and open the link once.',
      );
    }

    if (!response.ok) {
      throw new Error(
        payload?.error ||
        'HTTP ' + response.status + ' from ' + url,
      );
    }

    return payload;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('Request timeout from ' + url);
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function refreshAll() {
  if (refreshing) {
    return;
  }

  refreshing = true;
  el.refreshButton.disabled = true;

  try {
    const [system, trading, history] =
      await Promise.all([
        getJson(API.system),
        getJson(API.trading),
        getJson(API.history),
      ]);

    renderSystem(system);
    renderTrading(trading);
    renderHistory(history);

    selectedSymbol =
      chooseSymbol(trading) ||
      selectedSymbol;

    el.symbolInput.value =
      selectedSymbol;

    await refreshMicrostructure(
      selectedSymbol,
    );

    lastSuccessfulRefreshAt = Date.now();
    updateFreshnessIndicator();

    setBanner(
      'Canonical application state loaded. ' +
      'Dashboard remains read only.',
      trading?.exposure?.state ===
        'INVALID',
    );

    el.lastUpdated.textContent =
      'Last successful refresh: ' +
      new Date(lastSuccessfulRefreshAt).toLocaleString();
  } catch (error) {
    markCanonicalDataStale();

    setBanner(
      'Dashboard refresh failed: ' +
      errorMessage(error),
      true,
    );
  } finally {
    refreshing = false;
    el.refreshButton.disabled = false;
  }
}

async function refreshResearch() {
  if (researchRefreshing) {
    return;
  }

  researchRefreshing = true;

  try {
    const [sessions, acceptance] =
      await Promise.all([
        getJson(API.researchSessions),
        getJson(API.researchAcceptance),
      ]);

    renderResearchSessions(sessions);
    renderResearchAcceptance(acceptance);

    researchLastSuccessfulRefreshAt = Date.now();
    updateResearchFreshnessIndicator();
    setText(el.researchTransportState, 'FRESH');
    el.researchLastUpdated.textContent =
      'Research last successful refresh: ' +
      new Date(researchLastSuccessfulRefreshAt).toLocaleString();
  } catch (error) {
    markResearchDataStale(error);
  } finally {
    researchRefreshing = false;
  }
}

function inspectSymbol() {
  const symbol =
    normalizeSymbol(
      el.symbolInput.value,
    );

  if (!symbol) {
    setBanner(
      'Enter a valid Spot symbol such as BTCUSDT.',
      true,
    );
    return;
  }

  selectedSymbol = symbol;
  el.symbolInput.value = symbol;

  void refreshMicrostructure(symbol);
}

async function refreshMicrostructure(
  symbol,
) {
  try {
    const view =
      await getJson(
        API.microstructure(symbol),
      );

    renderMicrostructure(view);
  } catch (error) {
    setBadge(
      el.entryBadge,
      'BLOCKED',
      'bad',
    );

    setText(
      el.runtimeState,
      'UNAVAILABLE',
    );

    setText(el.marketStatus, '—');
    setText(el.depthStatus, '—');
    setText(
      el.featureHealth,
      'UNKNOWN',
    );

    renderList(
      el.entryBlockers,
      [
        symbol +
          ': ' +
          errorMessage(error),
      ],
      'No canonical status available.',
    );
  }
}

function renderSystem(system) {
  const gate =
    system?.execution
      ?.coreExecutionGate ||
    'UNKNOWN';

  setText(el.coreGate, gate);

  const blockers =
    asArray(
      system?.execution?.blockers,
    );

  setText(
    el.coreDetail,
    blockers.length
      ? blockers.length +
        ' blocker(s)'
      : 'Core prerequisites ready',
  );

  setText(
    el.riskState,
    system?.risk?.monitorActive
      ? 'ACTIVE'
      : 'INACTIVE',
  );

  setText(
    el.riskDetail,
    system?.risk?.monitorActive
      ? 'Risk monitoring loop active'
      : 'Risk monitoring loop inactive',
  );

  setText(
    el.venue,
    system?.venue,
  );

  setText(
    el.product,
    system?.product,
  );

  setText(
    el.positionMode,
    system?.positionMode,
  );

  setText(
    el.binanceConfigured,
    yesNo(
      system?.execution
        ?.binanceConfigured,
    ),
  );

  setText(
    el.startupRecovery,
    system?.execution
      ?.startupRecoveryReady
      ? 'READY'
      : 'PENDING',
  );

  setText(
    el.controlMode,
    system?.web?.controlMode ||
      'READ_ONLY',
  );

  const health =
    String(
      system?.health?.overallStatus ||
      'UNKNOWN',
    ).toUpperCase();

  setBadge(
    el.healthBadge,
    health,
    health === 'OK'
      ? 'good'
      : health === 'DEGRADED'
        ? 'warn'
        : 'bad',
  );

  renderList(
    el.coreBlockers,
    blockers,
    'No core execution blockers.',
  );
}

function renderTrading(trading) {
  const exposure =
    trading?.exposure || {};

  const reconciliation =
    trading?.reconciliation || {};

  const exposureState =
    String(
      exposure.state || 'UNKNOWN',
    ).toUpperCase();

  setText(
    el.exposureState,
    exposureState,
  );

  setText(
    el.exposureDetail,
    numberOrZero(exposure.count) +
      ' persisted live position(s)',
  );

  setText(
    el.reconState,
    String(
      reconciliation.state ||
      'UNKNOWN',
    ).toUpperCase(),
  );

  setText(
    el.reconDetail,
    numberOrZero(
      reconciliation.pendingCount,
    ) +
      ' pending item(s)',
  );

  const positions =
    asArray(exposure.positions);

  const pending =
    asArray(
      reconciliation.pendingOrders,
    );

  setBadge(
    el.positionCount,
    String(positions.length),
    exposureState === 'INVALID'
      ? 'bad'
      : 'neutral',
  );

  setBadge(
    el.pendingCount,
    String(pending.length),
    pending.length
      ? 'warn'
      : 'neutral',
  );

  renderPositions(positions);
  renderPending(pending);

  const runtimes =
    asArray(
      trading?.microstructure
        ?.runtimes,
    );

  setBadge(
    el.runtimeCount,
    runtimes.length + ' ACTIVE',
    runtimes.length
      ? 'good'
      : 'neutral',
  );

  renderRuntimes(runtimes);
}

function renderResearchSessions(view) {
  const sessions = asArray(view?.sessions);

  setBadge(
    el.researchSessionCount,
    String(sessions.length),
    view?.rootAvailable === false
      ? 'warn'
      : 'neutral',
  );

  clear(el.researchSessionsBody);

  if (!sessions.length) {
    addEmptyRow(
      el.researchSessionsBody,
      9,
      'No research sessions discovered by canonical read model.',
    );
    return;
  }

  sessions.forEach((session) => {
    addRow(
      el.researchSessionsBody,
      [
        session.region,
        session.sessionId,
        session.symbol,
        display(session.datasetVersion) +
          ' / ' +
          display(session.schemaVersion),
        formatNumber(session.featureCount),
        formatNumber(session.sampleIntervalMs) + ' ms',
        formatResearchHorizons(session.horizonsMs),
        formatResearchFiles(session.files),
        canonicalBoolean(session.compatibleWithCurrentResearchSchema),
      ],
    );
  });
}

function renderResearchAcceptance(acceptance) {
  const allowed =
    acceptance?.md52Gate?.allowed;

  setBadge(
    el.researchGateBadge,
    allowed === true
      ? 'MD5.2 ALLOWED'
      : allowed === false
        ? 'MD5.2 BLOCKED'
        : 'MD5.2 UNKNOWN',
    allowed === true
      ? 'good'
      : allowed === false
        ? 'warn'
        : 'neutral',
  );

  const source = acceptance?.source || {};
  setText(
    el.researchRegistryState,
    source.valid === true
      ? display(source.version)
      : source.error || 'INVALID / UNKNOWN',
  );

  setText(
    el.preUsComparator,
    acceptance?.comparators?.preUs,
  );
  setText(
    el.finalComparator,
    acceptance?.comparators?.finalThreeSession,
  );

  renderList(
    el.researchBlockers,
    asArray(acceptance?.md52Gate?.blockers),
    allowed === true
      ? 'No canonical research blockers.'
      : 'No blocker details reported.',
  );

  renderResearchRegions(
    asArray(acceptance?.regions),
  );
}

function renderResearchRegions(regions) {
  clear(el.researchRegions);

  if (!regions.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No canonical region acceptance state reported.';
    el.researchRegions.appendChild(empty);
    return;
  }

  regions.forEach((region) => {
    const card = document.createElement('article');
    card.className = 'research-region-card';

    const head = document.createElement('div');
    head.className = 'title-row';

    const name = document.createElement('strong');
    name.textContent = display(region.region);

    const badge = document.createElement('span');
    badge.className = 'badge';
    setBadge(
      badge,
      display(region.state),
      researchStateTone(region.state),
    );

    head.append(name, badge);

    const session = document.createElement('small');
    session.textContent =
      'Session: ' + display(region.sessionId);

    const evidence = document.createElement('small');
    evidence.textContent =
      'Evidence: ' + display(region.evidence);

    card.append(head, session, evidence);
    el.researchRegions.appendChild(card);
  });
}

function formatResearchHorizons(value) {
  const horizons = asArray(value);
  return horizons.length
    ? horizons.map((item) => formatNumber(item)).join(', ') + ' ms'
    : '—';
}

function formatResearchFiles(files) {
  if (!files) return '—';

  return (
    'features:' + canonicalPresence(files.features?.present) +
    ' / outcomes:' + canonicalPresence(files.outcomes?.present)
  );
}

function canonicalPresence(value) {
  return value === true
    ? 'PRESENT'
    : value === false
      ? 'MISSING'
      : 'UNKNOWN';
}

function canonicalBoolean(value) {
  return value === true
    ? 'YES'
    : value === false
      ? 'NO'
      : 'UNKNOWN';
}

function researchStateTone(value) {
  const state = String(value || '').toUpperCase();
  if (state === 'ACCEPTED' || state === 'PASS') return 'good';
  if (state === 'REJECTED' || state === 'FAIL') return 'bad';
  if (state === 'PENDING' || state === 'NOT_CAPTURED') return 'warn';
  return 'neutral';
}

function renderMicrostructure(view) {
  const allowed =
    view?.newEntry?.allowed === true;

  setBadge(
    el.entryBadge,
    allowed
      ? 'ALLOWED'
      : 'BLOCKED',
    allowed
      ? 'good'
      : 'bad',
  );

  setText(
    el.runtimeState,
    view?.runtimeState ||
      'NOT_STARTED',
  );

  setText(
    el.marketStatus,
    view?.marketStatus,
  );

  setText(
    el.depthStatus,
    view?.depthStatus,
  );

  setText(
    el.featureHealth,
    view?.featureHealthy === true
      ? 'HEALTHY'
      : view?.featureHealthy ===
          false
        ? 'UNHEALTHY'
        : 'UNKNOWN',
  );

  const reasons = [
    ...asArray(
      view?.newEntry?.blockers,
    ),
    ...asArray(
      view?.qualityReasons,
    ),
  ];

  renderList(
    el.entryBlockers,
    [
      ...new Set(
        reasons.map(String),
      ),
    ],
    allowed
      ? 'No canonical blockers.'
      : 'No additional reason reported.',
  );
}

function renderPositions(items) {
  clear(el.positionsBody);

  if (!items.length) {
    addEmptyRow(
      el.positionsBody,
      6,
      'No persisted live Spot exposure.',
    );
    return;
  }

  items.forEach((position) => {
    addRow(
      el.positionsBody,
      [
        position.symbol,
        position.position,
        formatNumber(
          position.quantity,
        ),
        formatNumber(
          position.entryPrice,
        ),
        position.status,
        position.reconciliation,
      ],
    );
  });
}

function renderHistory(history) {
  const items =
    asArray(history?.items);

  setBadge(
    el.historyCount,
    String(items.length),
    'neutral',
  );

  clear(el.historyBody);

  if (!items.length) {
    addEmptyRow(
      el.historyBody,
      9,
      'No canonical live Spot lifecycle history.',
    );
    return;
  }

  items.forEach((item) => {
    addRow(
      el.historyBody,
      [
        item.symbol,
        item.lifecycleState,
        item.positionIntent,
        item.exposureState,
        formatNumber(
          item.quantity,
        ),
        formatExecutionLeg(
          item.entry,
        ),
        formatExecutionLeg(
          item.exit,
        ),
        formatNumber(
          item.pnl?.profitPct,
        ),
        formatOrderIds(item),
      ],
    );
  });
}

function formatExecutionLeg(leg) {
  if (!leg || !leg.side) {
    return '—';
  }

  return (
    display(leg.side) +
    ' @ ' +
    formatNumber(leg.price)
  );
}

function formatOrderIds(item) {
  return (
    'E:' +
    display(item?.entry?.orderId) +
    ' / X:' +
    display(item?.exit?.orderId)
  );
}

function renderPending(items) {
  clear(el.pendingBody);

  if (!items.length) {
    addEmptyRow(
      el.pendingBody,
      5,
      'No pending live reconciliation.',
    );
    return;
  }

  items.forEach((pending) => {
    addRow(
      el.pendingBody,
      [
        pending.symbol,
        pending.status,
        formatNumber(
          pending.quantity,
        ),
        pending.orderId ?? '—',
        pending.metadataValid
          ? 'VALID'
          : 'INVALID',
      ],
    );
  });
}

function renderRuntimes(items) {
  clear(el.runtimeCards);

  if (!items.length) {
    const empty =
      document.createElement('div');

    empty.className = 'empty';

    empty.textContent =
      'No active canonical ' +
      'microstructure runtime reported.';

    el.runtimeCards.appendChild(
      empty,
    );

    return;
  }

  items.forEach((runtime) => {
    const card =
      document.createElement('article');

    card.className =
      'runtime-card';

    const head =
      document.createElement('div');

    head.className =
      'title-row';

    const symbol =
      document.createElement('strong');

    symbol.textContent =
      display(runtime.symbol);

    const badge =
      document.createElement('span');

    badge.className = 'badge';

    const allowed =
      runtime?.newEntry?.allowed ===
      true;

    setBadge(
      badge,
      allowed
        ? 'ALLOWED'
        : 'BLOCKED',
      allowed
        ? 'good'
        : 'bad',
    );

    head.append(
      symbol,
      badge,
    );

    const details =
      document.createElement('dl');

    [
      [
        'Runtime',
        runtime.runtimeState,
      ],
      [
        'Market',
        runtime.marketStatus,
      ],
      [
        'Depth',
        runtime.depthStatus,
      ],
      [
        'Feature',
        runtime.featureHealthy === true
          ? 'HEALTHY'
          : runtime.featureHealthy ===
              false
            ? 'UNHEALTHY'
            : 'UNKNOWN',
      ],
    ].forEach(
      ([label, value]) => {
        const wrap =
          document.createElement('div');

        const dt =
          document.createElement('dt');

        dt.textContent = label;

        const dd =
          document.createElement('dd');

        dd.textContent =
          display(value);

        wrap.append(dt, dd);
        details.appendChild(wrap);
      },
    );

    card.append(
      head,
      details,
    );

    card.addEventListener(
      'click',
      () => {
        const selected =
          normalizeSymbol(
            runtime.symbol,
          );

        if (!selected) {
          return;
        }

        selectedSymbol = selected;
        el.symbolInput.value =
          selected;

        void refreshMicrostructure(
          selected,
        );
      },
    );

    el.runtimeCards.appendChild(
      card,
    );
  });
}

function chooseSymbol(trading) {
  const active =
    asArray(
      trading?.microstructure
        ?.activeSymbols,
    );

  if (active.length) {
    return normalizeSymbol(
      active[0],
    );
  }

  const positions =
    asArray(
      trading?.exposure?.positions,
    );

  if (positions.length) {
    return normalizeSymbol(
      positions[0]?.symbol,
    );
  }

  const pending =
    asArray(
      trading?.reconciliation
        ?.pendingOrders,
    );

  if (pending.length) {
    return normalizeSymbol(
      pending[0]?.symbol,
    );
  }

  return null;
}

function renderList(
  node,
  items,
  emptyText,
) {
  clear(node);

  const values =
    asArray(items)
      .map(String)
      .filter(Boolean);

  (
    values.length
      ? values
      : [emptyText]
  ).forEach((value) => {
    const item =
      document.createElement('li');

    item.textContent = value;
    node.appendChild(item);
  });
}

function addRow(body, values) {
  const row =
    document.createElement('tr');

  values.forEach((value) => {
    const cell =
      document.createElement('td');

    cell.textContent =
      display(value);

    row.appendChild(cell);
  });

  body.appendChild(row);
}

function addEmptyRow(
  body,
  colspan,
  value,
) {
  const row =
    document.createElement('tr');

  const cell =
    document.createElement('td');

  cell.colSpan = colspan;
  cell.className = 'empty';
  cell.textContent = value;

  row.appendChild(cell);
  body.appendChild(row);
}

function markCanonicalDataStale() {
  setBadge(el.freshnessBadge, 'STALE', 'warn');
  setBadge(el.entryBadge, 'STALE', 'warn');
  setText(el.coreGate, 'STALE');
}

function updateFreshnessIndicator() {
  if (lastSuccessfulRefreshAt === null) {
    setBadge(el.freshnessBadge, 'WAITING', 'neutral');
    return;
  }

  if (Date.now() - lastSuccessfulRefreshAt > STALE_AFTER_MS) {
    markCanonicalDataStale();
    return;
  }

  setBadge(el.freshnessBadge, 'FRESH', 'good');
}

function markResearchDataStale(error) {
  setBadge(el.researchFreshnessBadge, 'STALE', 'warn');
  setBadge(el.researchGateBadge, 'MD5.2 STALE', 'warn');
  setText(el.researchTransportState, 'STALE');

  if (error) {
    const last = researchLastSuccessfulRefreshAt === null
      ? 'no successful research refresh yet'
      : 'last success ' +
        new Date(researchLastSuccessfulRefreshAt).toLocaleString();

    el.researchLastUpdated.textContent =
      'Research refresh failed: ' +
      errorMessage(error) +
      ' · ' + last;
  }
}

function updateResearchFreshnessIndicator() {
  if (researchLastSuccessfulRefreshAt === null) {
    setBadge(el.researchFreshnessBadge, 'WAITING', 'neutral');
    return;
  }

  if (
    Date.now() - researchLastSuccessfulRefreshAt >
    RESEARCH_STALE_AFTER_MS
  ) {
    markResearchDataStale();
    return;
  }

  setBadge(el.researchFreshnessBadge, 'FRESH', 'good');
}

function setBadge(
  node,
  value,
  tone,
) {
  node.textContent = value;
  node.className =
    'badge ' + tone;
}

function setBanner(
  value,
  bad,
) {
  el.banner.textContent = value;
  el.banner.className =
    bad
      ? 'banner bad'
      : 'banner good';
}

function setText(node, value) {
  node.textContent =
    display(value);
}

function clear(node) {
  while (node.firstChild) {
    node.removeChild(
      node.firstChild,
    );
  }
}

function asArray(value) {
  return Array.isArray(value)
    ? value
    : [];
}

function numberOrZero(value) {
  const parsed = Number(value);

  return Number.isFinite(parsed)
    ? parsed
    : 0;
}

function formatNumber(value) {
  const parsed = Number(value);

  return Number.isFinite(parsed)
    ? parsed.toLocaleString(
        undefined,
        {
          maximumFractionDigits: 10,
        },
      )
    : '—';
}

function yesNo(value) {
  return value === true
    ? 'YES'
    : value === false
      ? 'NO'
      : '—';
}

function display(value) {
  return (
    value === null ||
    value === undefined ||
    value === ''
  )
    ? '—'
    : String(value);
}

function errorMessage(error) {
  return error instanceof Error
    ? error.message
    : String(error);
}

function normalizeSymbol(value) {
  const symbol =
    String(value || '')
      .trim()
      .toUpperCase();

  return /^[A-Z0-9]{5,20}$/
    .test(symbol)
      ? symbol
      : null;
}
