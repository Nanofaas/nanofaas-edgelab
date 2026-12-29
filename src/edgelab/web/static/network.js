// Display only the most recent snapshot. Navigation and polling belong to app.js.
const sum = list => list.reduce((a, b) => a + b, 0);
const missing = "—";
const metrics = { load: "Load", execution: "Execution", cpu: "CPU", memory: "Memory", p95: "p95", errors: "Errors" };
const norm = v => Math.max(0, Math.min(1, v));
const nameOf = node => node.kind || (node.id === "cloud" ? "cloud" : "edge");

function positions(edges, cloud, peers) {
  // Keep the layout steady across refreshes. Recognize row-major grids by their
  // vertical and horizontal neighbours. Other graphs follow the declared order.
  const cols = Math.ceil(Math.sqrt(edges.length));
  const grid = edges.length > 4 && edges.every(({id}, i) => {
    const expected = [i - cols, i + cols, ...(i % cols ? [i - 1] : []),
      ...((i + 1) % cols ? [i + 1] : [])].filter(j => edges[j]);
    return peers[id]?.length === expected.length &&
      expected.every(j => peers[id].includes(edges[j].id));
  });
  const n = Math.max(1, edges.length);
  const height = grid ? Math.max(440, 145 * Math.ceil(n / cols)) : Math.max(440, 47 * n);
  const width = grid ? Math.max(810, 345 + cols * 147) : Math.max(810, 50 * n + 190);
  const points = new Map();
  edges.forEach(({id}, i) => {
    const a = i * 2 * Math.PI / n - Math.PI / 2 + (n % 2 ? 0 : Math.PI / n);
    const x = grid ? 186 + (i % cols) * (width - 403) / (cols - 1)
      : width / 2 + (width / 2 - 188) * Math.cos(a);
    const y = grid ? 61 + Math.floor(i / cols) * (height - 146) / (Math.ceil(n / cols) - 1)
      : height / 2 - 8 + (height / 2 - 76) * Math.sin(a);
    points.set(id, [x, y]);
  });
  if (cloud) points.set(cloud.id, [width - 77, height / 2]);
  return { points, width, height };
}

function totals(links) {
  const values = new Map();
  for (const {source, target, rate} of links) {
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const key = JSON.stringify([source, target]);
    if (!values.has(key)) values.set(key, {source, target, rate: 0});
    values.get(key).rate += rate;
  }
  return [...values.values()];
}

// Origin and destination totals use the same routes. Missing assignments are
// unknown, so a zero is meaningful only when the allocation is complete.
export function routeRates(plan, observed, selected = "") {
  const links = totals(plan
    ? plan.links.filter(link => !selected || link.function === selected)
    : (observed?.links || []).map(link => ({...link, rate:link.count / observed.seconds})));
  const origins = new Map(), destinations = new Map();
  for (const {source, target, rate} of links) {
    origins.set(source, (origins.get(source) || 0) + rate);
    destinations.set(target, (destinations.get(target) || 0) + rate);
  }
  const nodes = Object.values(plan?.nodes || {});
  const rejected = nodes.filter(node => node.usable === false).length;
  const complete = plan ? !rejected && nodes.some(n => n.usable)
    : links.length > 0 && !observed?.unplaced;
  const known = value => value > 0 || complete ? value : null;
  return {
    links, rejected, known,
    outbound: key => origins.get(key) || 0,
    executed: key => known(destinations.get(key) || 0),
  };
}

