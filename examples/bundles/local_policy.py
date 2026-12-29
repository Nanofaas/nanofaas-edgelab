"""One local guest policy and a Sonata resource with a run-scoped lifetime."""

import json

from edgelab.bundles import Context, resource_of


def configure(design):
    """Keep UDP test traffic off the second edge. Leave operator SSH alone."""
    design["firewall"].append(
        {
            "source": "edge-1",
            "target": "edge-2",
            "protocol": "udp",
            "port": 15001,
            "action": "drop",
        }
    )


def resources(context: Context):
    """Record the lifetime of the acquired guest inventory for each stage."""
    events = context.directory / "network-events.jsonl"

    def record(event):
        with events.open("a") as out:
            out.write(json.dumps(event) + "\n")

    def acquire(_inputs):
        inventory = {key: guest.host for key, guest in context.nodes.items()}
        record({"event": "up", "guests": inventory})
        return list(inventory)

    def release(_inputs, names):
        record({"event": "down", "guests": names})

    return [resource_of("Track guest inventory", acquire, release)]
