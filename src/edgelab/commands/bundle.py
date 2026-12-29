"""Expand a trusted design once and run its three regular EdgeLab workflows."""

import argparse
from pathlib import Path

from edgelab.bundles.workflow import create_bundle, execute_bundle
from edgelab.tasks.artifacts import fingerprint_document


def main(argv: list[str]) -> None:
    """Create or execute an experiment bundle."""
    parser = argparse.ArgumentParser(prog="edgelab bundle", description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    create = actions.add_parser("create", help="expand a topology without provisioning")
    create.add_argument("directory", type=Path)
    create.add_argument(
        "--vms", type=int, required=True, help="total including one cloud"
    )
    create.add_argument("--topology", choices=("ring", "grid"), default="ring")
    create.add_argument(
        "--configure",
        type=Path,
        help="execute a trusted Python file defining configure(design)",
    )
    launch = actions.add_parser(
        "run", help="calibrate, qualify and measure in sequence"
    )
    launch.add_argument("directory", type=Path)
    launch.add_argument(
        "--resources",
        type=Path,
        help="trusted Python definition with resources(context)",
    )
    launch.add_argument("--run-dir", type=Path, required=True)
    launch.add_argument(
        "--display", choices=("console", "tui", "json", "none"), default="console"
    )
    args = parser.parse_args(argv)
    try:
        if args.action == "create":
            create_bundle(args.directory, args.vms, args.topology, args.configure)
            print(f"Created {args.directory} for {args.vms - 1} edges and one cloud")
        else:
            from edgelab.commands.run import run

            if fingerprint_document()["development"]:
                raise ValueError(
                    "qualification requires uv sync --locked --no-editable"
                )
            execute_bundle(
                args.directory,
                args.run_dir,
                display=args.display,
                execute=run,
                resources=args.resources,
            )
    except (OSError, ValueError, TypeError, KeyError) as error:
        parser.error(str(error))
