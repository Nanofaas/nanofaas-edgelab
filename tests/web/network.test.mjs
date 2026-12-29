// Run with node --test tests/web/network.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { routeRates } from "../../src/edgelab/web/static/network.js";

const plan = {
  nodes: { a: {usable: true}, b: {usable: true} },
  links: [
    {source:"a", target:"a", function:"f", rate:2},
    {source:"a", target:"b", function:"f", rate:3},
    {source:"a", target:"b", function:"g", rate:1},
    {source:"b", target:"cloud", function:"g", rate:5},
  ],
};

test("local and remote work count once at each end of a route", () => {
  const view = routeRates(plan, null, "");
  assert.equal(view.outbound("a"), 6);
  assert.equal(view.executed("a"), 2);
  assert.equal(view.executed("b"), 4);
  assert.equal(view.executed("cloud"), 5);
  assert.equal(view.links.length, 3);
});

test("a pinned function never falls back to aggregate load when it goes idle", () => {
  const view = routeRates(plan, null, "f");
  assert.equal(view.outbound("a"), 5);
  assert.equal(view.executed("cloud"), 0);
  assert.equal(view.links.length, 2);
  const idle = routeRates(plan, null, "idle");
  assert.equal(idle.outbound("a"), 0);
  assert.equal(idle.links.length, 0);
});

test("observed rates ignore the plan filter and distinguish gaps from zero", () => {
  const observed = {seconds:10, links:[{source:"a",target:"cloud",count:60}], unplaced:1};
  const view = routeRates(null, observed, "f");
  assert.equal(view.executed("cloud"), 6);
  assert.equal(view.executed("b"), null);
  assert.equal(routeRates(null, {...observed, unplaced:0}).executed("b"), 0);
  assert.equal(routeRates(null, null).executed("cloud"), null);
});

test("rejected origins leave their missing traffic unknown", () => {
  const view = routeRates({nodes:{a:{usable:false}},links:[]}, null);
  assert.equal(view.executed("cloud"), null);
  assert.equal(view.rejected, 1);
});
