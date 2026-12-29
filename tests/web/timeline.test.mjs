import test from "node:test";
import assert from "node:assert/strict";
import { intervals, series } from "../../src/edgelab/web/static/timeline.js";

const sample = {
  period: 10, elapsed: 25,
  load: [[0,"a","f",10], [0,"a","g",30], [0,"b","f",20], [2,"a","f",20]],
  queues: [[0,"a","",5,8,2], [0,"a","f",5,5,1], [1,"a","g",1,0,0]],
};

test("actual load uses elapsed time only for the open interval", () => {
  const data = intervals(sample);
  assert.deepEqual(series(data,"","").map(p=>p.rate),[6,null,4]);
  assert.deepEqual(series(data,"a","").map(p=>p.rate),[4,null,4]);
  assert.deepEqual(series(data,"","f").map(p=>p.rate),[3,null,4]);
  assert.equal(series(data,"a","f")[0].rate,1);
});

test("global depth is distinct from a function and never pooled across machines", () => {
  const data = intervals(sample);
  assert.equal(series(data,"","")[0].mean,null);
  assert.equal(series(data,"a","")[0].mean,8);
  assert.equal(series(data,"a","f")[0].sigma,1);
  assert.equal(series(data,"a","g")[1].mean,0);
  assert.equal(series(data,"a","g")[0].mean,null);
});

test("previews expand windows without fabricating observations", () => {
  const data=intervals({windows:[{id:"low",epochs:2,rates:{a:{f:0}}},{id:"busy",rates:{a:{f:9}}}]});
  const points=series(data,"a","f");
  assert.deepEqual(points.map(p=>p.rate),[0,0,9]);
  assert.deepEqual(points.map(p=>p.mean),[null,null,null]);
});

test("the open interval is provisional even if it has only queue observations", () => {
  const data = intervals({period:10,elapsed:12,load:[],queues:[[1,"a","",2,3,1]]});
  assert.equal(data[1].partial,true);
  assert.equal(series(data,"a","")[1].rate,null);
});

test("a corrupt timestamp cannot allocate millions of blank chart slots", () => {
  assert.throws(()=>intervals({period:10, load:[[100001,"a","f",1]],queues:[]}),RangeError);
});
