import { networkPanel, designCard } from "./network.js";
// Read-only page. Everything that comes from an experiment is put in the page as
// text, never as markup. A value that is missing is shown as a dash.

const main = document.getElementById("main");
const connection = document.getElementById("connection");
const zone = document.getElementById("zone");
const themes = document.getElementById("themes");
const savedTheme = localStorage.getItem("theme");
for (const input of themes.querySelectorAll("input")) {
  if (input.value === savedTheme) input.checked = true;
}
document.documentElement.dataset.theme = themes.querySelector(":checked").value;
const SVG = "http://www.w3.org/2000/svg";
const DASH = "—";
const FINISHED = ["completed", "failed"];
const SERIES = ["--series-1", "--series-2", "--series-3"];

let utc = localStorage.getItem("utc") === "yes";
let chosen = new Set();
let view = null;
let lastData = null;

// ---------------------------------------------------------------- building

function fill(node, attributes, children) {
  for (const [name, value] of Object.entries(attributes || {})) {
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (value === true) node.setAttribute(name, "");
    else if (value !== false && value != null) node.setAttribute(name, value);
  }
  node.append(...children.flat().filter((child) => child != null && child !== false));
  return node;
}
const el = (tag, attributes, ...children) =>
  fill(document.createElement(tag), attributes, children);
const svg = (tag, attributes, ...children) =>
  fill(document.createElementNS(SVG, tag), attributes, children);

const card = (title, ...children) =>
  el("section", { class: "card" }, el("h2", {}, title), ...children);

function table(heads, rows) {
  const cell = (tag, value, head) => {
    const kind = head.number ? "number" : head.wrap ? "wrap" : null;
    return el(tag, { class: kind, scope: tag === "th" ? "col" : null }, value ?? DASH);
  };
  return el("div", { class: "scroll" }, el("table", {},
    el("thead", {}, el("tr", {}, heads.map((head) => cell("th", head.name, head)))),
    el("tbody", {}, rows.map((row) =>
      el("tr", {}, row.map((value, index) => cell("td", value, heads[index])))))));
}

// Replace a part only when its data changed, and keep the keyboard focus in it.
function part(name, data, build) {
  const text = JSON.stringify([data, utc]);
  const old = view.parts.get(name);
  if (old && old.text === text) return;
  const made = build();
  const focus = old && old.node.contains(document.activeElement)
    ? document.activeElement.getAttribute("href") || document.activeElement.id : null;
  const open = old && [...old.node.querySelectorAll("details")].map((d) => d.open);
  const scroll = old && old.node.querySelector(".events, .log")?.scrollTop;
  const x = old?.node.querySelector(".canvas")?.scrollLeft;
  if (old) old.node.replaceWith(made);
  else main.append(made);
  view.parts.set(name, { text, node: made });
  made.querySelectorAll("details").forEach((d, index) => { d.open = !!open?.[index]; });
  if (x && made.querySelector(".canvas")) made.querySelector(".canvas").scrollLeft = x;
  if (scroll) made.querySelector(".events, .log").scrollTop = scroll;
  if (focus) {
    [...made.querySelectorAll("a, button, input, select, [tabindex]")]
      .find((n) => n.id === focus || n.getAttribute("href") === focus)?.focus();
  }
}

// ---------------------------------------------------------------- formatting

const number = (value, digits = 0) => value == null ? DASH
  : value.toLocaleString("en", { maximumFractionDigits: digits });
