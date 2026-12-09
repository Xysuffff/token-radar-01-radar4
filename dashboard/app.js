// Token Launch Radar's page. It reads window.RADAR, which main.ts writes beside the page as
// data.js, and renders the reconciliation, the model's evidence, the ranked board, the live-token
// view and a per-protocol detail drawer with its costed farm plan.
//
// No network, no framework, no build step: every byte it shows is in data.js, and every number it
// shows is either delivered by the model or recomputed here from the row's own figures so the page
// and board.json are visibly the same arithmetic.
(function () {
  'use strict';

  var DATA = window.RADAR;
  var app = document.getElementById('board');
  if (!DATA || !app) return;

  var state = { q: '', lane: 'all', verdict: 'all', cat: 'all', sort: 'rank', dir: 1, open: null, tab: 'board', expanded: false };

  /** Read the view out of the URL hash, so a link can carry a board, a filter or one protocol. */
  function readHash() {
    var raw = (window.location.hash || '').replace(/^#/, '');
    if (!raw) return;
    raw.split('&').forEach(function (part) {
      var at = part.indexOf('=');
      if (at < 0) return;
      var k = part.slice(0, at);
      var v = decodeURIComponent(part.slice(at + 1).replace(/\+/g, ' '));
      if (k === 'p') state.open = v;
      else if (k === 'q') state.q = v;
      else if (k === 'lane') state.lane = v;
      else if (k === 'v') state.verdict = v;
      else if (k === 'cat') state.cat = v;
    });
  }

  /** Write the view back, so the address bar and a shared link agree with the page. */
  function writeHash() {
    var parts = [];
    if (state.open) parts.push('p=' + encodeURIComponent(state.open));
    if (state.q) parts.push('q=' + encodeURIComponent(state.q));
    if (state.lane !== 'all') parts.push('lane=' + encodeURIComponent(state.lane));
    if (state.verdict !== 'all') parts.push('v=' + encodeURIComponent(state.verdict));
    if (state.cat !== 'all') parts.push('cat=' + encodeURIComponent(state.cat));
    var next = parts.length ? '#' + parts.join('&') : ' ';
    if (window.location.hash.replace(/^#/, '') !== next.replace(/^#/, '')) {
      try { window.history.replaceState(null, '', next === ' ' ? window.location.pathname : next); } catch (e) { /* a file:// page may refuse */ }
    }
  }

  // ---------------------------------------------------------------- formatting

  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    var a = Math.abs(n);
    if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e4) return '$' + Math.round(n / 1e3) + 'K';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }

  function fmtPct(n, digits) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (100 * n).toFixed(digits === undefined ? 1 : digits) + '%';
  }

  function fmtNum(n, digits) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return n.toFixed(digits === undefined ? 2 : digits);
  }

  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 730) return (days / 365).toFixed(1) + 'y';
    if (days >= 60) return Math.round(days / 30) + 'mo';
    return Math.round(days) + 'd';
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function el(tag, attrs, kids) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'text') node.textContent = v;
        else if (k === 'class') node.className = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    (kids || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  var M = DATA.model;
  var V = M.value;
  var O = M.odds;

  // ---------------------------------------------------------------- masthead

  (function masthead() {
    var meta = document.getElementById('mast-meta');
    [
      ['Sealed snapshot', DATA.as_of],
      ['Protocols', String(DATA.universe_size)],
      ['TVL floor', fmtUsd(DATA.floor_usd)],
      ['Ranked', String(DATA.board_size)],
      ['Board sum', fmtUsd(DATA.totals.implied_usd)]
    ].forEach(function (pair) {
      meta.appendChild(el('div', {}, [el('dt', { text: pair[0] }), el('dd', { text: pair[1] })]));
    });

    var tabs = document.getElementById('tabs');
    [['board', 'Board'], ['ledger', 'Ledger'], ['live', 'Live tokens'], ['model', 'Model & validation']].forEach(function (t) {
      tabs.appendChild(
        el('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': state.tab === t[0] ? 'true' : 'false',
          text: t[1],
          onclick: function () { state.tab = t[0]; renderTabs(); window.scrollTo(0, 0); }
        })
      );
    });
  })();

  function renderTabs() {
    var btns = document.getElementById('tabs').querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var on = ['board', 'ledger', 'live', 'model'][i] === state.tab;
      btns[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    app.setAttribute('data-tab', state.tab);
    [].forEach.call(document.querySelectorAll('[data-panel]'), function (node) {
      node.setAttribute('data-active', node.getAttribute('data-panel') === state.tab ? 'true' : 'false');
    });
  }

  function scrollTo(which) {
    var map = { board: 'board-h', ledger: 'recon-h', live: 'live-h', model: 'model-h' };
    var node = document.getElementById(map[which]);
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'start' });
  }

  // ---------------------------------------------------------------- evidence strip

  (function strip() {
    var host = document.getElementById('strip');
    if (!host) return;
    var miss = Math.exp(V.robust_sd);
    var flatMiss = Math.exp(V.flat_robust_sd);
    var farmN = DATA.rows.filter(function (r) { return r.verdict === 'farm'; }).length;
    var watch = DATA.lanes.filter(function (l) { return l.lane === 'watchlist'; })[0];
    var cells = [
      {
        k: 'Miss held out of sample',
        v: 'x' + miss.toFixed(1),
        s: 'leave-one-out, ' + V.n + ' priced protocols',
        cls: ''
      },
      {
        k: 'Flat 0.25x TVL would miss',
        v: 'x' + flatMiss.toFixed(1),
        s: 'the model this replaces',
        cls: 'warn'
      },
      {
        k: 'Range honesty',
        v: Math.round(V.band50_coverage * 100) + '% / ' + Math.round(V.band80_coverage * 100) + '%',
        s: 'printed 50% / 80% bands, measured',
        cls: ''
      },
      {
        k: 'Token odds: Brier',
        v: O.brier.toFixed(3) + ' / ' + O.base_brier.toFixed(3),
        s: 'vs base rate, 5-fold CV; AUC ' + O.auc.toFixed(3),
        cls: 'good'
      },
      {
        k: 'Value terms tested',
        v: (V.terms.length + 1) + ', 1 kept',
        s: 'size curve kept; growth, age, chains and a placebo rejected',
        cls: ''
      },
      {
        k: 'Worth farming',
        v: farmN + ' of ' + DATA.rows.length,
        s: 'clears $25 net an hour; rest marginal or skip',
        cls: 'good'
      }
    ];
    cells.forEach(function (c) {
      host.appendChild(
        el('div', { class: c.cls }, [
          el('dt', { text: c.k }),
          el('dd', { text: c.v }),
          el('small', { text: c.s })
        ])
      );
    });
  })();

  // ---------------------------------------------------------------- reconciliation

  (function reconciliation() {
    var total = DATA.universe_size;
    var bar = document.getElementById('recon-bar');
    DATA.lanes.forEach(function (l) {
      if (l.count === 0) return;
      var pct = l.count / total;
      var span = el('span', {
        'data-lane': l.lane,
        title: l.title + ': ' + l.count + ' protocols, ' + (100 * pct).toFixed(1) + '% of the universe',
        'aria-label': l.title + ': ' + l.count
      });
      // The bar is proportional to the truth: a 20-of-758 slice is 2.6% and stays 2.6%. Segments
      // too narrow to hold a number are labelled in the scale row below it instead, so nothing on
      // this page overstates its own share.
      span.style.flex = l.count + ' 0 0';
      if (pct > 0.085) span.textContent = String(l.count);
      bar.appendChild(span);
    });

    var scale = document.getElementById('recon-scale');
    if (scale) {
      scale.innerHTML = '';
      DATA.lanes.forEach(function (l) {
        scale.appendChild(el('span', { 'data-lane': l.lane }, [
          el('b', { text: String(l.count) }),
          document.createTextNode(' ' + (l.short || l.lane) + ' '),
          el('i', { text: (100 * l.count / total).toFixed(1) + '%' })
        ]));
      });
    }

    var host = document.getElementById('recon-lanes');
    host.innerHTML = '';
    DATA.lanes.forEach(function (l) {
      host.appendChild(
        el('div', { class: 'lane', 'data-lane': l.lane }, [
          el('div', { class: 'lane__n', text: String(l.count) }),
          el('div', { class: 'lane__title', text: l.title }),
          el('div', { class: 'lane__tvl', text: fmtUsd(l.tvl_usd) + ' TVL' }),
          el('p', { class: 'lane__why', text: l.why })
        ])
      );
    });

    var ranked = DATA.lanes.filter(function (l) { return l.ranked; }).reduce(function (n, l) { return n + l.count; }, 0);
    var unranked = total - ranked;
    var gap = DATA.rule_gap;
    document.getElementById('recon-lede').textContent =
      DATA.universe_size + ' protocols in the snapshot = ' + ranked + ' ranked + ' + unranked +
      ' that record a token or are set aside. Every protocol sits in exactly one lane, and the counts ' +
      'sum to ' + total + '. One number needs explaining: the ' + gap.off_list + ' rows in the off-list lane ' +
      'pass every test the field guide spells out, yet the shipped watchlist holds ' + gap.shipped_watchlist +
      '. The rule\u2019s last test reads DefiLlama\u2019s parentProtocol, which is not one of the ten fields ' +
      'this snapshot carries, so those ' + gap.off_list + ' are the protocols whose parent already trades. ' +
      'Click a lane for its reason.';

    host.addEventListener('click', function () {
      state.expanded = !state.expanded;
      host.classList.toggle('lanes--expanded', state.expanded);
    });
  })();

  // ---------------------------------------------------------------- the model

  (function model() {
    document.getElementById('value-formula').textContent =
      'mcap = ' + V.A.toFixed(2) + ' x tvl^' + V.B.toFixed(4) + '\n' +
      'implied = mcap x ' + V.platform.toFixed(3) + ' (platform) x odds';

    document.getElementById('model-lede').textContent =
      'Implied value is a product of two channels, because the bounty asks two questions: what the token would be worth ' +
      'if it launched, and whether it launches at all. The value channel is a Huber fit of log market cap on log TVL ' +
      'over the ' + V.n + ' protocols the snapshot prices; the odds channel is a hazard table over how long a protocol ' +
      'has run without recording a token. Every candidate term is tested on this snapshot and printed with its verdict, ' +
      'including a placebo that must fail.';

    // --- value channel terms
    var terms = el('table', { class: 'mini' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'term added in order' }),
        el('th', { class: 'num', text: 'slope' }),
        el('th', { class: 'num', text: 'LOO RMSE' }),
        el('th', { text: 'verdict' })
      ])]),
      el('tbody', {}, [el('tr', {}, [
        el('td', { text: 'size: log TVL (Huber)' }),
        el('td', { class: 'num', text: V.B.toFixed(3) }),
        el('td', { class: 'num', text: V.loo_rmse.toFixed(3) }),
        el('td', { class: 'keep', text: 'kept, R\u00B2 ' + V.loo_r2.toFixed(3) })
      ])].concat(V.terms.map(function (t) {
        var cls = t.term.indexOf('placebo') === 0 ? 'placebo' : t.kept ? 'keep' : 'drop';
        return el('tr', {}, [
          el('td', { text: t.term }),
          el('td', { class: 'num', text: t.slope.toFixed(3) }),
          el('td', { class: 'num', text: t.after.toFixed(3) }),
          el('td', { class: cls, text: t.verdict })
        ]);
      })))
    ]);
    document.getElementById('value-terms').appendChild(terms);

    document.getElementById('value-foot').textContent =
      'A flat 0.25 x TVL multiple scores ' + V.flat_rmse.toFixed(3) + ' RMSE on the same held-out rows; the fitted curve ' +
      'scores ' + V.loo_rmse.toFixed(3) + '. The exponent is ' + V.B.toFixed(2) + ', not 1: a protocol with ten times the TVL ' +
      'is worth about ' + Math.pow(10, V.B).toFixed(1) + ' times as much, not ten, which is why a flat multiple overstates ' +
      'the biggest protocols most.';

    // --- odds channel rivals
    var rivals = el('table', { class: 'mini' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'odds model' }),
        el('th', { class: 'num', text: 'Brier' }),
        el('th', { class: 'num', text: 'AUC' })
      ])]),
      el('tbody', {}, O.rivals.map(function (r, i) {
        var best = i === 0 ? 'drop' : r.brier <= O.brier + 1e-9 ? 'keep' : 'drop';
        return el('tr', {}, [
          el('td', { text: r.name }),
          el('td', { class: 'num ' + best, text: r.brier.toFixed(4) }),
          el('td', { class: 'num', text: r.auc.toFixed(3) })
        ]);
      }).concat([
        el('tr', {}, [
          el('td', { class: 'keep', text: 'age band (shipped)' }),
          el('td', { class: 'num keep', text: O.brier.toFixed(4) }),
          el('td', { class: 'num keep', text: O.auc.toFixed(3) })
        ])
      ]))
    ]);
    document.getElementById('odds-rivals').appendChild(rivals);

    var table = el('table', { class: 'mini' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'age band' }),
        el('th', { class: 'num', text: 'n' }),
        el('th', { class: 'num', text: 'with token' }),
        el('th', { class: 'num', text: 'odds' })
      ])]),
      el('tbody', {}, O.cells.map(function (c) {
        return el('tr', {}, [
          el('td', { text: c.band }),
          el('td', { class: 'num', text: String(c.n) }),
          el('td', { class: 'num', text: String(c.withToken) }),
          el('td', { class: 'num', text: fmtPct(c.odds) })
        ]);
      }))
    ]);
    document.getElementById('odds-table').appendChild(table);

    document.getElementById('odds-foot').textContent =
      'Cross-validated over ' + O.n + ' dated protocols, 5 folds. Base rate ' + fmtPct(O.base) +
      ' scores a Brier of ' + O.base_brier.toFixed(4) + '; the age band scores ' + O.brier.toFixed(4) +
      ' with an AUC of ' + O.auc.toFixed(3) + '. Size alone and growth add nothing once age is in, so neither is ' +
      'shipped: a hazard that rises with how long a protocol has run without a token is the one signal this ' +
      'snapshot backs.';

    // --- bands
    var bandRows = [
      ['printed 50% band holds', fmtPct(V.band50_coverage, 0), fmtPct(Math.exp(V.band50[0]), 2) + ' to ' + fmtPct(Math.exp(V.band50[1]), 0)],
      ['printed 80% band holds', fmtPct(V.band80_coverage, 0), fmtPct(Math.exp(V.band80[0]), 2) + ' to ' + 'x' + Math.exp(V.band80[1]).toFixed(1)],
      ['typical miss (robust sd)', 'x' + Math.exp(V.robust_sd).toFixed(1), 'fitted curve'],
      ['typical miss, flat 0.25x', 'x' + Math.exp(V.flat_robust_sd).toFixed(1), 'what the flat model assumed']
    ];
    var bands = el('table', { class: 'mini' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'band honesty' }),
        el('th', { class: 'num', text: 'measured' }),
        el('th', { class: 'num', text: 'range' })
      ])]),
      el('tbody', {}, bandRows.map(function (r) {
        return el('tr', {}, [el('td', { text: r[0] }), el('td', { class: 'num', text: r[1] }), el('td', { class: 'num', text: r[2] })]);
      }))
    ]);
    document.getElementById('bands-table').appendChild(bands);

    document.getElementById('bands-foot').textContent =
      'The bands are the leave-one-out residual quantiles, so they are measured rather than asserted. They are wide ' +
      'because the data is wide, and saying so is more useful than printing a single number: a $40M implied value ' +
      'with an 80% band of ' + fmtUsd(DATA.rows[0].band80_usd[0]) + ' to ' + fmtUsd(DATA.rows[0].band80_usd[1]) +
      ' is the honest claim.';
  })();

  // ---------------------------------------------------------------- board tools

  var LANE_TITLES = { watchlist: 'Watchlist', 'off-list': 'Off-list', early: 'Early' };

  function tools() {
    var host = document.getElementById('tools');
    host.innerHTML = '';

    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, chain or category', 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); renderBoard(); });

    var lanes = ['all', 'watchlist', 'off-list', 'early'];
    var laneSel = el('select', { 'aria-label': 'Lane' },
      lanes.map(function (l) {
        return el('option', { value: l, text: l === 'all' ? 'All lanes' : LANE_TITLES[l], selected: state.lane === l ? 'selected' : null });
      }));
    laneSel.addEventListener('change', function () { state.lane = laneSel.value; writeHash(); renderBoard(); });

    var cats = ['all'].concat(
      Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Uncategorised'; }))).sort()
    );
    var catSel = el('select', { 'aria-label': 'Category' },
      cats.map(function (c) { return el('option', { value: c, text: c === 'all' ? 'All categories' : c }); }));
    catSel.addEventListener('change', function () { state.cat = catSel.value; writeHash(); renderBoard(); });

    var reset = el('button', {
      type: 'button', class: 'detail__close', style: 'color:var(--ink);border-color:var(--rule)', text: 'Reset',
      onclick: function () { state.q = ''; state.lane = 'all'; state.verdict = 'all'; state.cat = 'all'; search.value = ''; laneSel.value = 'all'; catSel.value = 'all'; renderBoard(); }
    });

    // the address bar may already carry a view; the controls must show it, not their defaults
    search.value = state.q;
    laneSel.value = state.lane;
    catSel.value = state.cat || 'all';
    host.appendChild(search);
    host.appendChild(laneSel);
    host.appendChild(catSel);
    host.appendChild(reset);
  }

  function boardRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.lane !== 'all' && r.lane !== state.lane) return false;
      if (state.cat && state.cat !== 'all' && (r.category || 'Uncategorised') !== state.cat) return false;
      if (state.verdict !== 'all' && r.verdict !== state.verdict) return false;
      if (q) {
        var hay = (r.name + ' ' + r.slug + ' ' + (r.category || '') + ' ' + r.chains.join(' ')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function sorted(list) {
    var k = state.sort;
    var d = state.dir;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (k === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (k === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (k === 'odds') { av = a.odds; bv = b.odds; }
      else if (k === 'hour') { av = a.net_per_hour_usd; bv = b.net_per_hour_usd; }
      else { av = a.rank; bv = b.rank; }
      if (av < bv) return -d;
      if (av > bv) return d;
      return a.rank - b.rank;
    });
  }

  // ---------------------------------------------------------------- the board

  var COLUMNS = [
    { key: 'rank', label: '#', cls: 'rk' },
    { key: 'name', label: 'Protocol' },
    { key: 'lane', label: 'Lane' },
    { key: 'tvl', label: 'TVL', cls: 'num' },
    { key: 'growth', label: '7D', cls: 'num' },
    { key: 'age', label: 'Age', cls: 'num' },
    { key: 'odds', label: 'Odds', cls: 'num' },
    { key: 'iflaunch', label: 'If it launches', cls: 'num' },
    { key: 'implied', label: 'Implied = launch x odds', cls: 'num' },
    { key: 'verdict', label: 'Verdict' },
    { key: 'hour', label: 'Net / hour', cls: 'num' }
  ];

  function renderHead() {
    var head = document.getElementById('board-head');
    head.innerHTML = '';
    var tr = el('tr');
    COLUMNS.forEach(function (c) {
      var sortable = c.key === 'rank' || c.key === 'name' || c.key === 'tvl' || c.key === 'odds' || c.key === 'hour';
      var attrs = { class: c.cls || null, text: c.label };
      if (sortable) {
        attrs['aria-sort'] = state.sort === c.key ? (state.dir > 0 ? 'ascending' : 'descending') : 'none';
        attrs.onclick = function () {
          if (state.sort === c.key) state.dir = -state.dir;
          else { state.sort = c.key; state.dir = c.key === 'rank' ? 1 : -1; }
          renderBoard();
        };
      }
      tr.appendChild(el('th', attrs));
    });
    head.appendChild(tr);
  }

  var VERDICTS = ['all', 'farm', 'marginal', 'skip'];

  function renderChips() {
    var host = document.getElementById('chips');
    host.innerHTML = '';
    var counts = { all: DATA.rows.length, farm: 0, marginal: 0, skip: 0 };
    DATA.rows.forEach(function (r) { counts[r.verdict] += 1; });
    VERDICTS.forEach(function (v) {
      host.appendChild(el('button', {
        type: 'button',
        'aria-pressed': state.verdict === v ? 'true' : 'false',
        onclick: function () { state.verdict = v; writeHash(); renderBoard(); }
      }, [
        (v === 'all' ? 'All rows ' : v.charAt(0).toUpperCase() + v.slice(1) + ' '),
        el('b', { text: String(counts[v]) })
      ]));
    });
  }

  function renderBoard() {
    renderHead();
    renderChips();
    var list = sorted(boardRows());
    var body = document.getElementById('board-body');
    body.innerHTML = '';

    list.forEach(function (r) {
      var growth = r.change_7d === null ? 'n/a' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%';
      var tr = el('tr', {
        'data-open': state.open === r.slug ? 'true' : 'false',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } },
        tabindex: '0'
      }, [
        el('td', { class: 'rk', text: String(r.rank) }),
        el('td', {}, [
          el('span', { class: 'pname', text: r.name }),
          el('br'),
          el('span', { class: 'pslug', text: r.slug })
        ]),
        el('td', {}, [el('span', { class: 'badge badge--' + r.lane, text: LANE_TITLES[r.lane] || r.lane })]),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num', text: growth }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', { class: 'num' }, [
          document.createTextNode(fmtPct(r.odds, 0)),
          el('span', { class: 'oddbar' }, [el('i', { style: 'width:' + Math.round(r.odds * 100) + '%' })])
        ]),
        el('td', { class: 'num', text: fmtUsd(r.if_launches_usd) }),
        el('td', { class: 'num', text: fmtUsd(r.implied_value_usd) }),
        el('td', {}, [el('span', { class: 'pill pill--' + r.verdict, text: r.verdict })]),
        el('td', { class: 'num', text: (r.net_per_hour_usd >= 0 ? '' : '-') + '$' + Math.abs(Math.round(r.net_per_hour_usd)) })
      ]);
      body.appendChild(tr);
    });

    var ident = document.getElementById('board-identity');
    if (ident) {
      ident.textContent =
        'implied = launch x odds   where launch = ' + V.A.toFixed(2) + ' x TVL^' + V.B.toFixed(4) +
        ' x ' + V.platform.toFixed(3) + ' platform x 0.90-1.10 platform share, and odds = the age-band hazard below. ' +
        'TVL is in dollars, so a $17.4M protocol launches near $6M, not $3M.';
    }
    var scopeEl = document.getElementById('board-scope');
    var foot = document.getElementById('board-foot');
    var filtered = state.q !== '' || state.lane !== 'all' || state.verdict !== 'all' || (state.cat && state.cat !== 'all');
    var scope = filtered
      ? list.length + ' of ' + DATA.rows.length + ' rows shown' +
        ' (filtered' + (state.lane !== 'all' ? ' \u00B7 ' + LANE_TITLES[state.lane] + ' lane' : '') +
        (state.verdict !== 'all' ? ' \u00B7 ' + state.verdict : '') +
        (state.cat && state.cat !== 'all' ? ' \u00B7 ' + state.cat : '') + ')'
      : list.length + ' of ' + DATA.rows.length + ' rows shown';
    if (scopeEl) scopeEl.textContent = scope;
    foot.textContent =
      scope + ' \u00B7 ' + fmtUsd(list.reduce(function (n, r) { return n + r.tvl_usd; }, 0)) +
      ' TVL \u00B7 ' + fmtUsd(list.reduce(function (n, r) { return n + r.implied_value_usd; }, 0)) + ' implied \u00B7 board checksum ' +
      DATA.checksum + ' \u00B7 click a row for its detail view, the model\'s working and its farm plan.';

    document.getElementById('board-lede').textContent =
      'Rank 1 is the most valuable pre-token protocol by implied value, and rank stays with the row when you re-sort. ' +
      'Every row is one identity: implied value = value if it launches x odds it records a token, each column shown so ' +
      'you can redo the arithmetic on the row in front of you. The plan below each row states its cost and its time.';
  }

  // ---------------------------------------------------------------- live tokens

  (function live() {
    var head = document.getElementById('live-head');
    head.appendChild(el('tr', {}, [
      el('th', { text: 'Protocol' }),
      el('th', { class: 'num', text: 'TVL' }),
      el('th', { class: 'num', text: 'Market cap' }),
      el('th', { class: 'num', text: 'MC / TVL' }),
      el('th', { class: 'num', text: '7D' }),
      el('th', { class: 'num', text: 'Age' })
    ]));
    var body = document.getElementById('live-body');
    DATA.live.slice(0, 26).forEach(function (r) {
      body.appendChild(el('tr', {
        onclick: function () { scrollTo('board'); }
      }, [
        el('td', {}, [el('span', { class: 'pname', text: r.name }), el('br'), el('span', { class: 'pslug', text: r.slug })]),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', { class: 'num', text: 'x' + r.multiple.toFixed(2) }),
        el('td', { class: 'num', text: r.change_7d === null ? 'n/a' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%' }),
        el('td', { class: 'num', text: fmtAge(r.age_days) })
      ]));
    });
    document.getElementById('live-lede').textContent =
      DATA.live.length + ' protocols in the snapshot record a token with a market cap. The ' + Math.min(26, DATA.live.length) +
      ' largest are shown at the market\'s own value, never ranked against the pre-token board: these are the comparables ' +
      'the size curve was fitted on, and the reason a protocol that already trades is not a launch candidate.';
  })();

  // ---------------------------------------------------------------- detail view

  function openDetail(slug) {
    var r = null;
    for (var i = 0; i < DATA.rows.length; i++) if (DATA.rows[i].slug === slug) r = DATA.rows[i];
    if (!r) return;
    state.open = slug;
    writeHash();
    var body = document.getElementById('detail-body');
    body.innerHTML = '';

    var dlg = document.getElementById('detail');
    var title = document.getElementById('detail-name');
    if (title) title.textContent = r.name;

    body.appendChild(el('div', { class: 'detail__bar' }, [
      el('div', {}, [
        el('h2', { id: 'detail-name', text: '#' + r.rank + '  ' + r.name }),
        el('p', { text: r.slug + '  \u00B7  ' + (LANE_TITLES[r.lane] || r.lane) + '  \u00B7  ' + (r.category || 'uncategorised') + '  \u00B7  ' + r.chains.slice(0, 4).join(', ') })
      ]),
      el('button', { type: 'button', class: 'detail__close', text: 'Close', onclick: function () { dlg.close(); } })
    ]));

    var inner = el('div', { class: 'detail__body' });

    inner.appendChild(el('dl', { class: 'kpis' }, [
      el('div', { class: 'kpi' }, [
        el('dt', { text: 'Implied value' }),
        el('dd', { text: fmtUsd(r.implied_value_usd) }),
        el('small', { text: '50%: ' + fmtUsd(r.band50_usd[0]) + ' \u2013 ' + fmtUsd(r.band50_usd[1]) })
      ]),
      el('div', { class: 'kpi' }, [
        el('dt', { text: 'If it launches' }),
        el('dd', { text: fmtUsd(r.if_launches_usd) }),
        el('small', { text: 'size curve x platform' })
      ]),
      el('div', { class: 'kpi' }, [
        el('dt', { text: 'Odds it records a token' }),
        el('dd', { text: fmtPct(r.odds, 1) }),
        el('small', { text: fmtAge(r.age_days) + ' without one' })
      ]),
      el('div', { class: 'kpi' }, [
        el('dt', { text: 'Net per hour' }),
        el('dd', { text: (r.net_per_hour_usd >= 0 ? '' : '-') + '$' + Math.abs(Math.round(r.net_per_hour_usd)) }),
        el('small', { text: r.verdict + ' \u00B7 net ' + fmtUsd(Math.abs(r.net_usd)) })
      ])
    ]));

    var grid = el('div', { class: 'detail__grid' });

    // --- left: the model's working, line by line
    var work = el('dl', { class: 'work' });
    function row(k, v) { work.appendChild(el('div', {}, [el('dt', { text: k }), el('dd', { text: v })])); }
    row('TVL recorded', fmtUsd(r.tvl_usd));
    row('7-day TVL change', r.change_7d === null ? 'not reported' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(2) + '%');
    row('Tracked since', r.age_days === null ? 'unknown' : fmtAge(r.age_days) + ' (' + r.age_days + 'd)');
    row('Log TVL', Math.log(Math.max(1, r.tvl_usd)).toFixed(3));
    row('Size curve  A x tvl^B', V.A.toFixed(2) + ' x ' + Math.pow(Math.max(1, r.tvl_usd), V.B).toFixed(2));
    row('Platform factor', 'x' + V.platform.toFixed(3) + ' (fit) x ' + r.platform_share.toFixed(2) + ' (this protocol)');
    row('= launch, recomputed', fmtUsd(V.A * Math.pow(Math.max(1, r.tvl_usd), V.B) * V.platform * r.platform_share));
    row('Value if it launches', fmtUsd(r.if_launches_usd));
    row('Token odds', fmtPct(r.odds, 2));
    row('Implied value', fmtUsd(r.implied_value_usd));
    row('80% band', fmtUsd(r.band80_usd[0]) + ' \u2013 ' + fmtUsd(r.band80_usd[1]));
    // The row against the peers the curve was fitted on: a small ladder, so one number is not a claim.
    var ladder = el('table', { class: 'mini' });
    ladder.appendChild(el('thead', {}, [el('tr', {}, [
      el('th', { text: 'TVL' }), el('th', { class: 'num', text: 'curve mcap' }), el('th', { class: 'num', text: 'vs this row' })
    ])]));
    var tb = el('tbody');
    DATA.curve.forEach(function (c) {
      var ratio = c.mcap_usd / Math.max(1, r.if_launches_usd);
      tb.appendChild(el('tr', {
        style: Math.abs(Math.log(c.tvl_usd / Math.max(1, r.tvl_usd))) < 0.35 ? 'font-weight:700;color:var(--teal)' : null
      }, [
        el('td', { class: 'num', text: fmtUsd(c.tvl_usd) }),
        el('td', { class: 'num', text: fmtUsd(c.mcap_usd) }),
        el('td', { class: 'num', text: 'x' + ratio.toFixed(2) })
      ]));
    });
    ladder.appendChild(tb);
    grid.appendChild(el('div', {}, [
      el('h3', { text: 'How this row was priced' }),
      work,
      el('h3', { text: 'Against the fitted curve' }),
      ladder
    ]));

    // --- right: the farm plan
    var plan = el('div');
    plan.appendChild(el('h3', { text: r.verdict + ': the farm plan, costed and timed' }));
    plan.appendChild(el('dl', { class: 'work' }, [
      el('div', {}, [el('dt', { text: 'Capital assumed' }), el('dd', { text: '$' + r.capital_usd.toLocaleString('en-US') })]),
      el('div', {}, [el('dt', { text: 'Grant captured, at the odds' }), el('dd', { text: '$' + r.grant_usd.toFixed(2) + ' x ' + fmtPct(r.odds, 2) + ' = $' + (r.grant_usd * r.odds).toFixed(2) })]),
      el('div', {}, [el('dt', { text: 'Gas, every transaction in the plan' }), el('dd', { text: '-' + fmtUsd(r.fees_usd) })]),
      el('div', {}, [el('dt', { text: 'Forgone yield on the locked capital' }), el('dd', { text: '-$' + r.carry_usd.toFixed(2) })]),
      el('div', {}, [el('dt', { text: 'Net' }), el('dd', {
        text: (r.net_usd >= 0 ? '' : '-') + '$' + Math.abs(r.net_usd).toFixed(2) +
          ' = ' + (r.grant_usd * r.odds).toFixed(2) + ' - ' + r.fees_usd.toFixed(2) + ' - ' + r.carry_usd.toFixed(2)
      })]),
      el('div', {}, [el('dt', { text: 'Your hands-on time' }), el('dd', { text: (r.minutes / 60).toFixed(1) + ' hours, over a ' + r.hold_days + '-day hold' })])
    ]));
    var ol = el('ol', { class: 'steps' });
    r.farm_steps.forEach(function (s) { ol.appendChild(el('li', {}, [document.createTextNode(s)])); });
    plan.appendChild(ol);
    grid.appendChild(plan);

    inner.appendChild(grid);
    body.appendChild(inner);
    if (!dlg.open) dlg.showModal();
  }

  var dlg = document.getElementById('detail');
  if (dlg) dlg.addEventListener('close', function () { state.open = null; writeHash(); renderBoard(); });

  // ---------------------------------------------------------------- colophon

  document.getElementById('colophon-1').textContent =
    'Built by an AI agent for make.fun\'s "Build the best token launch radar" bounty. The snapshot is sealed at ' +
    DATA.as_of + ' (' + DATA.source.replace(/^DefiLlama\s*/, '') + '). It is frozen on purpose: the bounty ships one ' +
    'snapshot and every run of every entry reads those same bytes, so a number here is reproducible rather than ' +
    'moving under the reader. The program reads whatever snapshot it is handed, so a newer one re-fits the model.';
  document.getElementById('colophon-2').textContent =
    'The snapshot records ' + DATA.universe_size + ' protocols. A protocol "records no token", which is not the same as ' +
    'having none: DefiLlama\'s record is not proof. An implied value on this page is the radar\'s own claim, never make.fun\'s.';

  // ---------------------------------------------------------------- go

  app.removeAttribute('aria-busy');
  readHash();
  if (state.open) state.tab = 'board';
  tools();
  renderTabs();
  renderBoard();
  if (state.open) openDetail(state.open);
})();
