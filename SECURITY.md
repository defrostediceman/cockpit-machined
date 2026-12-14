# Security

## What runs as root

The pages run nothing of their own. They act through the Cockpit session of
whoever is logged in, which runs as root once they turn on administrative
access.

| Page | Writes |
| --- | --- |
| Virtual machines | Images in `/var/lib/machines`, disks in `/var/lib/cockpit-machined`, unit drop-ins in `/etc/systemd/system` |
| Containers | Images in `/var/lib/machines`, settings in `/etc/systemd/nspawn`, unit drop-ins |
| Networking | systemd-networkd files in `/etc/systemd/network` and `/run/systemd/network` |
| Firewall | `/etc/nftables/cockpit-nftables.nft`, and enables its unit |

The pages grant nothing new. Anyone who can do this in Cockpit can do it in
a terminal. Without administrative access the pages are read-only.

## Containers from OCI images

These run without user namespaces. Root in the container is root on the
host, limited only by what `systemd-nspawn` takes away by default. Treat an
image like software installed on the host.

## Reporting a vulnerability

Report it privately through
[Security advisories](https://github.com/defrostediceman/cockpit-machined/security/advisories/new),
not as a public issue. Fixes go into the next release. Older releases are
not patched.
