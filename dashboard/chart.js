/* Reads data/prices.csv, data/routes.json and data/runs.csv at load and renders
   one chart per route. No build step: the price workflow commits those files
   weekly, and Pages republishes them. Every one of them has to be staged into
   _site/data by the deploy step, or it 404s here and the page quietly loses
   whatever it carried -- runs.csv is what draws the NA gaps. */

const CANDIDATES = ["data/", "../data/"]; // deployed layout, then local checkout

async function firstThatLoads(name) {
  for (const base of CANDIDATES) {
    try {
      const response = await fetch(base + name, { cache: "no-store" });
      if (response.ok) return await response.text();
    } catch (_) { /* try the next base */ }
  }
  throw new Error(`could not load ${name} from ${CANDIDATES.join(" or ")}`);
}

/* Minimal CSV reader. The writer is Python's csv module, so quoted fields with
   embedded commas are possible in booking_url and in fare_notes. */
function parseCsv(text) {
  const rows = [];
  let field = "", row = [], quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; }
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch !== "\r") field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows.shift();
  return rows
    .filter((r) => r.length === header.length)
    .map((r) => Object.fromEntries(header.map((k, i) => [k, r[i]])));
}

/* Whole-party rows only. Single-adult split-booking probes live in the same
   file at a fraction of the price and would flatten every chart. Matched on
   seats: the party books route.seats of them, a probe books one. */
function partyRows(rows, route) {
  return rows.filter((r) => r.route_id === route.id && Number(r.seats) === route.seats);
}

