# Experiment bundles

A bundle defines a workload, a graph of edge nodes and one terminal cloud. EdgeLab
turns the definition into the existing calibration, qualification and experiment
workflows. The three workflows use the same VM inventory, function parameters,
peer graph and environment. The qualification matrix covers each load window.

## Preview a design

From a checkout, install the locked dependencies and create two designs.

```sh
uv sync --locked
uv run --locked edgelab bundle create bundles/ring-05 --vms 5
uv run --locked edgelab bundle create bundles/grid-10 --vms 10 --topology grid
uv run --locked edgelab web --root bundles
```

Open [the local monitor](http://127.0.0.1:8765/). Choose a bundle, switch
between **Balanced** and **Hotspot**, and select an edge, the cloud or the
generator. Preview shows configured requests per second. It needs no running VM,
SSH connection or telemetry service.

The VM count includes the cloud. Five means four edges and one cloud. Ten means
nine edges and one cloud. The native k6 generator runs on the operator host,
outside the VM count and the auction. The minimum size is three. Each guest
defaults to 2 vCPU and 4 GiB. Check the host budgets before execution. These are
workflow validation scenarios. The separately frozen scientific protocol keeps
its own topology and qualification requirements.

## Define the network in Python

A trusted Python file supplies `configure(design)`. It receives a fresh dictionary
containing the following fields.

| Field | Responsibility |
| --- | --- |
| `nodes` | VM IDs, edge or cloud role, vCPUs, RAM and replica memory pool |
| `neighbors` | Connected symmetric graph over the edge IDs |
| `functions` | Inputs and per-function resource and replica limits |
| `windows` | Named phases with rates for every edge and function, plus optional epoch counts |
| `generator` | Identity of the operator-host k6 driver |
| `environment` | Multipass sites, SSH destinations, tunnel settings, VM placement, logging and provider configuration |
| `firewall` | Temporary directional drop rules between local guests |

The [two-site example](../examples/bundles/two_sites.py) assigns alternate
edges to two remote hosts. Replace the documentation addresses and SSH aliases
before deployment. A tunnelled site publishes its ports on an operator address
reachable from the other machines. EdgeLab uses its existing SSH forwarding and
teardown. On a multi-site deployment, placement must cover every guest. The
generator stays on the operator. The monitor receives logical site names and
tunnel flags. SSH targets and key paths stay in the operator configuration.

```sh
uv run --locked edgelab bundle create bundles/two-sites --vms 10 --topology grid \
  --configure examples/bundles/two_sites.py
```

The [local policy example](../examples/bundles/local_policy.py) drops only UDP
traffic from edge-1 to edge-2 on port 15001, inside the destination VM. Built-in
filters require direct local IPv4 guests, iptables and permission to run it with
`sudo -n` in the guest. The acquisition tags each rule and release deletes the
same rule. The rule depends on both guests and is released even when Sonata
retains the VMs for reuse. The host firewall is untouched. A rule blocking a
protocol port can cause preflight or qualification to fail. For a translated
address or a remote site, supply a resource that understands the site's routing.

The same definition may implement `resources(context)` to return Sonata
resources. The context provides `nodes`, `generator` and the current run
`directory`. A guest exposes `id`, `kind`, `site`, its acquired `host` and
`command(argv)`. A guest's `lifetime` is the Sonata VM resource. Pass it in
`requires` when a custom resource needs that VM. Set `always_release=True`
for temporary rules or tunnels that must be closed even when keeping guests.
Build resource handles in the factory. Read addresses and make
changes inside acquisition, and undo only owned changes in release. Sonata
releases acquired resources before the VMs, including on measurement failures.
Keep module initialization free of side effects. Planning also calls the factory.

```sh
uv run --locked edgelab bundle create bundles/policy --vms 5 \
  --configure examples/bundles/local_policy.py
uv run --locked edgelab plan bundles/policy/calibration.yaml \
  --environment bundles/policy/environment.yaml \
  --resources examples/bundles/local_policy.py
```

Pass a file only if you trust it. Both `--configure` and `--resources` run
Python with the operator's privileges. A resource factory requires an explicit
`--resources` path at execution, matching the recorded SHA-256 of the Python file.
This check covers the named file only. Keep imported helpers and dependencies
under version control too. The web server reads data and never imports a recipe.

## Run the three stages

Use the [normal host prerequisites](one-shot-workflows.md) and a fixed
installation for all three stages. Point the NanoFaaS checkout variables at the
revisions for the selected platform. Use a fresh output directory for each run.

```sh
uv sync --locked --no-editable
.venv/bin/edgelab bundle run bundles/ring-05 --run-dir runs/ring-01 --display tui
```

For the policy example, use the same Python definition at execution.

```sh
.venv/bin/edgelab bundle run bundles/policy --run-dir runs/policy-01 \
  --resources examples/bundles/local_policy.py
```

Creation writes four YAML files and a preview index with their hashes.
Regenerate the bundle in a fresh directory after changing the design. The
generated qualification and experiment templates initially contain placeholder
references. The runner writes bound copies under the output directory using
the profile and timing artifacts produced by that invocation. A failed
qualification or a change to the calibrated profile during qualification stops
the sequence before the experiment. The usual EdgeLab preflight, supervision,
cleanup and evidence checks still apply.

## Interpret the live graph

Run `.venv/bin/edgelab web --root runs` in another terminal. Use `--cpus` on
Linux to select a spare CPU. The page is read-only and binds to loopback.

- **Observed** uses the latest ten one-second buckets from the generator.
  The input rate counts emitted requests. The error fraction and p95 use
  responses grouped by origin. Latencies are rounded to milliseconds.
  Successful responses with an explicit execution node contribute to routing.
  Missing destinations remain unplaced. Warm-up is excluded.
- **Load** groups requests by origin. **Execution** groups them by destination,
  including local executions. For example, if one edge sends 10 requests/s
  and all succeed, with 4 executed by a peer and 6 by the cloud, **Load** shows
  10 at the origin. **Execution** shows 4 at the peer and 6 at the cloud.
  If destinations are missing, the graph shows the known rates and uses a dash
  where zero cannot be established.
- **Plan** uses the latest recorded allocation. Rejected plans retain their
  diagnostics and contribute no traffic. With multiple functions, select one
  to filter planned rates and arrows. CPU, memory, latency and errors keep
  their original scope. Dashed lines show configured neighbours even if idle.
  A plan does not establish that an execution happened.
- **CPU and memory** come from Prometheus or the archived VM series. A dash
  means unavailable. Selecting a metric follows its highest measured node.
  Select a node to pin it, or use **Auto** to follow the maximum again.
  The panel flags failed admissions and CPU or known RAM usage at 90% or above.
- Requests and plans refresh every two seconds, resources every five. A stale
  window is labelled. When a repetition changes, the monitor discards earlier
  resource samples and waits for matching data. At completion the evidence
  report takes precedence over provisional counters. The web monitor never
  starts or stops a workflow.

Run `node --test tests/web/network.test.mjs` to check the monitor's traffic
calculations locally without a browser or a deployment.

## Explore intervals

Select a node on the network and open **Timeline**. Selecting the generator
first opens **All origins**, which sums emitted load across nodes. Choose a
single node to see its queue alongside the load sent to that origin. Offloading
can make those two series diverge.

- Select **Nodes** or **Functions** to compare the values at the cursor. Click
  a row to filter both charts. Clicking the same row again clears that filter.
  Each miniature trend scales to its own peak.
- Hover over either plot to inspect an interval. Click to pin it, or focus the
  interval slider and use the arrow keys. **Latest** follows new measurements.
  **Network** returns to the previous map selection.
- A preview expands each configured window into its declared intervals and
  shows configured rates only. During and after a run the monitor reads the
  latest repetition, starting at its campaign anchor and excluding warm-up.
  The first interval is numbered 1. Its time range includes the start and
  excludes the end.
- Generated requests/s counts k6 `emitted` events by their actual `emittedAt`
  time, divided by the interval length. The active interval uses elapsed
  seconds and is provisional. No recorded emission leaves a gap.
- Queue depth uses the mean and population standard deviation of valid
  `sync_queue_depth` scrapes within each interval. The band shows one standard
  deviation on each side, clipped at zero. The sample count helps identify
  incomplete coverage. **All functions** uses the global gauge with the empty
  function label. It is never added to the per-function gauges. The charts
  use the sampler's monotonic clock when aligned with the manifest and fall
  back to UTC otherwise. Missing measurements leave gaps.

Only the open timeline requests these series. The monitor reads the logs
incrementally and can take several refreshes to catch up with a long archive.
