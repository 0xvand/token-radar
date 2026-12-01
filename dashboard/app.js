'use strict';

var RADAR = window.RADAR || { meta: {}, rows: [] };
var META = RADAR.meta || {};
var ROWS = RADAR.rows || [];

function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(value) {
  if (value >= 1e9) return '$' + (value / 1e9).toFixed(2) + 'B';
  if (value >= 1e6) return '$' + (value / 1e6).toFixed(1) + 'M';
  if (value >= 1e3) return '$' + (value / 1e3).toFixed(1) + 'K';
  return '$' + value;
}

function pct(change) {
  if (change === null || change === undefined) return '<span class="flat">n/a</span>';
  var cls = change > 0.05 ? 'pos' : change < -0.05 ? 'neg' : 'flat';
  var sign = change > 0 ? '+' : '';
  return '<span class="' + cls + '">' + sign + change.toFixed(1) + '%</span>';
}

function ageText(days) {
  if (days === null || days === undefined) return 'n/a';
  if (days >= 730) return (days / 365).toFixed(1) + 'y';
  return days + 'd';
}

function byId(id) { return document.getElementById(id); }

function renderStrip() {
  byId('asof').textContent = 'Snapshot as of ' + (META.asOf || '') + '.';
  byId('strip').innerHTML =
    '<div class="stat"><div class="lbl">Records a token</div><div class="big">' +
    META.recordsToken + ' set aside</div></div>' +
    '<div class="stat ranked"><div class="lbl">No token recorded</div><div class="big">' +
    META.ranked + ' ranked</div></div>';
  var cutoff = META.belowCutoff > 0
    ? 'the top ' + META.ranked + ' are ranked (' + META.belowCutoff + ' below the cutoff)'
    : 'all ' + META.ranked + ' are ranked';
  byId('strip-note').textContent =
    'Of ' + META.protocolsTotal + ' protocols in the snapshot, ' + META.noTokenRecorded +
    ' record no token. ' + META.screenedOut + ' of those are wrapped, staked, bridged or exchange products of tokens that already trade, so they are screened out; ' +
    META.candidates + ' launch candidates remain and ' + cutoff +
    '. Watchlist coverage: ' + META.watchlistCovered + '/' + META.watchlistTotal + '.';
}

function renderModel() {
  var p = META.params || {};
  byId('model').innerHTML =
    '<h2>How the value is estimated</h2>' +
    '<p class="formula">Implied value = anchored TVL<sup>' + p.tvlExponent + '</sup> &times; shrunk peer multiple &times; growth &times; age &times; breadth adjustments.</p>' +
    '<p>Peer multiples are market-cap-to-TVL ratios of the ' + META.tradedPeers + ' protocols whose token trades, taken per category and shrunk toward the market median multiple of ' +
    META.marketMultiple + ' (shrinkage ' + p.shrinkage + ', TVL anchor ' + money(META.anchorTvlUsd || 0) + '). Growth, tokenless age and chain breadth enter as small bounded adjustments. Parameters were chosen by held-out validation on traded peers split ' +
    (META.splitSizes ? META.splitSizes[0] + '/' + META.splitSizes[1] : '') + ' by slug hash, then calibrated to the traded base rate.</p>' +
    '<div class="metrics">' +
    '<span class="metric">Held-out log RMSE <b>' + META.heldOutRmse + '</b></span>' +
    '<span class="metric">Plain category-median baseline <b>' + META.baselineRmse + '</b></span>' +
    '<span class="metric">Traded peers <b>' + META.tradedPeers + '</b></span>' +
    '<span class="metric">Market multiple <b>' + META.marketMultiple + '&times;</b></span>' +
    '</div>';
}

function fillSelect(id, values, allLabel) {
  var select = byId(id);
  var html = '<option value="">' + esc(allLabel) + '</option>';
  values.forEach(function (value) {
    html += '<option value="' + esc(value) + '">' + esc(value) + '</option>';
  });
  select.innerHTML = html;
}

function sortedRows(rows, mode) {
  var copy = rows.slice();
  if (mode === 'tvl') copy.sort(function (a, b) { return b.evidence.tvlUsd - a.evidence.tvlUsd || a.rank - b.rank; });
  else if (mode === 'age') copy.sort(function (a, b) { return (b.evidence.ageDays || -1) - (a.evidence.ageDays || -1) || a.rank - b.rank; });
  else if (mode === 'change') copy.sort(function (a, b) { return (b.evidence.change7d || -999) - (a.evidence.change7d || -999) || a.rank - b.rank; });
  else copy.sort(function (a, b) { return a.rank - b.rank; });
  return copy;
}

