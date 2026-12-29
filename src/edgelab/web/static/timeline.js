// The empty function on a queue gauge is the node total, never an extra function.
export function intervals(data) {
  if (data.windows) return data.windows.flatMap(w => {
    const load = Object.entries(w.rates).flatMap(([node, rates]) =>
      Object.entries(rates).map(([fn, rate]) => [node, fn, rate]));
    return Array.from({length:w.epochs || 1}, () => ({load, queues:[], name:w.id}));
  });
  const result = [];
  function at(i) {
    if (!Number.isSafeInteger(i) || i < 0 || i - result.length > 100000) {
      throw new RangeError("Invalid interval gap. Check the campaign clock.");
    }
    while (result.length <= i) result.push({load:[], queues:[]});
    return result[i];
  }
  for (const [i,node,fn,count] of data.load) {
    const bucket = at(i);
    const elapsed = data.elapsed == null ? data.period : data.elapsed - i * data.period;
    if (elapsed > 0) bucket.load.push([node,fn,count / Math.min(elapsed, data.period)]);
  }
  for (const [i,...row] of data.queues) at(i).queues.push(row);
  if (data.elapsed != null) {
    const active = result[Math.floor(data.elapsed/data.period)];
    if (active) active.partial = true;
  }
  return result;
}

export function series(buckets, node, fn) {
  return buckets.map(bucket => {
    let rate = null;
    for (const [origin, name, value] of bucket.load) {
      if ((!node || origin === node) && (!fn || name === fn)) rate = (rate ?? 0) + value;
    }
    const queue = bucket.queues.find(([target,name]) => target === node && name === fn);
    return {rate, n:queue?.[2], mean:queue?.[3] ?? null, sigma:queue?.[4]};
  });
}

// Keep gaps as separate paths. Both plots use the same interval centers.
function plot(ui, points, field, title, inspect) {
  const {el, svg, number} = ui;
  const depth = field === "mean";
  const values = points.map(p => p[field]);
  const reading = el("b",{});
  const head = el("div", {class:"trend-head"}, el("h3",{},title), reading,
    el("span",{class:"soft"},depth ? "Mean ± 1σ · requests" : "Requests / s"));
  const panel = el("div",{class:"trend " + field}, head);
  if (!values.some(v=>v!=null)) {
    panel.append(el("p",{class:"soft empty-trend"},depth
      ? "No queue samples for this selection." : "No recorded emissions for this selection."));
    return panel;
  }
  const max = points.reduce((m,p) => Math.max(m,(p[field] ?? 0) + (depth ? p.sigma || 0 : 0)),0);
  const ceiling = max ? Number((max*1.12).toPrecision(2)) : 1;
  const x = i => (i+.5)*1000/points.length;
  const y = v => 150 * (1 - Math.max(0,v)/ceiling);
  const ticks = Math.min(points.length,5);
  const labels = Array.from({length:ticks},(_,k)=>{
    const index = Math.round(k*(points.length-1)/Math.max(1,ticks-1));
    return el("span",{class:"time-tick",style:"left:"+x(index)/10+"%"},index+1);
  });
  const shapes = [];
  let i = 0;
  while (i < points.length) {
    if (values[i] == null) { i++; continue; }
    const first = i;
    const line = [], upper = [], lower = [];
    while (i < points.length && values[i]!=null) {
      const v = values[i], d = points[i].sigma;
      line.push([x(i),y(v)]);
      if (depth) {
        upper.push([x(i),y(v+d)]);
        lower.push([x(i),y(v-d)]);
      }
      i++;
    }
    const last = i-1;
    if (!depth) {
      shapes.push(svg("polygon",{points:[[x(first),150],...line,[x(last),150]].join(" "),class:"band"}));
    } else if (first === last) {
      shapes.push(svg("line",{x1:x(first),x2:x(first),y1:upper[0][1],y2:lower[0][1],class:"whisker"}));
    } else {
      shapes.push(svg("polygon",{points:[...upper,...lower.reverse()].join(" "),class:"band"}));
    }
    shapes.push(svg("polyline",{points:line.join(" "),class:"average"}));
    if (points.length <= 60 || first === last) {
      for (const [cx,cy] of line) shapes.push(svg("line",{x1:cx,y1:cy,x2:cx+.01,y2:cy,class:"sample"}));
    }
  }
  const move = event => {
    const rect = event.currentTarget.getBoundingClientRect();
    const index = Math.floor(points.length * (event.clientX - rect.left) / rect.width);
    inspect(Math.min(points.length-1,Math.max(0,index)), event.type === "click");
  };
  panel.append(el("div",{class:"plot-row"},
    el("div",{class:"scales"},[ceiling,ceiling/2,0].map(v=>el("span",{},number(v,3)))),
    el("div",{class:"plot",onpointermove:move,onclick:move,onpointerleave:()=>inspect(null)},
      svg("svg",{viewBox:"0 0 1000 150",preserveAspectRatio:"none","aria-hidden":"true"},shapes),
      labels,el("span",{class:"cursor"}),el("span",{class:"dot"}))));
  panel.querySelector(".plot").mark = index => {
    const box = panel.querySelector(".plot");
    reading.textContent = number(values[index],3);
    box.style.setProperty("--x",x(index)/10+"%");
    box.querySelector(".dot").hidden = values[index] == null;
    box.style.setProperty("--y",y(values[index])/1.5+"%");
  };
  return panel;
}

