"""Example inventory. Replace the documentation addresses with reachable ones."""


def configure(design):
    """Put odd and even edges on different sites and tunnel the second."""
    design["generator"]["id"] = "driver"
    design["environment"].update(
        sites={
            "west": {
                "ssh": "lab-west",
                "address": "192.0.2.10",
                "architecture": "arm64",
            },
            "east": {
                "ssh": "lab-east",
                # An address of the operator reachable from both sites.
                "address": "192.0.2.20",
                "architecture": "arm64",
                "tunnel": True,
            },
        },
        placement={
            vm["id"]: "west" if vm["kind"] == "cloud" or i % 2 == 0 else "east"
            for i, vm in enumerate(design["nodes"])
        },
        logging={"cpus": [0]},
    )