function visibleRows() {
  var q = byId('q').value.trim().toLowerCase();
  var cat = byId('cat').value;
  var chain = byId('chain').value;
  return ROWS.filter(function (row) {
    if (cat && row.category !== cat) return false;
    if (chain && row.chains.indexOf(chain) === -1) return false;
    if (q) {
      var hay = (row.name + ' ' + row.slug + ' ' + row.category).toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  });
}

function peerText(row) {
  var ev = row.evidence;
  if (ev.peerCount > 0) return ev.peerCount + ' &times; ' + ev.peerMultiple.toFixed(2);
  return 'market &times; ' + ev.peerMultiple.toFixed(2);
}

function renderBoard() {
  var rows = sortedRows(visibleRows(), byId('sort').value);
  byId('count').textContent = rows.length + ' of ' + ROWS.length + ' protocols';
  byId('empty').hidden = rows.length > 0;
  byId('rows').innerHTML = rows.map(function (row) {
    var ev = row.evidence;
    var watch = ev.onWatchlist ? '<span class="badge watch">watchlist</span>' : '';
    return '<tr data-slug="' + esc(row.slug) + '">' +
      '<td class="num rank">#' + row.rank + '</td>' +
      '<td><span class="pname">' + esc(row.name) + '</span>' +
      '<span class="badge">no token recorded</span>' + watch +
      '<div class="pmeta">' + esc(row.category) + ' &middot; ' + esc(row.chains.slice(0, 3).join(', ')) +
      (row.chains.length > 3 ? ' +' + (row.chains.length - 3) + ' more' : '') + '</div></td>' +
      '<td class="num value">' + money(row.implied_value_usd) + '</td>' +
      '<td class="num">' + money(ev.tvlUsd) + '</td>' +
      '<td class="num">' + peerText(row) + '</td>' +
      '<td class="num">' + ageText(ev.ageDays) + '</td>' +
      '<td class="num">' + pct(ev.change7d) + '</td>' +
      '</tr>';
  }).join('');
  var trs = byId('rows').querySelectorAll('tr');
  trs.forEach(function (tr) {
    tr.addEventListener('click', function () {
      window.location.hash = 'detail=' + encodeURIComponent(tr.getAttribute('data-slug'));
    });
  });
}

function farmHtml(steps) {
  return '<ol class="farm">' + steps.map(function (step) {
    var html = esc(step)
      .replace('Cost:', '<span class="tag">Cost:</span>')
      .replace('Time:', '<span class="tag">Time:</span>');
    return '<li>' + html + '</li>';
  }).join('') + '</ol>';
}

function renderDetail(slug) {
  var row = null;
  ROWS.forEach(function (candidate) { if (candidate.slug === slug) row = candidate; });
  if (!row) { showBoard(); return; }
  var ev = row.evidence;
  var catMedian = ev.categoryMedianMultiple === null
    ? 'no traded peer in category; market fallback'
    : 'category median ' + ev.categoryMedianMultiple.toFixed(3) + '&times;';
  var ageNote = ev.ageDays === null
    ? 'listing day not recorded; model uses a neutral 365d'
    : ev.ageDays + ' days tracked with no token recorded';
  byId('detail-view').innerHTML =
    '<div class="detail-card">' +
    '<a class="back" href="#">&larr; Back to the board</a>' +
    '<h2>#' + row.rank + ' ' + esc(row.name) + '<span class="badge">no token recorded</span>' +
    (ev.onWatchlist ? '<span class="badge watch">watchlist</span>' : '') + '</h2>' +
    '<div class="slug">' + esc(row.slug) + ' &middot; ' + esc(row.category) + '</div>' +
    '<div class="evidence">' +
    '<div class="ev"><div class="k">Implied value</div><div class="v">' + money(row.implied_value_usd) + '</div><div class="n">rank #' + row.rank + ' of ' + ROWS.length + '</div></div>' +
    '<div class="ev"><div class="k">TVL</div><div class="v">' + money(ev.tvlUsd) + '</div><div class="n">snapshot TVL, whole dollars</div></div>' +
    '<div class="ev"><div class="k">Peer multiple</div><div class="v">' + ev.peerMultiple.toFixed(3) + '&times;</div><div class="n">' + ev.peerCount + (ev.peerCount === 1 ? ' traded peer; ' : ' traded peers; ') + catMedian + '</div></div>' +
    '<div class="ev"><div class="k">7-day change</div><div class="v">' + pct(ev.change7d) + '</div><div class="n">growth adjustment &times;' + ev.growthAdj.toFixed(3) + '</div></div>' +
    '<div class="ev"><div class="k">Tokenless age</div><div class="v">' + ageText(ev.ageDays) + '</div><div class="n">' + ageNote + '; age adjustment &times;' + ev.ageAdj.toFixed(3) + '</div></div>' +
    '<div class="ev"><div class="k">Chain breadth</div><div class="v">' + ev.chainsCount + ' chains</div><div class="n">breadth adjustment &times;' + ev.breadthAdj.toFixed(3) + '</div></div>' +
    '</div>' +
    '<div class="chains">' + row.chains.map(function (chain) {
      return '<span class="chip">' + esc(chain) + '</span>';
    }).join('') + '</div>' +
    '<h3>Farm plan</h3>' + farmHtml(row.farm_steps) +
    '</div>';
  byId('board-view').hidden = true;
  byId('controls').hidden = true;
  byId('detail-view').hidden = false;
}

function showBoard() {
  byId('detail-view').hidden = true;
  byId('board-view').hidden = false;
  byId('controls').hidden = false;
  renderBoard();
}

function applyHash() {
  var hash = window.location.hash.replace(/^#/, '');
  var params = {};
  hash.split('&').forEach(function (pair) {
    var idx = pair.indexOf('=');
    if (idx > 0) params[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  });
  if (params.detail) { renderDetail(params.detail); return; }
  if (params.filter) byId('cat').value = params.filter;
  showBoard();
}

function init() {
  renderStrip();
  renderModel();
  var categories = [];
  var chains = [];
  ROWS.forEach(function (row) {
    if (categories.indexOf(row.category) === -1) categories.push(row.category);
    row.chains.forEach(function (chain) {
      if (chains.indexOf(chain) === -1) chains.push(chain);
    });
  });
  categories.sort();
  chains.sort();
  fillSelect('cat', categories, 'All categories');
  fillSelect('chain', chains, 'All chains');
  ['q', 'cat', 'chain', 'sort'].forEach(function (id) {
    byId(id).addEventListener('input', renderBoard);
    byId(id).addEventListener('change', renderBoard);
  });
  window.addEventListener('hashchange', applyHash);
  applyHash();
}

init();