export function networkPanel(ui, id, data, resources, state, refresh) {
  const { el, svg, number, bytes, percent, latest, spark, clock } = ui;
  const { nodes, plan, observed, summary } = data;
  const deployment = data.network || {};
  const generator = deployment.generator?.id || "loadgen";
  const driving = state.node === generator;
  const preview = summary.lifecycle === "preview";
  const peers = data.peerGraph || {};
  const edges = nodes.filter(node => nameOf(node) === "edge");
  const cloud = nodes.find(node => nameOf(node) === "cloud");
  const window = data.windows?.[state.window || 0];
  const usingPlan = !!plan && (!observed || state.layer === "plan");
  const layer = preview ? "design" : usingPlan ? "plan" : "observed";
  const active = preview ? "load" : state.metric || "load";
  const rows = observed?.nodes || {};
  const selected = usingPlan ? state.fn || "" : "";
  const functions = usingPlan ? [...new Set([...plan.links.map(l => l.function), selected])]
    .filter(Boolean).sort() : [];
  const {links, outbound, executed, known, rejected} = routeRates(usingPlan ? plan : null, observed, selected);
  const inputs = node => {
    if (preview) {
      const rates = window?.rates[node.id];
      return rates ? sum(Object.values(rates)) : null;
    }
    if (usingPlan) return plan.nodes[node.id]?.usable ? outbound(node.id) : null;
    return rows[node.id] ? rows[node.id].sent / observed.seconds : null;
  };
  const labels = {
    load: preview ? "Offered load" : usingPlan ? "Planned origin rate" : "Sent by origin",
    execution: usingPlan ? "Planned execution" : "Reported execution",
    cpu: "CPU utilization", memory: "Memory used", p95: "Response p95", errors: "Failed responses",
  };
  const amount = (key, v) => v == null ? missing : key === "memory" ? bytes(v)
    : ["cpu","errors"].includes(key) ? percent(v)
    : key === "p95" ? number(v) + " ms" : number(v, 2) + " /s";
  const detailed = nodes.map(node => {
    const series = resources?.nodes?.[node.id], r = rows[node.id];
    const values = {load: inputs(node), execution: executed(node.id), cpu:latest(series?.cpu), memory:latest(series?.memory),
      p95:r?.p95Ms, errors:r?.answered ? r.failed / r.answered : null};
    const value = values[active];
    return { ...node, series, values, value };
  });
  const ranking = detailed.filter(n => n.value != null).sort((a,b) => b.value - a.value);
  const peak = ranking[0];
  const focus = driving ? null : detailed.find(n => n.id === state.node) || peak || detailed[0];
  const intensity = node => {
    if (node.value == null) return 0;
    if (active === "cpu" || active === "errors") return norm(node.value);
    if (active === "memory" && node.memoryMiB) return norm(node.value / (node.memoryMiB * 2 ** 20));
    return norm(node.value / (peak?.value || 1));
  };
  const change = (key, value) => {
    state[key] = value;
    refresh();
  };
  const option = (key, value, text, pressed) => el("button", {
    id: "net-" + key + "-" + value, type: "button", "aria-pressed": String(pressed),
    onclick: () => change(key, value),
  }, text);
  const segment = (...items) => el("div", {class: "segment"}, ...items);
  const hint = text => el("span", {class: "soft"}, text);
  const info = (label, value, note) => el("div", {class:"stat"},
    hint(label), el("strong", {}, value), el("small", {}, note));
  const load = detailed.map(n=>n.values.load).filter(v=>v!=null);
  const replies = sum(Object.values(rows).map(r=>r.answered));
  const errors = sum(Object.values(rows).map(r=>r.failed));
  const local = sum(links.filter(l=>l.source===l.target).map(l=>l.rate));
  const remote = links.filter(l=>l.source!==l.target);
  const horizontal = sum(remote.filter(l=>l.target!==cloud?.id).map(l=>l.rate));
  const distant = sum(remote.filter(l=>l.target===cloud?.id).map(l=>l.rate));
  const rate = value => amount("load", known(value));
  const cpu = detailed.filter(n=>n.values.cpu!=null).sort((a,b)=>b.values.cpu-a.values.cpu)[0];
  const stats = el("div",{class:"stats"},
    info(labels.load,load.length ? amount("load",sum(load)) : missing,
      preview ? window?.id : usingPlan ? "Interval " + (plan.epoch+1) : "10 s rolling window"),
    preview ? info("Compute",number(sum(nodes.map(n=>n.cpus)))+" vCPU",nodes.length+" virtual machines")
      : info("Inter-edge",rate(horizontal),usingPlan?"Planned transfer":"Reported execution"),
    preview ? info("Memory",bytes(sum(nodes.map(n=>n.memoryMiB))*2**20),"Across all guests")
      : info("To cloud",rate(distant),usingPlan?"Planned transfer":"Reported execution"),
    preview ? info("Peer links",number(sum(Object.values(peers).map(v=>v.length))/2),"Bidirectional")
      : info("Peak CPU",percent(cpu?.values.cpu),cpu?.id || "No sample"),
    preview ? info("Load windows",number(data.windows.length),"Per mode")
      : info("Failed responses",replies ? percent(errors/replies):missing,
        replies ? number(errors)+" of "+number(replies)+" responses":"No recent responses"));

  const {points,width,height}=positions(edges,cloud,peers);
  const path = (d,cls,attrs={}) => svg("path",{d,class:cls,...attrs});
  const lines = [];
  for (const [source,targets] of Object.entries(peers)) {
    for (const target of targets) {
      if (target <= source || !points.has(source) || !points.has(target)) continue;
      const near = [source,target].includes(focus?.id);
      lines.push(path("M"+points.get(source)+"L"+points.get(target),near?"peer near":"peer"));
    }
  }
  const gen = [69,height/2];
  const highest = Math.max(0.001,...remote.map(l=>l.rate));
  const route = (from,to,label,share,kind) => {
    const [x,y]=from, [tx,ty]=to, dx=tx-x,dy=ty-y;
    const length=Math.hypot(dx,dy), c=kind==="ingress" ? 0 : Math.min(45,length*.13);
    const cx=(x+tx)/2+dy/length*c,cy=(y+ty)/2-dx/length*c;
    const shorten=(a,b,margin)=>{
      const factor=margin/Math.hypot(cx-a,cy-b);
      return [a+(cx-a)*factor,b+(cy-b)*factor];
    };
    const d="M"+shorten(x,y,kind==="ingress"?29:41)+"Q"+[cx,cy]+" "+shorten(tx,ty,49);
    return svg("g",{class:"route "+kind,role:"img","aria-label":label},
      svg("title",{},label),path(d,"route-base",{"stroke-width":1.6+share*3.4,"marker-end":"url(#arrow-"+kind+")"}),
      path(d,"pulse"));
  };
  const flows=[];
  if (!usingPlan) for (const n of detailed) {
    if (!n.values.load || (!driving && n.id!==focus?.id && edges.length>5)) continue;
    flows.push(route(gen,points.get(n.id),generator+" → "+n.id+" · "+amount("load",n.values.load),
      n.values.load/Math.max(...load,1),"ingress"));
  }
  for(const l of remote) {
    if(!points.has(l.source)||!points.has(l.target))continue;
    if (state.node && !driving && ![l.source,l.target].includes(state.node)) continue;
    flows.push(route(points.get(l.source),points.get(l.target),
      l.source+" → "+l.target+" · "+amount("load",l.rate),l.rate/highest,l.target===cloud?.id?"distant":"transfer"));
  }
  const text = (y,cls,content)=>svg("text",{x:0,y,class:cls,"text-anchor":"middle"},content);
  const select = node => change("node",node.id===state.node ? null : node.id);
  const glyphs=detailed.map(node=>{
    const [x,y]=points.get(node.id);
    const isCloud = node.id===cloud?.id;
    const share=intensity(node);
    const alarm=(active==="cpu"||active==="memory"&&node.memoryMiB)&&share>=.9 ||
      (active==="errors"&&share>0) || plan?.nodes[node.id]?.usable===false;
    const value=amount(active,node.value);
    const site=deployment.placement?.[node.id];
    const tunnel=deployment.tunnels?.includes(site);
    const name=node.id.length>14?node.id.slice(0,12)+"…":node.id;
    return svg("g",{class:"machine "+(isCloud?"cloud ":"")+(alarm?"alarm ":"")+(node.id===focus?.id?"selected":""),
      transform:"translate("+[x,y]+")",tabindex:0,role:"button",id:"machine-"+node.id,
      "data-node":node.id,"aria-label":node.id+" · "+labels[active]+" "+value,"aria-pressed":String(node.id===state.node),
      onclick:()=>select(node),onkeydown:e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();select(node);}}},
      svg("title",{},node.id+" · "+value),
      svg("circle",{r:43,class:"halo"}),svg("circle",{r:36,class:"disk"}),
      node.value==null ? null : svg("circle",{r:36,class:"gauge",pathLength:100,
        transform:"rotate(-90)","stroke-dasharray":(100*share)+" 100"}),
      isCloud ? path("M-12 3a6 6 0 0 1 4-11a9 9 0 0 1 17 2a5 5 0 0 1 2 10H-12","cloud-icon",
        {transform:"translate(0,-6) scale(.72)"}) : text(-6,"role",alarm ? "CHECK":"EDGE"),
      text(13,"reading",value),text(57,"name",name),
      site ? text(71,"site",site + (tunnel?" · SSH":"")) : null);
  });
  const selectGenerator = () => change("node", driving ? null : generator);
  const map=svg("svg",{class:"topology"+(state.zoom?" expanded":""),viewBox:"0 0 "+width+" "+height,role:"group",
    "aria-label":"Topology and traffic",style:"--canvas-width:"+Math.round(width*.84)+"px"},
    svg("defs",{},["transfer","distant","ingress"].map(kind=>svg("marker",{
      id:"arrow-"+kind,class:kind,viewBox:"0 0 8 8",refX:6,refY:4,markerWidth:10,markerHeight:10,
      markerUnits:"userSpaceOnUse",orient:"auto"},path("M0 0L8 4L0 8Z","tip")))),
    lines,flows,svg("g",{class:"generator",id:"generator",transform:"translate("+gen+")",
      "aria-label":generator,role:"button",tabindex:0,"aria-pressed":String(driving),onclick:selectGenerator,
      onkeydown:e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();selectGenerator();}}},
      svg("rect",{x:-26,y:-26,width:52,height:52,rx:14}),
      path("M-16 0h8l5-12 7 24 6-12h6","signal"),
      text(46,"name",generator),text(62,"role","GENERATOR")),glyphs);
  const detail = (label,content) => el("div",{class:"reading-row"},hint(label),el("b",{},content));
  const details = [];
  if(driving){
    details.push(el("div",{class:"eyebrow"},"Load generator"),
      el("div",{class:"node-heading"},el("h3",{},generator),option("node",null,"Auto",false)),
      hint("k6 · "+(deployment.generator?.location || "operator-host")),
      detail(labels.load,load.length?amount("load",sum(load)):missing),
      detail("Origins",load.length),detail("Responses · 10 s",observed?number(replies):missing),
      detail("Failed · 10 s",observed?number(errors):missing),
      el("div",{class:"eyebrow"},"Origins by rate"),
      ...detailed.filter(n=>n.values.load!=null).sort((a,b)=>b.values.load-a.values.load)
        .slice(0,8).map(n=>detail(n.id,amount("load",n.values.load))));
  }
  if(focus){
    const machine = nameOf(focus);
    const site=deployment.placement?.[focus.id];
    const ips=peers[focus.id]||[];
    details.push(el("div",{class:"eyebrow"},state.node?"Pinned node":peak?"Highest "+metrics[active]:"Node details"),
      el("div",{class:"node-heading"},el("h3",{},focus.id),
        state.node?option("node",null,"Auto",false):null),
      hint([machine==="cloud"?"Terminal cloud":"Edge node",site, deployment.tunnels?.includes(site)?"SSH tunnel":null].filter(Boolean).join(" · ")),
      detail(labels.load,amount("load",focus.values.load)));
    if (preview){
      details.push(detail("vCPU",focus.cpus),detail("Memory",bytes(focus.memoryMiB*2**20)),
        detail("Peers",ips.length?ips.join(", "):missing));
      for(const [fn,v] of Object.entries(window?.rates[focus.id]||{}))details.push(detail(fn,amount("load",v)));
    }else{
      for(const k of ["execution","cpu","memory","p95","errors"]){
        const line=focus.series?.[k];
        details.push(detail(labels[k],[line?.length?spark(line,labels[k]):null,amount(k,focus.values[k])]));
      }
      const routes=links.filter(l=>l.source===focus.id||l.target===focus.id);
      if(routes.length)details.push(el("div",{class:"eyebrow"},usingPlan?"Planned routes":"Reported routes"));
      routes.sort((a,b)=>b.rate-a.rate).slice(0,4).forEach(l=>details.push(detail(
        l.source===l.target?"Local":l.source+" → "+l.target,amount("load",l.rate))));
      details.push(el("a",{class:"inspect",href:"#/run/"+id+"/node/"+encodeURIComponent(focus.id)},"Metrics and logs  ↗"));
    }
    for (const rule of deployment.firewall||[]) if ([rule.source,rule.target].includes(focus.id))
      details.push(detail(rule.source+" → "+rule.target,rule.action+" "+rule.protocol+"/"+rule.port));
  }
  const siteCount = new Set(Object.values(deployment.placement || {})).size;
  const description = preview ? "Preview · no machines acquired" : usingPlan ?
    "Planned routes · "+rate(local)+" local"+(rejected?" · "+rejected+" rejected":"") : observed ?
      "Responses · "+clock(new Date(observed.at*1000).toISOString())+" · "+observed.unplaced+" without destination" :
      "Waiting for timestamped requests";
  const filter = functions.length > 1 || selected ? el("select", {
    id:"plan-function", "aria-label":"Plan function",
    onchange: event => change("fn", event.target.value),
  }, el("option", {value:"", selected:!selected}, "All functions"),
    functions.map(fn => el("option", {value:fn, selected:fn===selected}, fn))) : null;
  const caption = active==="load"||active==="execution"||active==="p95"?"Rings relative to peak":
    active==="memory"?"Rings relative to VM capacity or peak":"Rings show percentages";
  return el("section",{class:"network"},
    stats,
    el("div",{class:"network-shell"},
      el("div",{class:"network-title"},
        el("h2",{},"Network",hint("  /  "+nodes.length+" VMs"+(siteCount?"  ·  "+siteCount+" sites":""))),
        el("button",{id:"open-timeline",type:"button",onclick:async event=>{
          const button=event.currentTarget;
          let module;
          try {
            module = await import("./timeline.js");
          } catch {
            button.textContent="Timeline unavailable · Check connection or restart EdgeLab";
            return;
          }
          if (!button.isConnected) return;
          change("timeline",{node:focus?.id || "",fn:selected,panel:module.timelinePanel});
          document.getElementById("return-map")?.focus({preventScroll:true});
        }},svg("svg",{viewBox:"0 0 20 16",width:19,height:16,"aria-hidden":"true"},
          path("M1 14h18M2 10l5-6 5 4 6-7","",{fill:"none",stroke:"currentColor","stroke-width":1.8})), "Timeline"),
        preview ? segment(data.windows.map((w,i)=>option("window",i,w.id,i===(state.window||0)))) :
          [segment(observed?option("layer","observed","Observed",layer==="observed"):null,
            plan?option("layer","plan","Plan",usingPlan):null),
          el("div",{class:"segment metrics"},Object.entries(metrics).map(([k,label])=>option("metric",k,label,active===k)))]),
      el("div",{class:"network-body"},
        el("div",{class:"graph"},
          el("div",{class:"net-caption"},filter,hint(description),
            hint(preview?"Select a node":caption),el("button",{id:"fit",type:"button",onclick:()=>change("zoom",!state.zoom)},state.zoom?"Fit":"Zoom")),
          el("div",{class:"scroll canvas"},map),
          el("div",{class:"map-key"},
            Object.keys(peers).length?el("span",{class:"key-peer"},"Peer link"):null,
            !usingPlan?el("span",{class:"key-load"},edges.length>5&&!driving?"Selected input":"Input"):null,
            el("span",{class:"key-edge"},"Edge"),el("span",{class:"key-cloud"},"Cloud"),
            hint(preview?"Configured requests/s":selected?"Filter applies to planned rates only":"Rates in requests/s"))),
        el("aside",{class:"inspector"},details))),
    !preview && observed && Date.now()/1000-observed.at>15 && summary.lifecycle==="running"
      ? el("p",{class:"notice warning"},"Generator data is stale. Showing the last recorded window.") : null);
}

