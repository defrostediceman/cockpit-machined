# Architecture

## Packages

| Package | Pages | Source |
| --- | --- | --- |
| `cockpit-machined` | Virtual machines, Containers, Networking, Backups, Customised units, Storage | `src/` except the directories below |
| `cockpit-image` | Extensions, System image | `src/extensions`, `src/system-image`, `src/shared` |
| `cockpit-nftables` | Firewall | `src/nftables`, `src/shared` |

`build.js` bundles each package with esbuild, into `dist/`,
`dist-image/` and `dist-nftables/`. The pages of `cockpit-image` have a
manifest each, so that only hosts with bootc or with definitions for
systemd-sysupdate show "System image". So has "Storage", in `dist-storage/`,
as it is hidden where `cockpit-storaged` is installed.
`cockpit-nftables` imports nothing from the other package.
ESLint enforces that.

`programs/` is one Go module, with a directory for each compiled program that a
package installs in `/usr/libexec`. It uses only the standard library, so that
building it needs no network.

## Layers

- **`src/machinedApi`**: everything that talks to the host. The rest of the
  code sees only the types in `src/types.ts`.
- **Pages**: React with PatternFly, as cockpit-machines and cockpit-podman.
- **`src/nftables`**: the firewall engine and page, standalone.

## How the pages talk to the host

- [org.freedesktop.machine1](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.machine1.html):
  lists machines and images, sends change notifications, and runs operations
  on them.
- [org.freedesktop.systemd1](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.systemd1.html):
  starts `systemd-nspawn@.service` and `systemd-vmspawn@.service`, as
  `machinectl start` does, and reads resource use.
- The Varlink control socket of `systemd-vmspawn`, through `varlinkctl`:
  shuts down virtual machines.
- `machinectl shell` on a pty for shells in containers of the user, because
  Cockpit's D-Bus channel cannot carry the file descriptors that
  systemd-machined hands out.
- Files under `/etc/systemd` and `/run/systemd`, written through
  `cockpit.file`, for settings, drop-ins and networkd configuration.
- `systemd-pull`, as a command, for cloud images of Fedora: systemd-importd does
  not take the SHA-256 that the page has verified.
- `systemd-sysext`, `systemd-confext` and `systemd-sysupdate`, as commands, for
  system extensions. They run in the user's administrative session: as a
  unit, SELinux keeps `systemd-pull` from the images.
- `bootc` and `systemd-sysupdate` for the system image. Updates run in a
  transient unit, so that they outlive the page. That of systemd-sysupdate
  starts through `env`, which leaves it unconfined.
- `lsblk` and `findmnt` for the storage page.
- `nft` for the firewall. `cockpit-nftables-log`, a program of this repository,
  reads logged packets from the kernel (NFLOG) while the page is open.
- `cockpit-machined-helper`, a program of this repository. `backup` is for backups,
  and for larger disks and snapshots of VMs that run. It also runs without the page,
  from a systemd timer. `notify` sends notifications with `curl`. systemd starts it
  with `OnFailure=` of the units that it watches. `shell` opens the terminal of a
  container of the system, with the namespaces and the restrictions of its first process.

## System and session

Like cockpit-machines with libvirt, there are two connections: the system
bus, and the logged-in user's session bus.

## Version checks

The pages check what the host supports instead of assuming. A missing unit
template, D-Bus property or connection is left out of the UI rather than
failing.

## Changes that can cut you off

Networking and firewall changes are applied with an undo armed on the host.
If the page cannot confirm the change within 30 seconds, because the change
cut the connection, the host restores the previous state by itself.
