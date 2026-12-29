"""Small deployment boundary for Python experiment definitions.

Only the adapter in the plan builder knows about EdgeLab's VM providers.
A resource's acquire/release functions can read the address once the VM is up.
"""

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from ipaddress import IPv4Address
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

from nanolab.api import resource_of as resource_of
from pydantic import BaseModel, ConfigDict, Field, PrivateAttr
from sonata_engine import Resource


class Generator(BaseModel):
    """The native k6 driver lives on the operator and never sells capacity."""

    model_config = ConfigDict(extra="forbid")
    id: str = Field(default="loadgen", pattern="^[a-z][a-z0-9-]{0,31}$")
    kind: Literal["generator"] = "generator"
    location: Literal["operator-host"] = "operator-host"


@dataclass(frozen=True)
class Guest:
    """One disposable guest, with an argument-vector executor and a late address."""

    id: str
    kind: str
    address: str | Callable[[], str]
    command: Callable[[tuple[str, ...]], object]
    site: str | None = None
    lifetime: Resource[Any] | None = None

    @property
    def host(self) -> str:
        """Resolve a private address during acquisition, never during planning."""
        return self.address() if callable(self.address) else self.address


@dataclass(frozen=True)
class Context:
    """The narrow interface seen by a bundle's Sonata resource factory."""

    nodes: Mapping[str, Guest]
    generator: Generator
    directory: Path


type Extension = Callable[[Context], Iterable[Resource[Any]]]


class FirewallRule(BaseModel):
    """A narrowly scoped incoming packet filter for two direct local guests."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    source: str
    target: str
    action: Literal["drop"]
    protocol: Literal["tcp", "udp"] = "tcp"
    port: int = Field(strict=True, ge=1, le=65535)

    def lease(self, nodes: Mapping[str, Guest]) -> Resource[tuple[str, ...]]:
        """Own one tagged rule in the target guest, released by its exact spec."""
        source, target = nodes[self.source], nodes[self.target]
        if source.site or target.site:
            raise ValueError(
                "use a site-aware Sonata resource for translated addresses"
            )
        title = f"Block {self.source} to {self.target} {self.protocol} {self.port}"
        prefix = ("sudo", "-n", "iptables", "-w", "5", "-t", "raw")

        def acquire(_inputs):
            rule = (
                "PREROUTING",
                "-s",
                str(IPv4Address(source.host)),
                "-d",
                str(IPv4Address(target.host)),
                "-p",
                self.protocol,
                "--dport",
                str(self.port),
                "-m",
                "comment",
                "--comment",
                f"edgelab-{uuid4().hex}",
                "-j",
                "DROP",
            )
            target.command((*prefix, "-I", *rule))
            return rule

        def release(_inputs, rule):
            target.command((*prefix, "-D", *rule))

        guests = tuple(g.lifetime for g in (source, target) if g.lifetime is not None)
        return resource_of(
            title, acquire, release, requires=guests, always_release=True
        )


class Network(BaseModel):
    """Declarative policy and optional trusted resource factory for one bundle."""

    model_config = ConfigDict(extra="forbid")
    generator: Generator = Field(default_factory=Generator)
    firewall: list[FirewallRule] = Field(default_factory=list)
    extension_sha256: str | None = Field(
        default=None, alias="extensionSha256", pattern="^[a-f0-9]{64}$"
    )
    _extension: Extension | None = PrivateAttr(default=None)

    def bind(self, extension: Extension) -> None:
        """Attach verified Python code without serializing it into metadata."""
        self._extension = extension

    def check(self, nodes: set[str], placement: dict[str, str]) -> None:
        """Reject foreign nodes or rules whose private addresses are ambiguous."""
        if self.generator.id in nodes:
            raise ValueError("the generator needs its own identity")
        if placement and set(placement) != nodes:
            raise ValueError("placement must name exactly the scenario's nodes")
        if len(set(self.firewall)) != len(self.firewall):
            raise ValueError("duplicate firewall rule")
        for rule in self.firewall:
            if (
                len({rule.source, rule.target}) != 2
                or not {rule.source, rule.target} <= nodes
            ):
                raise ValueError("firewall endpoints must be two distinct guests")
            if placement:
                raise ValueError(
                    "use a site-aware Sonata resource for a remote firewall"
                )

    def attach(
        self,
        nodes: Mapping[str, Guest],
        directory: Path,
        extension: Extension | None = None,
    ) -> tuple[Resource[Any], ...]:
        """Compose resources in the same lifetime as the measurement."""
        hook = extension or self._extension
        if self.extension_sha256 and hook is None:
            raise ValueError("the bundle requires its trusted --resources file")
        leases = [rule.lease(nodes) for rule in self.firewall]
        if hook is not None:
            leases.extend(hook(Context(nodes, self.generator, directory)))
        if not all(isinstance(item, Resource) for item in leases):
            raise ValueError("resources(context) must return Sonata resources")
        return tuple(leases)
