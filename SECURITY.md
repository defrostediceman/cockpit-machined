# Security

## What runs as root

The pages act through the Cockpit session of whoever is logged in, which runs
as root once they turn on administrative access. Two programs also run on their
own, as root. `/usr/libexec/cockpit-machined-helper` makes the backups once they
are set up, on the schedule or on request, and once notifications are set up it
sends a message when a backup or an automatic update has failed.
`/usr/libexec/cockpit-machined-vm-stop` shuts a VM down when its unit is stopped.

The password of the backups is in `/var/lib/cockpit-machined/backup`, readable
by root only. The backups have the files with the settings of containers in
them, with their passwords, of which the page only gets the names. Podman is asked as the user that runs the containers,
and never for their environment. Root on the host can read and delete the backups
that it makes, unless the server that keeps them refuses to delete. A backup of a
container says itself where its files go, as root: only restore those of hosts
that you trust.

| Page | Writes |
| --- | --- |
| Virtual machines | Images in `/var/lib/machines`, disks in `/var/lib/cockpit-machined`, unit drop-ins and the units for backups in `/etc/systemd/system` |
| Backups | What a backup of a container has, at the paths that it had, and never over a file that is there |
| Containers | Images in `/var/lib/machines`, settings in `/etc/systemd/nspawn`, unit drop-ins |
| Networking | systemd-networkd files in `/etc/systemd/network` and `/run/systemd/network`, or connections of NetworkManager |
| Firewall | `/etc/nftables/cockpit-nftables.nft`, and enables its unit |
| Extensions | Merges the extensions, and updates their images with `systemd-sysupdate` |
| System image | Reboots the host, and can start an update that `bootc` has downloaded |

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