function dailyMinimum(rows) {
  const byDay = new Map();
  for (const row of rows) {
    const day = row.observed_at.slice(0, 10);
    const price = Number(row.total_price);
    if (!Number.isFinite(price)) continue;
    if (!byDay.has(day) || price < byDay.get(day)) byDay.set(day, price);
  }
  return [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function movingAverage(series, window) {
  return series.map(([, value], i) => {
    if (value === null) return null;                 // no data, no average
    const slice = series
      .slice(Math.max(0, i - window + 1), i + 1)
      .filter(([, v]) => v !== null);
    return slice.length ? slice.reduce((sum, [, v]) => sum + v, 0) / slice.length : null;
  });
}

/* Days the tracker ran but got nothing. Drawn as gaps rather than dropped, so a
   blind stretch is visible instead of looking like flat prices. */
function naDaysFor(runs, routeId) {
  const mine = runs.filter((r) => r.route_id === routeId);
  // A day is only blind if nothing succeeded on it. A route can run twice in a
  // day -- an NA when the allowance ran short, then an ok on a re-run -- and
  // counting the failure alone reports a day with data as a day without.
  const answered = new Set(
    mine.filter((r) => r.status === "ok").map((r) => r.observed_at.slice(0, 10))
  );
  return new Set(
    mine
      .filter((r) => r.status !== "ok")
      .map((r) => r.observed_at.slice(0, 10))
      .filter((day) => !answered.has(day))
  );
}

function mergeSeries(priced, naDays) {
  const byDay = new Map(priced);
  for (const day of naDays) if (!byDay.has(day)) byDay.set(day, null);
  return [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function esc(text) {
  return String(text === null || text === undefined ? "" : text).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

/* Google's search response carries no fare-brand field -- the Booking Options
   endpoint has one and costs a search per itinerary -- so the attribute strings
   it does return are the only free signal. Deliberately narrow: "Checked
   baggage for a fee" is normal on a main-cabin fare, and flagging that would
   make the column mean nothing. */
const RESTRICTED = /basic economy|carry-on bag not included|no carry-on/i;
/* What a live response actually returns on these routes. Not a Basic Economy
   marker, but for seven people a checked-bag fee each way is real money, so it
   is worth surfacing rather than collapsing into "no flag". */
const BAG_FEE = /checked baggage for a fee/i;

/* Whether a fare can clear this route's bar. Mirrors analysis.with_bag_basis:
   a bag_inclusive bar is only cleared by a fare Google states carries a cabin
   bag, so Basic and unknown both fall out. Without this the card went green on
   a Basic fare the alerter had already, correctly, ignored. */
function countsForBar(route, notes) {
  if (route.threshold_basis !== "bag_inclusive") return true;
  const text = (notes || "").toLowerCase();
  return !text.includes("carry-on bag not included") && BAG_FEE.test(text);
}

/* The cheapest fare on a pattern's newest priced day that its basis admits, or
   null. This, not the raw cheapest, is what decides the green. */
function latestQualifying(rows, route) {
  const party = partyRows(rows, route);
  const newest = party.map((r) => r.observed_at.slice(0, 10)).sort().pop();
  const prices = party
    .filter((r) => r.observed_at.startsWith(newest) && countsForBar(route, r.fare_notes))
    .map((r) => Number(r.total_price))
    .filter(Number.isFinite);
  return prices.length ? Math.min(...prices) : null;
}

const money = (value, currency) =>
  new Intl.NumberFormat(undefined, {
    style: "currency", currency, maximumFractionDigits: 0,
  }).format(value);

function statBlock(label, value, tone) {
  return `<div class="stat"><span class="k">${label}</span>
          <span class="v ${tone || ""}">${value}</span></div>`;
}

function describe(route) {
  if (route.depart) return `${route.depart} to ${route["return"] || "one way"}`;
  if (route.window) {
    return `${route.window.earliest} to ${route.window.latest}, ${route.window.nights} nights`;
  }
  return "";
}

/* Everything observed on the most recent day we checked, plus what the same
   departure cost on the pull before it. The chart answers "is this route moving";
   this answers "which departure moved", which is the one you act on. */
function latestPull(rows, route) {
  const mine = rows.filter((r) => r.route_id === route.id);
  if (!mine.length) return null;
  const day = mine.map((r) => r.observed_at.slice(0, 10)).sort().pop();
  const todays = mine.filter((r) => r.observed_at.startsWith(day));

  // Seats, like partyRows. These were left on the old adults/children/infants
  // columns when the schema changed, so every comparison was NaN === undefined
  // and no departure was ever recognised as a party fare: the pull tables went
  // silently empty rather than erroring.
  const isParty = (r) => Number(r.seats) === route.seats;
  const isSingle = (r) => Number(r.seats) === 1;

  // departure -> day -> cheapest party fare, so the previous pull is a lookup
  // rather than a rescan. Keyed by day because a run writes several rows.
  const partyHistory = new Map();
  for (const row of mine) {
    if (!isParty(row)) continue;
    const price = Number(row.total_price);
    if (!Number.isFinite(price)) continue;
    if (!partyHistory.has(row.depart_date)) partyHistory.set(row.depart_date, new Map());
    const days = partyHistory.get(row.depart_date);
    const seen = row.observed_at.slice(0, 10);
    if (!days.has(seen) || price < days.get(seen)) days.set(seen, price);
  }

  const byDeparture = new Map();
  for (const row of todays) {
    const key = row.depart_date;
    if (!byDeparture.has(key)) {
      byDeparture.set(key, { depart: key, return_date: row.return_date });
    }
    const entry = byDeparture.get(key);
    const price = Number(row.total_price);
    if (!Number.isFinite(price)) continue;
    if (isParty(row) && (entry.party === undefined || price < entry.party)) {
      entry.party = price;
      entry.carrier = row.carrier;
      entry.stops = row.stops === "" ? null : Number(row.stops);
      // Belongs to this fare, not to the departure: a cheaper quote found later
      // has its own search URL and its own attributes.
      entry.booking_url = row.booking_url;
      entry.fare_notes = row.fare_notes;
    }
    if (isSingle(row) && (entry.single === undefined || price < entry.single)) {
      entry.single = price;
    }
  }
  // The previous pull is the last day before this one that priced this exact
  // departure -- not simply the day before, which may have been an NA or may
  // never have covered this date at all.
  for (const entry of byDeparture.values()) {
    const days = partyHistory.get(entry.depart);
    if (!days) continue;
    const earlier = [...days.keys()].filter((d) => d < day).sort().pop();
    if (earlier === undefined) continue;
    entry.prev = days.get(earlier);
    entry.prevDay = earlier;
  }

  const departures = [...byDeparture.values()]
    .filter((e) => e.party !== undefined)
    .sort((a, b) => a.depart.localeCompare(b.depart));
  return departures.length ? { day, departures } : null;
}

/* Appends into the pattern's own section, under its chart, so a pattern's chart
   and table sit inside one divider. An NA and the fallback table it points to
   are one block: they describe the same pattern and must not be split. */
function renderLatestPull(target, route, rows, runs) {
  const mine = runs.filter((r) => r.route_id === route.id);
  const newest = mine.length ? mine[mine.length - 1] : null;
  const pull = latestPull(rows, route);
  const failed = newest && newest.status !== "ok";
  if (!failed && !pull) return;

  const section = document.createElement("div");
  section.className = "pull";
  const naBlock = failed
    ? `<h3>Most recent pull</h3>
      <p class="when">Checked ${fmtDay(newest.observed_at.slice(0, 10))}</p>
      <p class="na-box"><strong>NA &mdash; no data returned.</strong> ${
        newest.note || newest.status
      }.${
        pull ? ` Last successful pull was ${fmtDay(pull.day)}; its figures are below.` : ""
      }</p>`
    : "";
  if (!pull) {
    section.innerHTML = naBlock;
    target.appendChild(section);
    return;
  }

  const seats = route.seats;
  const cheapest = Math.min(...pull.departures.map((d) => d.party));
  let anyWide = false;
  let anyMove = false;
  let anyBasic = false;
  let anyBagFee = false;

  const body = pull.departures.map((d) => {
    // Two columns, because they answer different questions: the raw probe fare
    // is what one seat costs in the cheapest bucket, and seats x that is the
    // only figure comparable to the party total beside it.
    const split = d.single === undefined ? null : d.single * seats;
    const spread = split === null ? null : d.party - split;
    // A party fare well above N single fares means the cheap bucket no longer
    // holds N seats. That leads the price, so it is the number worth watching.
    const wide = spread !== null && spread > d.party * 0.01;
    if (wide) anyWide = true;
    const stops =
      d.stops === null ? "&mdash;" : d.stops === 0 ? "nonstop" : `${d.stops} stop${d.stops > 1 ? "s" : ""}`;
    const move = d.prev === undefined ? null : d.party - d.prev;
    if (move !== null) anyMove = true;
    const notes = d.fare_notes || "";
    const basic = RESTRICTED.test(notes);
    const bagFee = !basic && BAG_FEE.test(notes);
    if (basic) anyBasic = true;
    if (bagFee) anyBagFee = true;
    const depart = fmtDay(d.depart);
    // The stored URL is the six-seat search that produced this fare, so the
    // link lands on the party price rather than the one-adult one Google shows
    // by default.
    const departCell = d.booking_url
      ? `<a href="${esc(d.booking_url)}" target="_blank" rel="noopener noreferrer">${depart}</a>`
      : depart;
    const classes = [];
    if (d.party <= route.threshold_usd && countsForBar(route, d.fare_notes)) classes.push("beats");
    if (d.party === cheapest) classes.push("best");
    return `<tr class="${classes.join(" ")}">
      <td>${departCell}</td>
      <td>${d.return_date ? fmtDay(d.return_date) : "one way"}</td>
      <td>${money(d.party, route.currency)}</td>
      <td class="${move === null || move === 0 ? "" : move < 0 ? "down" : "up"}">${
        move === null ? "&mdash;" : move === 0 ? "no change"
          : (move > 0 ? "+" : "") + money(move, route.currency)
      }</td>
      <td>${d.single === undefined ? "&mdash;" : money(d.single, route.currency)}</td>
      <td>${split === null ? "&mdash;" : money(split, route.currency)}</td>
      <td class="${wide ? "wide" : ""}">${
        spread === null ? "&mdash;" : (spread >= 0 ? "+" : "") + money(spread, route.currency)
      }</td>
      <td>${d.carrier || "&mdash;"}</td>
      <td>${stops}</td>
      <td class="${basic ? "up" : ""}"${notes ? ` title="${esc(notes)}"` : ""}>${
        basic ? "Basic?" : bagFee ? "Bags $" : notes ? "&middot;&middot;&middot;" : "&mdash;"
      }</td>
    </tr>`;
  }).join("");

  section.innerHTML = `${naBlock}
    <h3${failed ? ' class="after-na"' : ""}>${failed ? "Last successful pull" : "Most recent pull"}</h3>
    <p class="when">Checked ${fmtDay(pull.day)} &middot; ${pull.departures.length} departure(s) priced${
      anyMove ? "" : " &middot; first pull for these departures, so nothing to compare against yet"
    }</p>
    <div class="scroll"><table>
      <thead><tr>
        <th>Depart</th><th>Return</th><th>Party fare</th><th>Since last pull</th>
        <th>Single</th><th>${seats} &times; single</th><th>Spread</th><th>Carrier</th><th>Stops</th>
        <th>Fare</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table></div>
    ${anyBasic
      ? `<p class="legend warn">A fare marked <strong>Basic?</strong> carries an
         attribute like "carry-on bag not included". Google publishes no fare
         brand here, so this is inference from what it does say &mdash; check the
         booking page before assuming six seats together and bags included.</p>`
      : anyBagFee
      ? `<p class="legend"><strong>Bags $</strong> means Google states a checked-bag
         fee on this fare. No Basic Economy attribute appeared, which is not proof
         it is a main-cabin fare, only that Google did not say so. Hover for the
         exact wording. At ${seats} seats a checked bag each way is the difference
         between fares this close together.</p>`
      : ""}
    <p class="legend">${
      anyWide
        ? "A wide spread means the cheap fare bucket no longer holds all " + seats +
          " seats, so the group is being priced up a tier. Cheap inventory is draining."
        : "Spreads are near zero, so the cheap fare buckets still hold all " + seats + " seats."
    }</p>`;
  target.appendChild(section);
}

function fmtDay(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    weekday: "short", day: "2-digit", month: "short", timeZone: "UTC",
  });
}

/* Reaching a non-home origin, shown as the range it actually is.

   Driving to ORD is $169 counting fuel, a cheap lot and tolls, or $611 counting
   vehicle wear at the IRS rate and the economy lot. Rendering a midpoint would
   invent a precision nobody has, so both ends are shown and the fare is stated
   as a band. A comparison against Des Moines only holds if it holds at the top
   of that band. */
function originCostLine(route, currency, latest) {
  const cost = route.origin_cost;
  if (!cost) return "";
  const lo = latest + cost.low;
  const hi = latest + cost.high;
  return `<p class="legend">Getting to ${route.origin} costs the party
    ${money(cost.low, currency)}&ndash;${money(cost.high, currency)} on top${
      cost.note ? ` (${cost.note})` : ""
    }, so the comparable all-in figure is
    <strong>${money(lo, currency)}&ndash;${money(hi, currency)}</strong>.
    Judge this against Des Moines at the <em>high</em> end.</p>`;
}

/* Which product the bar was calibrated from. A route asking bag_inclusive will
   not fire on a Basic fare, and saying so on the card stops the threshold being
   read as a plain number when it is a number plus a condition. */
function basisLine(route) {
  if (route.threshold_basis !== "bag_inclusive") return "";
  return `<p class="legend">This threshold was set from fares that include a
    cabin bag, so a Basic fare cannot trigger it however cheap it is.</p>`;
}

/* One card per origin-destination-month, not per route, but one chart per
   route inside it. Saturday and Thursday are two ways of buying the same trip,
   so they share a card, a header and an axis -- reading them off two scales is
   how you miss that one is $250 cheaper. They are not one chart: a Sat->Thu
   fare and a Thu->Tue fare are different products, and on a shared plot the
   second series hid the trend line and the first series' gaps. */
const SERIES_COLORS = ["#5aa9e6", "#7bc47f"];

function patternLabel(route) {
  // Fixed dates name both ends: spring break has two trips leaving the same
  // Saturday, and a departure date alone would label them identically.
  if (!route.window) {
    if (!route.depart) return route.id;
    if (!route["return"]) return `${fmtDay(route.depart)}, one way`;
    const nights = Math.round((Date.parse(route["return"]) - Date.parse(route.depart)) / 864e5);
    return `${fmtDay(route.depart)} to ${fmtDay(route["return"])}, ${nights} nights`;
  }
  const [y, m, d] = route.window.earliest.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d))
    .toLocaleDateString(undefined, { weekday: "long", timeZone: "UTC" });
  return `${weekday} departures, ${route.window.nights} nights`;
}

/* Month of the first departure, so the two weekday patterns of one trip land
   together without needing a naming convention in the route ids. */
function groupKey(route) {
  const anchor = route.window ? route.window.earliest : route.depart;
  return `${route.origin}|${route.destination}|${anchor.slice(0, 7)}`;
}

function groupRoutes(routes) {
  const groups = new Map();
  for (const route of routes) {
    const key = groupKey(route);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(route);
  }
  return [...groups.values()];
}

function groupWindow(routes) {
  const edges = (pick) => routes.map(pick).filter(Boolean).sort();
  const first = edges((r) => (r.window ? r.window.earliest : r.depart))[0];
  const last = edges((r) => (r.window ? r.window.latest : r["return"] || r.depart)).pop();
  return first === last ? first : `${first} to ${last}`;
}

/* Hand readings from data/manual_prices.csv, shown only on a card with no
   automated data. Kept out of the chart and the stats on purpose: they are
   one-off lookups, sometimes off the route's own date pattern or off Google
   Flights entirely, so they are examples of the market, not a series. */
function renderHandReadings(card, routes, manual) {
  const lead = routes[0];
  const byId = new Map(routes.map((r) => [r.id, r]));
  const mine = manual
    .filter((r) => byId.has(r.route_id) && Number(r.seats) === byId.get(r.route_id).seats)
    .filter((r) => Number.isFinite(Number(r.total_price)))
    .sort((a, b) => Number(a.total_price) - Number(b.total_price));
  if (!mine.length) return;
  const cheapest = Number(mine[0].total_price);
  const body = mine.map((r) => {
    const price = Number(r.total_price);
    const stops = r.stops === "" ? "&mdash;" : Number(r.stops) === 0 ? "nonstop" : `${r.stops} stop(s)`;
    return `<tr class="${price === cheapest ? "best" : ""}${price <= lead.threshold_usd && countsForBar(lead, r.fare_notes) ? " beats" : ""}">
      <td>${fmtDay(r.observed_at.slice(0, 10))}</td>
      <td>${fmtDay(r.depart_date)}</td>
      <td>${r.return_date ? fmtDay(r.return_date) : "one way"}</td>
      <td>${money(price, lead.currency)}</td>
      <td>${r.depart_time ? `${esc(r.depart_time)}&ndash;${esc(r.arrive_time)}` : "&mdash;"}</td>
      <td>${esc(r.carrier) || "&mdash;"}</td>
      <td>${stops}</td>
      <td${r.fare_notes ? ` title="${esc(r.fare_notes)}"` : ""}>${r.fare_notes ? "&middot;&middot;&middot;" : "&mdash;"}</td>
    </tr>`;
  }).join("");
  const section = document.createElement("div");
  section.className = "pull";
  section.innerHTML = `
    <h3>Hand readings &middot; examples, not tracked</h3>
    <div class="scroll"><table>
      <thead><tr>
        <th>Looked up</th><th>Depart</th><th>Return</th><th>Party fare</th>
        <th>Outbound</th><th>Carrier</th><th>Stops</th><th>Notes</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table></div>
    <p class="legend">Looked up by hand for ${lead.seats} seats, cheapest first. Not
      on the chart: these readings come from Google Flights or the airline's own site,
      and some fall off the route's date pattern. Outbound is local departure&ndash;arrival
      time, matched by fare on Google Flights and filled only where the match was
      exact. Hover over Notes for the details.</p>`;
  card.appendChild(section);
}

function renderGroup(container, routes, rows, runs, manual) {
  const lead = routes[0];
  const card = document.createElement("section");
  card.className = "route";
  const party = `${lead.seats} seats`;

  const tracks = routes.map((route) => {
    const priced = dailyMinimum(partyRows(rows, route));
    const naDays = naDaysFor(runs, route.id);
    const qualifying = latestQualifying(rows, route);
    // A trip that has flown cannot be booked, so it never lights up green.
    const beats = !route.flown && qualifying !== null && qualifying <= route.threshold_usd;
    return { route, priced, naDays, series: mergeSeries(priced, naDays), qualifying, beats };
  });
  const withData = tracks.filter((t) => t.priced.length);

  /* One section per pattern -- its chart, then its pull table -- each opened by
     the same divider. The green follows the same lines: the card is outlined
     when any pattern clears its bar, and the pattern that did is the section
     marked inside it, so the outline never vouches for a table that missed. */
  const sectionFor = (t) => {
    const div = document.createElement("div");
    div.className = `series${t.beats ? " beats" : ""}`;
    div.innerHTML = `<h3>${patternLabel(t.route)}${
        t.beats ? ' <span class="under-tag">under the bar</span>' : ""
      }${t.route.flown ? ' <span class="flown-tag">flown</span>' : ""}</h3>
      ${t.priced.length
        ? `<div class="chart"><canvas data-route="${esc(t.route.id)}"></canvas></div>`
        : `<p class="note">No whole-party observations recorded yet.</p>`}`;
    return div;
  };

  if (!withData.length) {
    card.innerHTML = `<header><h2>${lead.origin} &rarr; ${lead.destination}
      <small>${groupWindow(routes)} &middot; ${party}</small></h2></header>
      ${basisLine(lead)}`;
    container.appendChild(card);
    for (const t of tracks) {
      const section = sectionFor(t);
      card.appendChild(section);
      renderLatestPull(section, t.route, rows, runs);
    }
    renderHandReadings(card, routes, manual);
    return;
  }

  // Every day any pattern in the group was observed, so both share one x axis
  // and a point from an earlier pull sits beside a later one instead of being
  // stranded on a chart of its own.
  const labels = [...new Set(tracks.flatMap((t) => t.series.map(([day]) => day)))].sort();
  const observed = withData.flatMap((t) => t.series.filter(([, v]) => v !== null));
  const newestDay = observed.map(([day]) => day).sort().pop();
  const latest = Math.min(...observed.filter(([day]) => day === newestDay).map(([, v]) => v));
  const cheapest = Math.min(...observed.map(([, v]) => v));
  const recentDays = new Set([...new Set(observed.map(([day]) => day))].sort().slice(-30));
  const recent = observed.filter(([day]) => recentDays.has(day));
  const average = recent.reduce((sum, [, v]) => sum + v, 0) / recent.length;
  const naCount = tracks.reduce((n, t) => n + t.naDays.size, 0);
  const winners = tracks.filter((t) => t.beats);
  const beats = winners.length > 0;
  if (beats) card.classList.add("beats");
  const best = beats ? winners.reduce((a, b) => (b.qualifying < a.qualifying ? b : a)) : null;
  const allFlown = routes.every((r) => r.flown);
  if (allFlown) card.classList.add("flown");

  card.innerHTML = `
    <header>
      <h2>${lead.origin} &rarr; ${lead.destination}
        <small>${groupWindow(routes)} &middot; ${party}</small></h2>
      <div class="stats">
        ${statBlock(allFlown ? "Last reading" : "Latest", money(latest, lead.currency),
          allFlown ? undefined : beats ? "under" : "over")}
        ${statBlock("Cheapest seen", money(cheapest, lead.currency))}
        ${statBlock("30-day average", money(average, lead.currency))}
        ${statBlock("Threshold", money(lead.threshold_usd, lead.currency))}
      </div>
    </header>
    ${beats
      ? `<p class="hit">Under the threshold${
          tracks.length > 1 ? ` on ${winners.map((t) => patternLabel(t.route)).join(" and ")}` : ""
        } &mdash; ${money(best.route.threshold_usd - best.qualifying, lead.currency)}
         below the ${money(best.route.threshold_usd, lead.currency)} bar.</p>`
      : ""}
    ${allFlown
      ? `<p class="note">Every departure on this card has flown, so it is no longer
         searched. Its history stays here for comparing against next year.</p>`
      : ""}
    ${originCostLine(lead, lead.currency, latest)}
    ${basisLine(lead)}
    <p class="note">${labels.length} day(s) of history &middot; tracking since ${labels[0]}${
      naCount ? ` &middot; <span class="na">${naCount} route-day(s) with no data</span>` : ""
    }</p>`;
  for (const t of tracks) {
    const section = sectionFor(t);
    card.appendChild(section);
    renderLatestPull(section, t.route, rows, runs);
  }
  container.appendChild(card);

  const ink = getComputedStyle(document.body).getPropertyValue("--text").trim();
  const grid = getComputedStyle(document.body).getPropertyValue("--line").trim();

  // One scale for every chart on the card, so the same height means the same
  // price across patterns. Suggested rather than fixed bounds: Chart.js still
  // rounds them to tidy ticks, and it rounds identical inputs identically.
  const values = [...observed.map(([, v]) => v), lead.threshold_usd];
  const pad = (Math.max(...values) - Math.min(...values)) * 0.05 || 100;
  const yMin = Math.min(...values) - pad;
  const yMax = Math.max(...values) + pad;

  tracks.forEach((t, i) => {
    if (!t.priced.length) return;
    const canvas = card.querySelector(`canvas[data-route="${CSS.escape(t.route.id)}"]`);
    const datasets = [{
      label: "Cheapest party fare",
      data: labels.map((day) => {
        const hit = t.series.find(([d]) => d === day);
        return hit ? hit[1] : null;
      }),
      spanGaps: false,                    // a blind day breaks the line
      borderColor: SERIES_COLORS[i % SERIES_COLORS.length],
      backgroundColor: "transparent",
      fill: false, tension: .25, pointRadius: 3, borderWidth: 2,
    }, {
      label: "7-day average",
      data: movingAverage(t.series, 7),
      borderColor: "#96a0ad",
      borderWidth: 1.5, borderDash: [4, 3], pointRadius: 0, fill: false,
    }, {
      label: "Threshold",
      data: labels.map(() => t.route.threshold_usd),
      borderColor: "#e6a34a",
      borderWidth: 1.5, borderDash: [8, 4], pointRadius: 0, fill: false,
    }];

    new Chart(canvas, {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { labels: { color: ink, boxWidth: 12, usePointStyle: true } },
          tooltip: {
            callbacks: {
              label: (ctx) =>
                ctx.parsed.y === null || ctx.parsed.y === undefined
                  ? `${ctx.dataset.label}: no data`
                  : `${ctx.dataset.label}: ${money(ctx.parsed.y, lead.currency)}`,
            },
          },
        },
        scales: {
          x: { ticks: { color: ink, maxTicksLimit: 10 }, grid: { color: grid } },
          y: {
            suggestedMin: yMin, suggestedMax: yMax,
            ticks: { color: ink, callback: (v) => money(v, lead.currency) },
            grid: { color: grid },
          },
        },
      },
    });
  });
}