export function timelinePanel(ui, id, shown, selection, back) {
  const {el,number,ask,over,sameRepetition} = ui;
  const preview = shown().summary.lifecycle === "preview";
  let node = selection.node, fn = selection.fn, fixed = null, buckets = [], period = null;
  let byNode = !node;
  const fmt = n => number(n,3);
  const button = (text,onclick,attrs={}) => el("button",{type:"button",onclick,...attrs},text);
  const pick = (label,change) => el("select",{"aria-label":label,onchange:e=>change(e.target.value)});
  const origin = pick("Timeline node",value=>{node=value;byNode=!node;render();});
  const functionPick = pick("Timeline function",value=>{fn=value;render();});
  const status = el("span",{class:"soft"});
  const charts = el("div",{class:"trends"});
  const details = el("aside",{class:"trend-details"});
  const footer = el("div",{class:"time-control"});
  const shell = el("section",{class:"network-shell timeline"},
    el("div",{class:"network-title"},
      button("← Network",back,{id:"return-map"}),el("h2",{},"Timeline"),
      origin,functionPick),
    el("div",{class:"network-body"},el("div",{class:"history"},charts,footer),details),
    el("div",{class:"map-key"},status,
      el("span",{class:"soft"},preview?"Configured rates only · No measurements":
        "Gaps indicate missing data · Select an interval to pin it")));
  const slider = el("input",{type:"range",min:0,step:1,"aria-label":"Interval",
    oninput:()=>inspect(Number(slider.value),true)});
  const follow = button("Latest",()=>{fixed=null;inspect(null);});
  const counter = el("b",{});
  const info = el("div",{class:"interval-info"});
  const list = el("div",{class:"breakdown"});
  const tabs = el("div",{class:"segment"});
  const summary = el("div",{class:"trend-summary"});
  const selectDimension = compare => {byNode=compare;render();};
  tabs.append(button("Nodes",()=>selectDimension(true)),button("Functions",()=>selectDimension(false)));
  details.append(info,summary,tabs,list);
  footer.append(counter,slider,follow);
  let points = [], rows = [];
  function inspect(index, pin=false) {
    if (pin) fixed = index;
    const i = fixed ?? index ?? buckets.length-1;
    const p = points[i];
    if (!p) return;
    slider.value = String(i);
    slider.setAttribute("aria-valuetext","Interval "+(i+1)+", load "+fmt(p.rate)+
      (p.n ? ", queue mean "+fmt(p.mean)+", standard deviation "+fmt(p.sigma) : ""));
    follow.setAttribute("aria-pressed",String(fixed==null));
    counter.textContent = (i+1)+" / "+buckets.length;
    charts.querySelectorAll(".plot").forEach(box=>box.mark(i));
    const span = period ? fmt(i*period)+"–"+fmt((i+1)*period)+" s" : buckets[i].name;
    info.textContent = ["Interval "+(i+1),span,buckets[i].partial?"In progress":null].filter(Boolean).join(" · ");
    const reading = (label,value) => el("div",{class:"reading-row"},el("span",{class:"soft"},label),el("b",{},value));
    summary.replaceChildren(reading(preview?"Configured":"Generated",fmt(p.rate)+" /s"));
    if (!preview && node) summary.append(
      reading("Queue mean ± σ",p.n ? fmt(p.mean)+" ± "+fmt(p.sigma) : "—"),
      reading("Valid samples",p.n ?? "—"));
    for (const row of rows) {
      row.rate.textContent = fmt(row.points[i].rate);
      row.depth.textContent = fmt(row.points[i].mean);
    }
  }
  function options(select,any,names,current) {
    const keys = ["",...names];
    if (current && !keys.includes(current)) keys.push(current);
    if (JSON.stringify(keys) !== select.dataset.keys) {
      select.dataset.keys = JSON.stringify(keys);
      select.replaceChildren(...keys.map(k=>el("option",{value:k},k||any)));
    }
    select.value=current;
  }
  function render() {
    const nodes = shown().nodes.map(n=>n.id);
    const functions = new Set(shown().manifest.functions || []);
    for (const bucket of buckets) for (const [,name] of [...bucket.load,...bucket.queues]) {
      if (name) functions.add(name);
    }
    options(origin,"All origins",nodes,node);
    options(functionPick,"All functions",functions,fn);
    points = series(buckets,node,fn);
    footer.hidden = details.hidden = !points.length;
    if (!points.length) {
      charts.replaceChildren(el("p",{class:"soft"},"No measured intervals available yet."));
      return;
    }
    slider.max=String(points.length-1);
    if (fixed>=points.length) fixed=null;
    charts.replaceChildren(plot(ui,points,"rate",preview?"Configured load":"Generated load",inspect));
    if (node && !preview) {
      charts.append(plot(ui,points,"mean","Queue depth",inspect));
    } else {
      charts.append(el("p",{class:"soft"},preview?"Queue depth becomes available during measurement.":
        "Choose a node to inspect its queue. Each queue is measured separately."));
    }
    tabs.children[0].setAttribute("aria-pressed",String(byNode));
    tabs.children[1].setAttribute("aria-pressed",String(!byNode));
    const withDepth = !preview && (byNode || node);
    const focus = [...list.children].indexOf(document.activeElement);
    const scroll = list.scrollTop;
    list.replaceChildren(el("div",{class:"break-row soft"},el("span",{},byNode?"Node":"Function"),
      el("span",{class:"mini"},"Load"),el("span",{},"Req/s"),withDepth?el("span",{},"Queue μ"):null));
    rows = [...(byNode ? nodes : functions)].map(key=>{
      const rate=el("span",{}), depth=el("span",{});
      const choose=()=>{
        if (byNode) node=node===key?"":key;
        else fn=fn===key?"":key;
        render();
      };
      const history=series(buckets,byNode?key:node,byNode?fn:key);
      const trend = ui.spark(history.map((p,i)=>[i,p.rate]),key+" load trend");
      list.append(button([el("span",{title:key},key),el("span",{class:"mini"},trend),rate,withDepth?depth:null],choose,
        {class:"break-row","aria-pressed":String(key===(byNode?node:fn))}));
      return {rate,depth,points:history};
    });
    list.scrollTop=scroll;
    if (focus>0) list.children[focus]?.focus({preventScroll:true});
    inspect(null);
  }
  if (preview) {
    buckets=intervals({windows:shown().windows});
    status.textContent="Preview · One point per configured interval";
    render();
  } else {
    status.textContent="Reading recorded intervals…";
    const update = async () => {
      if (!shell.isConnected) return;
      let delay=3000;
      if (!document.hidden) {
        try {
          const finished = over(shown());
          const data = await ask("/api/runs/"+id+"/timeline");
          if (!shell.isConnected || !sameRepetition(shown(), data)) return;
          period=data.period;
          buckets=intervals(data);
          status.textContent = !data.period ? "Waiting for the campaign clock" :
            data.period+" s per interval"+(data.behind?" · Reading history…":finished?" · Recorded":" · Live");
          render();
          if (finished && !data.behind) return;
          if (data.behind) delay=150;
        } catch (error) {
          if (error instanceof RangeError) {
            status.textContent=error.message;
            return;
          }
          status.textContent="Timeline unavailable · Retrying…";
        }
      }
      setTimeout(update,delay);
    };
    requestAnimationFrame(update);
  }
  return shell;
}