export function designCard(el, svg, run, design) {
  const edges = (design?.nodes || []).filter(n => nameOf(n)==="edge");
  const cloud = design?.nodes.find(n => nameOf(n)==="cloud");
  const peers = design?.peerGraph || {};
  const {points,width,height}=positions(edges,cloud,peers);
  const links=[];
  for(const [key,targets] of Object.entries(peers)){
    for(const to of targets){
      if(to>key && points.has(key) && points.has(to)){
        links.push(svg("path",{d:"M"+points.get(key)+"L"+points.get(to),stroke:"var(--peer)","stroke-width":5}));
      }
    }
  }
  const sites=new Set(Object.values(design?.network?.placement || {})).size;
  const tags = [sites?sites+" sites":"Local",design?.network?.tunnels?.length?"SSH tunnel":null,
    design?.network?.firewall?.length?"Firewall":null].filter(Boolean);
  return el("a",{class:"design-card",href:"#/run/"+run.id},
    svg("svg",{viewBox:"0 0 "+width+" "+height,"aria-hidden":"true"},
      links,[...points].map(([key,[cx,cy]])=>svg("circle",{cx,cy,r:24,fill:"var(--disk)",
        stroke:key===cloud?.id?"var(--cloud-tone)":"var(--edge-tone)","stroke-width":8})),
      svg("rect",{x:45,y:height/2-24,width:48,height:48,rx:11,fill:"var(--driver)",stroke:"var(--input-tone)","stroke-width":7})),
    el("div",{},el("span",{class:"eyebrow"},tags.join(" · ")),
      el("h3",{},run.name),el("span",{class:"soft"}, design?
        edges.length+" edges · 1 cloud · "+design.windows.length+" windows":"Preview unavailable")),
    el("span",{class:"launch","aria-hidden":"true"},"↗"));
}