/* What the market actually charges, from data/fare_baseline.json (US DOT DB1B).

   Every series above is SerpAPI, so the page can only ever say a fare is the
   lowest *we have seen*. This is the one panel sourced from outside: a sample of
   tickets actually sold on these city pairs, which is what makes "is this a good
   price" answerable at all rather than only "is this the best price this month".

   Deliberately a band and not a series. DB1B lags a quarter or two, has no month
   field, and prorates round trips into two directional records, so plotting it
   beside the weekly history would imply a precision it does not have and put a
   line on the page nobody was ever quoted. The band is the finding. */

/* 33rd, not 33th. Percentiles here run 10-90, but the teens exception still has
   to be spelled out or 11-13 come out wrong. */
function ordinal(n) {
  const teens = n % 100;
  if (teens >= 11 && teens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] || "th"}`;
}

/* deciles[i] is the (i+1)*10th percentile. Linear interpolation between them is
   as much resolution as nine numbers honestly support. */
function percentileOf(deciles, value) {
  if (!Array.isArray(deciles) || deciles.length < 2) return null;
  const last = deciles.length - 1;
  if (value <= deciles[0]) return { pct: 10, beyond: "below" };
  if (value >= deciles[last]) return { pct: 90, beyond: "above" };
  for (let i = 0; i < last; i += 1) {
    if (value <= deciles[i + 1]) {
      const span = deciles[i + 1] - deciles[i];
      const frac = span > 0 ? (value - deciles[i]) / span : 0;
      return { pct: (i + 1) * 10 + frac * 10, beyond: null };
    }
  }
  return { pct: 90, beyond: null };
}

/* Cheapest per-seat price ever recorded on a whole-party booking, by
   origin-destination pair. Party rows only: DB1B counts individually sold
   tickets, and the single-adult probe is already a different product from six
   seats in one bucket. Keyed by origin as well because the baseline is a city
   pair: an ORD -> STT fare is a different market, and filed under destination
   alone it would sit on the DSM -> STT bar as a price nobody quoted from Des
   Moines. Computed here rather than stored in the JSON because it moves with
   every run, and a percentile baked in on a Tuesday is wrong by Sunday. */
const pairKey = (origin, destination) => `${origin}|${destination}`;

function partyFloors(rows) {
  const best = {};
  rows.forEach((row) => {
    const seats = Number(row.seats);
    const total = Number(row.total_price);
    if (!(seats > 1) || !(total > 0)) return;
    const perSeat = total / seats;
    const key = pairKey(row.origin, row.destination);
    if (best[key] === undefined || perSeat < best[key]) best[key] = perSeat;
  });
  return best;
}

function renderBaseline(container, baseline, rows) {
  if (!baseline || !Array.isArray(baseline.pairs) || !baseline.pairs.length) return;

  const currency = (rows[0] && rows[0].currency) || "USD";
  const floors = partyFloors(rows);
  const unseen = [];

  const blocks = baseline.pairs
    .map((p) => {
      const deciles = p.rt_deciles || [];
      if (deciles.length < 2) return "";
      const floor = floors[pairKey(p.origin, p.destination)];
      const has = floor !== undefined;
      const top = deciles[deciles.length - 1];
      const rawLo = has ? Math.min(deciles[0], floor) : deciles[0];
      const rawHi = has ? Math.max(top, floor) : top;
      // A fare at the very bottom of the market is the good case and also the
      // one that would hang half off the end of the bar, so the scale carries a
      // little air at each end rather than clipping the marker that matters.
      const pad = (rawHi - rawLo) * 0.04;
      const lo = rawLo - pad;
      const hi = rawHi + pad;
      const at = (v) => (hi > lo ? ((v - lo) / (hi - lo)) * 100 : 0);

      (p.carriers || [])
        .filter((c) => !c.seen_by_tracker)
        .forEach((c) => unseen.push({ ...c, pair: `${p.origin}-${p.destination}` }));

      const found = has ? percentileOf(deciles, floor) : null;
      let readout;
      if (!found) {
        readout = `<span class="muted-cell">No party fare recorded for this
          destination yet.</span>`;
      } else {
        const place =
          found.beyond === "below" ? "at or below the <strong>10th percentile</strong>"
          : found.beyond === "above" ? "above the <strong>90th percentile</strong>"
          : `around the <strong>${ordinal(Math.round(found.pct))} percentile</strong>`;
        readout = `Best party fare so far
          <strong>${money(floor, currency)}</strong> a seat &mdash; ${place} of what
          this market charged.`;
      }

      const carriers = (p.carriers || [])
        .map((c) => `${esc(c.name)} ${Math.round(c.share * 100)}%${
          c.seen_by_tracker ? "" : ' <span class="tag">unseen</span>'
        }`)
        .join(" &middot; ");

      return `<div class="pair">
        <div class="pair-head">
          <strong>${esc(p.origin)} &rarr; ${esc(p.destination)}</strong>
          <span class="pair-n">${p.markets} sampled tickets &middot;
            ~${p.passengers.toLocaleString()} passengers</span>
        </div>
        <div class="band">
          <div class="band-range" style="left:${at(deciles[0])}%;
               width:${at(deciles[deciles.length - 1]) - at(deciles[0])}%"></div>
          <div class="band-tick" style="left:${at(p.rt_median)}%"></div>
          ${has ? `<div class="band-mark" style="left:${at(floor)}%"></div>` : ""}
        </div>
        <div class="band-scale">
          <span>p10 ${money(deciles[0], currency)}</span>
          <span>median ${money(p.rt_median, currency)}</span>
          <span>p90 ${money(deciles[deciles.length - 1], currency)}</span>
        </div>
        <p class="pair-read">${readout}</p>
        <p class="pair-carriers">${carriers}</p>
      </div>`;
    })
    .join("");

  /* The one finding here the weekly run structurally cannot produce. SerpAPI
     reports what Google chooses to show; DB1B reports who passengers were
     actually ticketed on. A carrier with real traffic and no quote in the whole
     history is the one kind of cheap fare this tracker would never find. */
  const flagged = unseen.length
    ? `<p class="unseen">${unseen
        .map((c) => `<strong>${esc(c.name)}</strong> carried roughly
           ${c.passengers.toLocaleString()} passengers on ${esc(c.pair)}
           (${Math.round(c.share * 100)}% of the market) and has never appeared in
           a tracker quote.`)
        .join(" ")}</p>`
    : "";

  const card = document.createElement("section");
  card.className = "route baseline";
  card.innerHTML = `
    <header><h2>What this market charges
      <small>US DOT origin &amp; destination survey &middot;
        ${esc(baseline.release)} &middot; ${esc(baseline.sample_rate_pct)}% sample of
        tickets sold</small></h2></header>
    ${blocks}
    ${flagged}
    <p class="legend">Round-trip equivalents per person, from tickets actually
      sold &mdash; not quotes, and not bookable. The survey prices one direction
      at a time, so these are doubled; it pools a whole quarter, so January is
      mixed with February and March; and it lags a quarter or two behind. It also
      counts individually sold tickets, while the fares above are one seat's share
      of a whole-party booking &mdash; a different product, priced out of
      different inventory. Read this as the shape of the market, not as a price
      anyone was offered.</p>`;
  container.appendChild(card);
}

/* Secondary-source coverage, from data/source_probe.json.

   Deliberately not a chart and deliberately not in prices.csv: the probe prices
   a control route to find out whether Travelpayouts has any cache at all, and a
   cached one-adult Denver fare is evidence about an API, not a fare for a trip
   being tracked. Drawing it as a series would put a price on the page that
   nobody was ever quoted. What belongs here is the finding.

   Fares the probe finds for a *tracked* route need nothing from this panel:
   they arrive through the weekly run like any other quote and show up in the
   single-adult columns of the pull table above. */
const VERDICT_TONE = {
  healthy: "good",
  market_filter: "warn",
  horizon: "muted",
  route_thin: "muted",
  no_cache_at_all: "warn",
  unreachable: "warn",
  mixed: "warn",
  no_data: "muted",
};

function renderCoverage(container, probe) {
  if (!probe || !Array.isArray(probe.cells) || !probe.cells.length) return;

  const tone = VERDICT_TONE[probe.verdict] || "muted";
  // Only the rows reproducing the weekly query are shown. The alternative query
  // shapes were a differential diagnosis -- "our bug" against "the cache" -- and
  // that closed on 2026-09-08. They stay in source_probe.json as the evidence
  // for the verdict; re-reading them every week is not what the panel is for.
  const live = probe.cells.filter((c) => c.is_production);
  if (!live.length) return;
  const rows = live
    .map((c) => {
      const result = c.error
        ? `<span class="up">error</span>`
        : c.fares > 0
        ? `${c.fares} fare${c.fares === 1 ? "" : "s"}`
        : `<span class="muted-cell">none</span>`;
      return `<tr>
        <td>${esc(c.origin)} &rarr; ${esc(c.destination)}
          <span class="tag">${
            c.control ? "control" : c.tracked ? "tracked" : "reference"
          }</span></td>
        <td>${esc(c.departure_at)}</td>
        <td>${esc(c.horizon)}</td>
        <td${c.error ? ` title="${esc(c.error)}"` : ""}>${result}</td>
      </tr>`;
    })
    .join("");

  const card = document.createElement("section");
  card.className = "route coverage";
  card.innerHTML = `
    <header><h2>Secondary source coverage
      <small>${esc(probe.source)} &middot; checked ${esc(
        (probe.checked_at || "").slice(0, 10)
      )}</small></h2></header>
    <p class="verdict ${tone}">${esc(probe.detail || probe.verdict)}</p>
    <div class="scroll"><table>
      <thead><tr>
        <th>Route</th><th>Departure</th><th>Horizon</th><th>Cached fares</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="legend">Every row is the query the weekly run actually sends. The
      control route is one with known traffic: it is what separates "this API has
      nothing for these dates" from "this API has nothing for these routes". Only
      the rows marked <em>tracked</em> decide whether the tracker has coverage;
      control and reference rows are there to explain why. Alternative query
      shapes were tried and ruled out as a cause &mdash; that evidence lives in
      <code>source_probe.json</code>. No fare here is a price for a tracked trip,
      and none of it reaches the charts above.</p>`;
  container.appendChild(card);
}

/* Lodging tab. data/lodging.csv is an append-only log of hand readings, one
   row per listing per check, like prices.csv for fares. The table shows each
   listing's latest reading, and the change since its first one, so a weekly
   recheck only appends rows. A blank total_usd in a later reading means the
   listing was no longer bookable for those dates. Optional like the other hand
   panels: without the file the tab says so and the flights view is untouched. */
const TRIP_LABELS = { "spring-break-ami": "Spring break · Anna Maria Island area" };

function usd(n) {
  return "$" + Math.round(n).toLocaleString("en-US");
}

function nightsBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

function latestByListing(rows) {
  const byId = new Map();
  for (const r of rows) {
    const key = `${r.source}:${r.listing_id}`;
    const seen = byId.get(key) || { first: null, latest: null };
    if (!seen.first && r.total_usd) seen.first = r;
    if (!seen.latest || r.observed_at >= seen.latest.observed_at) seen.latest = r;
    byId.set(key, seen);
  }
  return [...byId.values()];
}

function renderLodgingTrip(container, trip, rows) {
  const listings = latestByListing(rows);
  const open = listings.filter((l) => l.latest.total_usd);
  const gone = listings.filter((l) => !l.latest.total_usd);
  open.sort((a, b) => Number(a.latest.total_usd) - Number(b.latest.total_usd));
  const first = rows[0];
  const nights = nightsBetween(first.checkin, first.checkout);
  const last = rows.reduce((m, r) => (r.observed_at > m ? r.observed_at : m), "");
  const cheapest = (pred) => {
    const hit = open.find((l) => pred(l.latest));
    return hit ? usd(Number(hit.latest.total_usd)) : "–";
  };

  const row = (l, i) => {
    const r = l.latest;
    const total = Number(r.total_usd);
    const base = l.first ? Number(l.first.total_usd) : total;
    const delta = total - base;
    const change = delta === 0 ? "–"
      : `<span class="${delta < 0 ? "down" : "over"}">${delta < 0 ? "−" : "+"}${usd(Math.abs(delta))}</span>`;
    const rating = r.rating5 ? Number(r.rating5).toFixed(2) : "new";
    return `<tr class="${r.tracked === "yes" ? "tracked" : ""}" data-area="${esc(r.area)}"
        data-tracked="${esc(r.tracked)}">
      <td>${i + 1}</td>
      <td>${usd(total)}</td>
      <td>${usd(total / nights)}</td>
      <td class="${delta < 0 ? "down" : ""}">${change}</td>
      <td>${esc(r.bedrooms)}</td>
      <td class="left">${esc(r.area)}</td>
      <td class="left">${esc(r.town)}</td>
      <td class="left">${esc(r.beach)}</td>
      <td>${rating}</td>
      <td>${esc(r.reviews)}</td>
      <td class="left"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.source)}</a></td>
      <td class="left">${esc(r.notes)}</td>
    </tr>`;
  };

  const card = document.createElement("section");
  card.className = "route lodging";
  card.innerHTML = `
    <header><h2>${esc(TRIP_LABELS[trip] || trip)}
      <small>${fmtDay(first.checkin)} – ${fmtDay(first.checkout)} · ${nights} nights</small></h2>
      <div class="stats">
        ${statBlock("Homes", String(open.length))}
        ${statBlock("Cheapest", cheapest(() => true))}
        ${statBlock("Cheapest on island", cheapest((r) => r.area === "Island"))}
      </div>
    </header>
    <p class="note" style="margin-top:0">Last checked ${esc(last.slice(0, 10))}. Sorted by
      total for the stay. &#9733; marks the homes rechecked every week; Change is
      against each home's first reading.</p>
    <div class="filters">
      <button data-f="all" aria-pressed="true">All</button>
      <button data-f="Island" aria-pressed="false">Island</button>
      <button data-f="Mainland" aria-pressed="false">Mainland</button>
      <button data-f="tracked" aria-pressed="false">Tracked</button>
    </div>
    <div class="scroll"><table>
      <thead><tr>
        <th>#</th><th>Total</th><th>Per night</th><th>Change</th><th>Beds</th>
        <th class="left">Area</th><th class="left">Town</th><th class="left">Beach</th>
        <th>Rating</th><th>Reviews</th><th class="left">Listing</th><th class="left">Notes</th>
      </tr></thead>
      <tbody>${open.map(row).join("")}</tbody>
    </table></div>
    ${gone.length ? `<p class="note">No longer available for these dates: ${gone
      .map((l) => `<a href="${esc(l.latest.url)}" target="_blank" rel="noopener">${esc(
        l.latest.town)} (${esc(l.latest.source)})</a>`).join(", ")}.</p>` : ""}`;
  card.querySelectorAll(".filters button").forEach((btn) =>
    btn.addEventListener("click", () => {
      const f = btn.dataset.f;
      card.querySelectorAll(".filters button").forEach((b) =>
        b.setAttribute("aria-pressed", String(b === btn)));
      card.querySelectorAll("tbody tr").forEach((tr) => {
        tr.hidden = !(f === "all" || tr.dataset.area === f ||
          (f === "tracked" && tr.dataset.tracked === "yes"));
      });
    }));
  container.appendChild(card);
}

async function lodging() {
  const container = document.getElementById("lodging");
  let rows = [];
  try {
    rows = parseCsv(await firstThatLoads("lodging.csv"));
  } catch (_) { /* no lodging readings yet */ }
  if (!rows.length) {
    container.innerHTML = `<div class="empty">No rental readings recorded yet.</div>`;
    return;
  }
  container.innerHTML = "";
  const trips = [...new Set(rows.map((r) => r.trip))];
  trips.forEach((t) => renderLodgingTrip(container, t, rows.filter((r) => r.trip === t)));
}

function showView() {
  const view = location.hash === "#lodging" ? "lodging" : "flights";
  for (const name of ["flights", "lodging"]) {
    document.getElementById(`view-${name}`).hidden = name !== view;
    document.getElementById(`tab-${name}`).setAttribute("aria-selected", String(name === view));
  }
}

window.addEventListener("hashchange", showView);
showView();

async function main() {
  const container = document.getElementById("routes");
  const subtitle = document.getElementById("subtitle");
  try {
    const [csv, meta] = await Promise.all([
      firstThatLoads("prices.csv"),
      firstThatLoads("routes.json"),
    ]);
    // Optional: absent until the first run that records an outcome.
    let runs = [];
    try {
      runs = parseCsv(await firstThatLoads("runs.csv"));
    } catch (_) { /* no run log yet */ }
    // Optional too: written only when the coverage probe is run by hand.
    let probe = null;
    try {
      probe = JSON.parse(await firstThatLoads("source_probe.json"));
    } catch (_) { /* never probed */ }
    // Optional as well: refreshed by hand when BTS publishes a new quarter.
    let baseline = null;
    try {
      baseline = JSON.parse(await firstThatLoads("fare_baseline.json"));
    } catch (_) { /* no baseline built yet */ }
    // Optional: hand readings, shown only on cards the weekly run has not priced.
    let manual = [];
    try {
      manual = parseCsv(await firstThatLoads("manual_prices.csv"));
    } catch (_) { /* none recorded */ }
    const rows = parseCsv(csv);
    const routes = JSON.parse(meta);
    if (!rows.length) {
      container.innerHTML = `<div class="empty">No prices recorded yet. The first
        <code>check-prices</code> run will populate this page.</div>`;
      subtitle.textContent = `${routes.length} route(s) configured`;
      renderBaseline(container, baseline, rows);
      renderCoverage(container, probe);
      return;
    }
    const last = rows[rows.length - 1].observed_at;
    subtitle.textContent =
      `${routes.length} route(s) · ${rows.length} observations · last checked ${last}`;
    // Trips still to come first; fully flown ones keep their cards below them.
    const groups = groupRoutes(routes);
    const done = (g) => g.every((r) => r.flown);
    [...groups.filter((g) => !done(g)), ...groups.filter(done)]
      .forEach((group) => renderGroup(container, group, rows, runs, manual));
    renderBaseline(container, baseline, rows);
    renderCoverage(container, probe);
  } catch (error) {
    container.innerHTML = `<div class="error">${error.message}</div>`;
    subtitle.textContent = "";
  }
}

main();
lodging();