const percent = (value) => value == null ? DASH : `${number(value * 100)}%`;
function bytes(value) {
  if (value == null) return DASH;
  return value >= 2 ** 30 ? `${number(value / 2 ** 30, 1)} GiB` : `${number(value / 2 ** 20)} MiB`;
}
function clock(value, date = false) {
  if (value == null) return DASH;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return DASH;
  return at.toLocaleString("en-GB", {
    ...(date ? { day: "2-digit", month: "short", year: "numeric" } : {}),
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    timeZone: utc ? "UTC" : undefined,
  }) + (utc ? " UTC" : "");
}
function span(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return DASH;
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const LIFECYCLE = {
  preview: ["active", "◇", "preview"],
  running: ["active", "▶", "running"],
  cleanup: ["active", "▶", "releasing resources"],
  archiving: ["active", "▶", "archiving"],
  completed: ["", "■", "completed"],
  failed: ["critical", "✕", "failed"],
  "no-signal": ["warning", "!", "no signal"],
  unknown: ["warning", "?", "unknown state"],
};
const VALIDITY = {
  valid: ["good", "✓", "evidence valid"],
  invalid: ["critical", "✕", "evidence not valid"],
  "not-evaluated": ["", "–", "evidence not evaluated"],
};
// Mode, plan and counts of an experiment with several repetitions are one's.
const repetition = (run) => run.repetition
  && `${run.repetition}, the latest of ${run.repetitions} repetitions`;
const badge = ([kind, sign, text]) =>
  el("span", { class: `badge ${kind}` }, el("i", { "aria-hidden": "true" }, sign), text);
const lifecycle = (run) => badge(LIFECYCLE[run.lifecycle] || LIFECYCLE.unknown);
const validity = (run) => badge(VALIDITY[run.validity] || VALIDITY["not-evaluated"]);
const qualified = (run) => badge(run.qualified
  ? ["good", "✓", "qualified"] : ["", "–", "not qualified"]);

// ---------------------------------------------------------------- asking

class Unreadable extends Error {}

async function ask(path) {
  const answer = await fetch(path);
  if (answer.status === 404) throw new Error("not found");
  if (answer.status === 500) throw new Unreadable(await answer.text());
  if (!answer.ok) throw new TypeError(`answer ${answer.status}`);
  return answer.json();
}

// Repeat `work` until it says it is done; wait while the page is hidden.
function repeat(seconds, work) {
  const mine = view;
  let timer = null;
  let busy = false;
  const turn = async () => {
    clearTimeout(timer);
    if (view !== mine || document.hidden || busy) return;
    busy = true;
    let done = false;
    try {
      done = await work(mine);
      if (view === mine) connected();
    } catch (error) {
      if (view !== mine) return;
      if (error.message === "not found") {
        missing();
        return;
      }
      if (error instanceof Unreadable) {
        stale(`This experiment could not be read: ${error.message}`);
      } else if (error instanceof TypeError) {
        stale("Page disconnected. " + (lastData
          ? `Last data at ${clock(lastData)}.` : "No data received yet."));
      } else throw error;
    } finally {
      busy = false;
    }
    if (!done && view === mine) timer = setTimeout(turn, seconds * 1000);
  };
  mine.turns.push(turn);
  turn();
}
function connected() {
  lastData = Date.now();
  connection.hidden = true;
  main.classList.remove("stale");
}
function stale(reason) {
  connection.textContent = reason;
  connection.hidden = false;
  main.classList.add("stale");
}
function missing() {
  view.parts.clear();
  main.replaceChildren(card("Not found",
    el("p", {}, "This experiment is no longer in the folder. "),
    el("a", { href: "#/" }, "All experiments")));
}

// ---------------------------------------------------------------- charts

let plotly = null;
function loadPlotly() {
  plotly ||= new Promise((resolve, reject) => {
    const script = el("script", { src: "/static/plotly.js" });
    script.onload = () => resolve(window.Plotly);
    script.onerror = () => { plotly = null; reject(new TypeError("no charts")); };
    document.head.append(script);
  });
  return plotly;
}
const color = (name) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// Plotly has no time zones: give it the wall clock of the chosen one.
function wall(seconds) {
  const at = new Date(seconds * 1000);
  const shift = utc ? 0 : at.getTimezoneOffset() * 60000;
  return new Date(at.getTime() - shift).toISOString().slice(0, 23).replace("T", " ");
}

// One measure, one axis. `lines`: [{name, points: [[x, y|null]], color}].
async function draw(node, lines, options) {
  const { time = false, format = "", zero = true, x = "" } = options;
  const library = await loadPlotly();
  if (!node.isConnected) return;
  node.redrawTheme = () => draw(node, lines, options);
  const axis = {
    gridcolor: color("--grid"), linecolor: color("--axis"), zerolinecolor: color("--axis"),
    tickfont: { color: color("--soft") },
  };
  library.react(node, lines.map((line) => ({
    type: "scatter", mode: line.points.length > 1 ? "lines" : "markers", name: line.name,
    x: line.points.map(([at]) => time ? wall(at) : at),
    y: line.points.map(([, value]) => value),
    line: { color: color(line.color), width: 2 }, marker: { color: color(line.color), size: 8 },
    connectgaps: false,
  })), {
    margin: { l: 56, r: 12, t: 8, b: 44 }, showlegend: false, hovermode: "x unified",
    paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
    font: { family: "system-ui, sans-serif", size: 12, color: color("--ink") },
    hoverlabel: { bgcolor: color("--surface"), font: { color: color("--ink") } },
    xaxis: { ...axis, showgrid: false, title: { text: x, font: { color: color("--soft") } } },
    yaxis: { ...axis, tickformat: format, rangemode: zero ? "tozero" : "normal" },
    uirevision: "keep",
  }, { displayModeBar: false, responsive: true });
}

function spark(points, label) {
  const values = points.map(([, value]) => value).filter((value) => value != null);
  if (!values.length) return null;
  const top = Math.max(...values, 1e-9);
  const [first, last] = [points[0][0], points[points.length - 1][0]];
  let path = "";
  let pen = "M";
  for (const [at, value] of points) {
    if (value == null) { pen = "M"; continue; }
    path += `${pen}${(((at - first) / (last - first || 1)) * 118 + 1).toFixed(1)} `
      + `${(24 - (value / top) * 22).toFixed(1)}`;
    pen = "L";
  }
  return svg("svg", { class: "spark", viewBox: "0 0 120 26", role: "img", "aria-label": label },
    svg("path", { d: path }));
}
const latest = (points) => points?.length ? points[points.length - 1][1] : null;

function values(lines, head, show) {
  const details = el("details", {}, el("summary", {}, "Values as a table"));
  details.addEventListener("toggle", () => {
    if (!details.open || details.children.length > 1) return;
    const rows = new Map();
    lines.forEach((line, index) => line.points.forEach(([at, value]) => {
      if (!rows.has(at)) rows.set(at, lines.map(() => null));
      rows.get(at)[index] = value;
    }));
    details.append(table(
      [{ name: head }, ...lines.map((line) => ({ name: line.name, number: true }))],
      [...rows].sort((a, b) => a[0] - b[0]).map(([at, row]) =>
        [head === "Time" ? clock(at * 1000) : String(at), ...row.map(show)])));
  });
  return details;
}

// ---------------------------------------------------------------- list

function showList() {
  const designs = new Map();
  repeat(5, async (mine) => {
    const runs = await ask("/api/runs");
    if (view !== mine) return;
    const previews = runs.filter(r=>r.lifecycle==="preview");
    await Promise.all(previews.filter(r=>!designs.has(r.id)).map(async r=>{
      try { designs.set(r.id,await ask("/api/runs/"+r.id)); }
      catch { designs.set(r.id,null); }
    }));
    if (view !== mine) return;
    const known = new Set(runs.filter(r=>r.lifecycle!=="preview").map(r=>r.id));
    chosen = new Set([...chosen].filter((id) => known.has(id)));
    part("list", runs, () => {
      const compare = el("button", {
        id: "compare", type: "button", disabled: chosen.size < 2,
        onclick: () => { location.hash = `#/compare/${[...chosen].join(",")}`; },
      }, "Compare selected");
      const pick = (run) => el("input", {
        type: "checkbox", id: `pick-${run.id}`, checked: chosen.has(run.id),
        "aria-label": `Select ${run.name} to compare`,
        onchange: (event) => {
          if (event.target.checked && chosen.size >= SERIES.length) event.target.checked = false;
          else if (event.target.checked) chosen.add(run.id);
          else chosen.delete(run.id);
          compare.disabled = chosen.size < 2;
        },
      });
      const newest = runs.filter(r=>r.lifecycle!=="preview").sort((a, b) =>
        String(b.startedAt || "").localeCompare(String(a.startedAt || "")));
      return el("div", {}, el("h1", {}, "Experiments"),
        el("p", {class:"soft"}, "Open a run to inspect its network, or a bundle to preview its workload."),
        previews.length ? el("section",{class:"designs"},el("h2",{},"Experiment bundles"),
          el("div",{class:"design-grid"},previews.map(r=>designCard(el,svg,r,designs.get(r.id))))) : null,
        newest.length ? el("div", { class: "toolbar" }, el("h2",{},"Runs"), compare,
          el("span", { class: "soft" }, "Select two or three experiments.")) : null,
        newest.length || !previews.length ? el("section", { class: "card" }, newest.length ? table(
          [{ name: "" }, { name: "Name" }, { name: "State" }, { name: "Evidence" },
            { name: "Qualification" }, { name: "Mode" }, { name: "Workflow" },
            { name: "Started" }, { name: "Duration", number: true }],
          newest.map((run) => [pick(run), el("a", { href: `#/run/${run.id}` }, run.name),
            lifecycle(run), validity(run), qualified(run), run.mode, run.workflow,
            clock(run.startedAt, true),
            span(new Date(run.lastSignalAt) - new Date(run.startedAt || NaN))]))
          : el("p", {}, "No experiment in this folder yet.")) : null);
    });
  });
}

// ---------------------------------------------------------------- run

function header(id, run, node) {
  const signal = run.lastSignalAt && !FINISHED.includes(run.lifecycle)
    ? `last signal ${span(Date.now() - new Date(run.lastSignalAt))} ago` : null;
  part("header", [run, node, signal], () => el("div", {class:"run-header"},
    el("p", { class: "soft" }, el("a", { href: "#/" }, "Experiments"),
      node ? [" / ", el("a", { href: `#/run/${id}` }, run.name)] : null),
    el("h1", {}, node || run.name),
    el("div", { class: "badges" }, run.mode ? el("strong", {}, run.mode.toUpperCase()) : null,
      lifecycle(run), run.lifecycle === "preview" ? null : [validity(run), qualified(run)],
      signal ? el("span", { class: "soft" }, signal) : null),
    run.repetition ? el("p", { class: "soft" },
      `Mode, plan and counts are those of ${repetition(run)}.`) : null));
}

function notices(run) {
  part("notices", [run.cause, run.anomalies, run.violations, run.problems], () => {
    const list = (title, kind, items) => items?.length
      ? el("details", { class: `card notice ${kind}` }, el("summary", {}, title + " (" + items.length + ")"),
        el("ul", {}, items.map((item) => el("li", {}, item)))) : null;
    return el("div", {},
      list("Why it stopped", "", run.cause ? [run.cause] : []),
      list("Failed steps", "", (run.anomalies || []).map((row) => typeof row === "string"
        ? row : [row.title, row.detail].filter(Boolean).join(": "))),
      list("Why the evidence is not valid", "", run.violations),
      list("Files that could not be read", "warning", run.problems));
  });
}

const PHASES = [["setup", "Preparation"], ["warmup", "Warm-up"], ["campaign", "Measurement"],
  ["drain", "Closing"]];

function progress(run) {
  const finished = FINISHED.includes(run.lifecycle);
  const left = new Date(run.endsAt || NaN) - Date.now();
  part("progress", [run.phase, run.epoch, run.epochCount, run.lifecycle, run.lastSignalAt,
    finished || Math.round(left / 5000)], () => {
    if (finished) {
      return card("Duration", el("p", {},
        `${clock(run.startedAt, true)} to ${clock(run.lastSignalAt, true)}, `
        + span(new Date(run.lastSignalAt) - new Date(run.startedAt || NaN))));
    }
    const known = PHASES.some(([name]) => name === run.phase);
    const current = known ? run.phase : "setup";
    const share = run.phase === "drain" ? 1
      : run.epoch != null && run.epochCount ? (run.epoch + 1) / run.epochCount : 0;
    return card("Progress",
      el("ol", { class: "phases" }, PHASES.map(([name, label]) =>
        el("li", { "aria-current": name === current ? "step" : null },
          (name === current ? "● " : "○ ") + label
          + (name === "campaign" && run.epoch != null
            ? `, interval ${run.epoch + 1} of ${run.epochCount ?? DASH}` : "")))),
      run.epochCount ? el("div", {
        class: "meter", role: "progressbar", "aria-label": "Measured intervals",
        "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(share * 100),
      }, el("span", { style: `width:${share * 100}%` })) : null,
      known ? null : el("p", { class: "soft" }, run.phase || DASH),
      run.endsAt ? el("p", { class: "soft" }, left > 0
        ? `Measurement ends at about ${clock(run.endsAt)}, in ${span(left)}`
        : `Measurement ended at ${clock(run.endsAt)}`) : null);
  });
}

function traffic(shown) {
  const plan = shown.plan;
  const forwarded = Object.entries(shown.requests.provisional?.forwarded || {});
  part("traffic", [plan, forwarded, shown.requests.settled], () => el("div", {},
    plan ? el("details", { class: "card" }, el("summary", {}, "Planned rates by function · interval " + (plan.epoch+1)),
      table([{ name: "From" }, { name: "To" }, { name: "Function" }, { name: "Requests/s", number: true }],
        plan.links.map(link => [link.source, link.source === link.target ? "itself" : link.target,
          link.function, number(link.rate, 2)]))) : null,
    forwarded.length ? el("details", { class:"card" }, el("summary", {}, "Forwarded by target · cumulative responses"),
      table([{ name:"Sent to" }, { name:"Requests", number:true }], forwarded.map(([name,count])=>[name,number(count)]))) : null));
}

function requests(shown) {
  const { settled, provisional } = shown.requests;
  part("requests", [settled, provisional, shown.behind, shown.skipped], () => {
    const tiles = (rows) => el("dl", { class: "tiles" }, rows.map(([name, value]) =>
      el("div", {}, el("dt", {}, name), el("dd", {}, number(value)))));
    return card("Requests",
      settled ? [el("p", { class: "soft" }, "Final counts, from the evidence."),
        tiles([["Planned", settled.planned], ["Sent", settled.emitted],
          ["Completed", settled.completed], ["Errors", settled.errors],
          ["Cut off", settled.censored]])]
        : !provisional ? el("p", { class: "soft" }, "No request recorded.")
        : [el("p", { class: "soft" }, "Provisional: the evidence is collected at the end."),
          tiles([["Sent", provisional.sent], ["Answered", provisional.answered],
            ["Succeeded", provisional.succeeded], ["Failed", provisional.failed],
            ["Waiting", provisional.waiting]]),
          provisional.warmup.sent ? el("p", { class: "soft" },
            `Warm-up, not counted above: ${number(provisional.warmup.sent)} sent, `
            + `${number(provisional.warmup.answered)} answered.`) : null],
      shown.behind ? el("p", {}, "Still reading the recorded rows: these counts are growing.")
        : null,
      shown.skipped ? el("p", {}, `Damaged rows left out: ${number(shown.skipped)}.`) : null,
      settled ? el("p", {}, el("a", {
        href: `/api/runs/${view.id}/report`, target: "_blank", rel: "noopener",
      }, "Open the full report"), " (it can be large)") : null);
  });
}

function nodes(id, shown, resources) {
  const recorded = resources?.nodes || {};
  const all = [...shown.nodes,
    ...Object.keys(recorded).filter((name) => !shown.nodes.some((node) => node.id === name))
      .map((name) => ({ id: name }))];
  part("nodes", [all, shown.plan?.nodes, resources], () => card("Nodes",
    resources?.reason ? el("p", { class: "soft" }, `CPU and memory: ${resources.reason}.`) : null,
    all.length ? table(
      [{ name: "Node" }, { name: "Plan" }, { name: "CPU" }, { name: "Memory" },
        { name: "Reason", wrap: true }],
      all.map((node) => {
        const plan = shown.plan?.nodes[node.id], series = recorded[node.id];
        const memory = latest(series?.memory);
        return [
          shown.nodes.some((known) => known.id === node.id)
            ? el("a", { href: `#/run/${id}/node/${encodeURIComponent(node.id)}` }, node.id)
            : node.id,
          plan ? badge([plan.usable ? "good" : "warning", plan.usable ? "✓" : "!",
            plan.status || "no plan"]) : null,
          series ? el("span", {}, spark(series.cpu, `CPU of ${node.id}`),
            percent(latest(series.cpu))) : null,
          series ? el("span", {}, spark(series.memory, `Memory of ${node.id}`), bytes(memory),
            node.memoryMiB ? ` of ${bytes(node.memoryMiB * 2 ** 20)}` : "") : null,
          plan?.reason]; }))
      : el("p", { class: "soft" }, "No node recorded.")));
}

function events(shown) {
  part("events", shown.events, () => card("Latest events", shown.events.length
    ? el("ol", { class: "events" }, [...shown.events].reverse().map((event) => el("li", {},
      el("time", {}, clock(event.at)), el("strong", {}, event.kind || DASH), " ",
      [event.title, event.detail].filter(Boolean).join(": "))))
    : el("p", { class: "soft" }, "No event recorded.")));
}

const sameRepetition = (shown, source) =>
  (source.repetition ?? null) === (shown.summary.repetition ?? null);

const over = (shown) => FINISHED.includes(shown.summary.lifecycle) && !shown.behind;

function showRun(id) {
  view.id = id;
  let shown = null, resources = null;
  const state = {};
  const redraw = () => {
    if (!shown.nodes.length) {
      part("network", null, () => el("div", {}));
      return;
    }
    const ui = { el, svg, number, bytes, percent, latest, spark, clock };
    if (state.timeline) {
      part("network", ["timeline",shown.summary.repetition], () =>
        state.timeline.panel({...ui, ask, over, sameRepetition},id,()=>shown,state.timeline,()=>{
          state.timeline = null;
          redraw();
          document.getElementById("open-timeline")?.focus({preventScroll:true});
        }));
      return;
    }
    part("network", [state, shown.nodes, shown.peerGraph, shown.network, shown.windows,
      shown.observed, shown.plan, resources, shown.summary.lifecycle,
      shown.observed && Date.now()/1000-shown.observed.at>15],
      () => networkPanel(ui,id,shown,resources,state,redraw));
  };
  repeat(2, async (mine) => {
    const answer = await ask(`/api/runs/${id}`);
    if (view !== mine) return true;
    const first = !shown;
    if (shown && shown.summary.repetition !== answer.summary.repetition) {
      resources = null;
      state.node = null;
      state.fn = "";
      state.timeline = null;
    }
    shown = answer;
    document.title = `${shown.summary.name} · EdgeLab`;
    header(id, shown.summary);
    redraw();
    if (shown.summary.lifecycle === "preview") return true;
    notices(shown.summary);
    progress(shown.summary);
    requests(shown);
    traffic(shown);
    nodes(id, shown, resources);
    events(shown);
    if (first) {
      repeat(5, async () => {
        const finished = over(shown);
        const series = await ask(`/api/runs/${id}/resources`);
        if (view !== mine) return true;
        if (!sameRepetition(shown, series)) return false;
        resources = series;
        redraw();
        nodes(id, shown, resources);
        return finished && over(shown);
      });
    }
    return over(shown);
  });
}

// ---------------------------------------------------------------- node

function showNode(id, node) {
  view.id = id;
  let search = "";
  repeat(5, async (mine) => {
    const query = `?node=${encodeURIComponent(node)}`;
    const [shown, resources, logs] = await Promise.all([ask(`/api/runs/${id}`),
      ask(`/api/runs/${id}/resources${query}`), ask(`/api/runs/${id}/logs${query}`)]);
    if (view !== mine) return true;
    if ([resources, logs].some(source => !sameRepetition(shown, source))) {
      throw new Unreadable("Repetition changed. Refreshing metrics and logs…");
    }
    document.title = `${node} · ${shown.summary.name} · EdgeLab`;
    header(id, shown.summary, node);
    const series = resources.nodes[node];
    for (const [name, title, format, show] of [
      ["cpu", "CPU used, share of the machine", ".0%", percent],
      ["memory", "Memory used, bytes", ".3s", bytes]]) {
      const points = series?.[name] || [];
      const lines = [{ name: title, points, color: "--series-1" }];
      part(name, points, () => card(title, points.length
        ? [el("div", { class: "chart" }), values(lines, "Time", show)]
        : el("p", { class: "soft" }, resources.reason || "Nothing recorded for this node.")));
      const chart = view.parts.get(name).node.querySelector(".chart");
      if (chart) await draw(chart, lines, { time: true, format });
    }
    if (view !== mine) return true;
    const containers = Object.entries(series?.containers || {});
    part("containers", containers, () => card("Containers", containers.length ? table(
      [{ name: "Container" }, { name: "CPU cores" }, { name: "Memory" },
        { name: "Throttled, s per s", number: true }],
      containers.sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
        .map(([name, one]) => [name,
          el("span", {}, spark(one.cpu, `CPU of ${name}`), number(latest(one.cpu), 2)),
          el("span", {}, spark(one.memory, `Memory of ${name}`), bytes(latest(one.memory))),
          number(latest(one.throttled), 2)]))
      : el("p", { class: "soft" }, "No container recorded.")));
    part("logs", logs, () => {
      const lines = el("div", { class: "log", tabindex: 0, role: "log", "aria-live": "off",
        "aria-label": "Log lines" });
      const write = () => {
        const wanted = search.toLowerCase();
        lines.replaceChildren(...logs.lines
          .filter((line) => `${line.level} ${line.origin} ${line.text}`.toLowerCase()
            .includes(wanted))
          .map((line) => el("div", {}, el("time", {}, clock(line.at)),
            line.level ? el("b", {}, line.level) : null,
            line.origin ? el("b", {}, line.origin) : null, line.text)));
        if (!lines.children.length) lines.textContent = "No line matches.";
      };
      write();
      return card("Latest log lines", logs.reason
        ? el("p", { class: "soft" }, `Not available: ${logs.reason}.`)
        : [el("div", { class: "toolbar" }, el("input", { type: "search", id: "search",
          value: search, placeholder: "Filter by function or text",
          "aria-label": "Filter log lines",
          oninput: (event) => { search = event.target.value; write(); } })), lines]);
    });
    return over(shown);
  });
}

// ---------------------------------------------------------------- compare

const SAME = [
  ["Software fingerprint", (run) => run.manifest.environment_fingerprint],
  ["Topology", (run) => run.nodes.map((node) =>
    `${node.id} (${node.cpus ?? DASH} CPU, ${node.memoryMiB ?? DASH} MiB)`).join(", ")],
  ["Functions", (run) => (run.manifest.functions || []).join(", ")],
  ["Intervals", (run) => run.summary.epochCount],
  ["Interval length, s", (run) => run.manifest.period_seconds],
  ["Arrival profile", (run) => run.manifest.trace_sha256],
];

function showCompare(ids) {
  repeat(5, async (mine) => {
    const runs = await Promise.all(ids.map((id) => ask(`/api/runs/${id}`)));
    const epochs = await Promise.all(ids.map((id) => ask(`/api/runs/${id}/epochs`)));
    if (view !== mine) return true;
    document.title = "Compare · EdgeLab";
    const heads = [{ name: "" }, ...runs.map((run) => ({ name: run.summary.name }))];
    const different = SAME.map(([name, read]) => [name, ...runs.map((run) => {
      const value = read(run);
      return value === "" || value == null ? DASH : String(value);
    })]).filter(([, ...found]) => new Set(found).size > 1 || found.includes(DASH));
    part("compare", [runs.map((run) => [run.summary, run.requests, run.manifest]), different],
      () => el("div", {},
        el("p", { class: "soft" }, el("a", { href: "#/" }, "Experiments")),
        el("h1", {}, "Compare experiments"),
        different.length ? el("section", { class: "card notice warning" },
          el("h2", {}, "These experiments are not alike"),
          el("p", {}, "Their results may differ for these reasons:"),
          table([heads[0], ...heads.slice(1).map((head) => ({ ...head, wrap: true }))],
            different)) : null,
        el("section", { class: "card" }, el("h2", {}, "Outcome"), table(
          [heads[0], ...heads.slice(1).map((head) => ({ ...head }))],
          [["State", ...runs.map((run) => lifecycle(run.summary))],
            ["Evidence", ...runs.map((run) => validity(run.summary))],
            ["Qualification", ...runs.map((run) => qualified(run.summary))],
            ["Mode", ...runs.map((run) => run.summary.mode)],
            ...(runs.some((run) => run.summary.repetition)
              ? [["Mode and requests of", ...runs.map((run) => repetition(run.summary))]]
              : []),
            ...[["Requests planned", "planned"], ["Requests sent", "emitted"],
              ["Requests completed", "completed"], ["Requests with errors", "errors"],
              ["Requests cut off", "censored"]].map(([label, name]) =>
              [label,
                ...runs.map((run) => number(run.requests.settled?.[name]))])]))));
    const kinds = [
      ["here", "Planned to be served where they arrive", (l) => l.source === l.target],
      ["near", "Planned for a neighbour",
        (l) => l.source !== l.target && l.target !== "cloud"],
      ["cloud", "Planned for the cloud", (l) => l.source !== "cloud" && l.target === "cloud"],
    ];
    for (const [name, title, matches] of kinds) {
      const lines = runs.map((run, index) => ({
        name: run.summary.name, color: SERIES[index],
        points: epochs[index].map((epoch) => [epoch.epoch + 1, epoch.links.filter(matches)
          .reduce((sum, link) => sum + link.rate, 0)]),
      }));
      part(name, lines, () => card(`${title}, requests/s`,
        el("ul", { class: "legend" }, lines.map((line) => el("li", {},
          el("span", { style: `background:var(${line.color})` }), line.name))),
        el("div", { class: "chart" }),
        values(lines, "Interval", (value) => number(value, 2))));
      await draw(view.parts.get(name).node.querySelector(".chart"), lines,
        { x: "Interval" });
      if (view !== mine) return true;
    }
    return runs.every(over);
  });
}

// ---------------------------------------------------------------- addresses

function open(focus = true) {
  view = { parts: new Map(), turns: [] };
  main.replaceChildren();
  main.classList.remove("stale");
  connection.hidden = true;
  document.title = "EdgeLab";
  zone.textContent = utc ? "Show local time" : "Show UTC";
  zone.setAttribute("aria-pressed", String(utc));
  const [kind, first, , node] = location.hash.replace(/^#\/?/, "").split("/");
  if (kind === "run" && node) showNode(first, decodeURIComponent(node));
  else if (kind === "run" && first) showRun(first);
  else if (kind === "compare" && first) showCompare(first.split(",").slice(0, SERIES.length));
  else showList();
  if (focus) main.focus({ preventScroll: true });
}

window.addEventListener("hashchange", () => open());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) view.turns.forEach((turn) => turn());
});
themes.addEventListener("change", (event) => {
  const theme = event.target.value;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  // Plotly snapshots CSS colors when drawing. Leave the live view and its state intact.
  for (const chart of main.querySelectorAll(".chart")) chart.redrawTheme?.();
});
zone.addEventListener("click", () => {
  utc = !utc;
  localStorage.setItem("utc", utc ? "yes" : "no");
  open(false);
});
open(false);
