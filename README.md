# cockpit-machined

[Cockpit](https://cockpit-project.org/) pages for systemd: virtual machines
with `systemd-vmspawn`, containers with `systemd-nspawn`, networking with
systemd-networkd or NetworkManager, system extensions, and a firewall on nftables.

It is a fork of
[cockpit-machines](https://github.com/cockpit-project/cockpit-machines) with
libvirt replaced by systemd-machined. It installs next to cockpit-machines,
not instead of it.

## Highlights

- **Virtual machines**: create from a cloud image, an ISO or a
  local disk, with a first user through cloud-init. VNC and serial consoles,
  disks, networking, vCPUs and memory.
- **Containers**: pull OCI images or OS tarballs, then create,
  run, inspect and open a shell in containers, with the dialogs of
  cockpit-podman.
- **Networking**: bridges, bonds, VLANs, addresses, routes and DNS, with
  systemd-networkd or NetworkManager, and an automatic undo if a change cuts
  you off.
- **Extensions**: sysext and confext images, with their state and files, and
  which of those in `/etc` the host has changed. Updates them with
  systemd-sysupdate, and shows the commands to add, remove and turn them off.
- **Backups**: encrypted backups of virtual machines and containers with
  restic, on a schedule, also while they run, and their restore. Sends a
  notification when a backup or a system update fails.
- **Customised units**: what was added, overridden, extended or masked on
  the host, with its files and state.
- **Storage**: disks, partitions, RAID, LUKS and LVM as a tree, with what is on
  them, where it is mounted and how full it is. It only reads, and leaves the
  place to cockpit-storaged where that is installed.
- **System image**: on bootc hosts, the versions and whether there is a newer
  one, with OSTree or composefs. Lists what in `/etc` differs from the image, and
  which changes of the image were not applied. Shows the commands to update and
  roll back, also for A/B images with systemd-sysupdate.
- **Firewall**: chains, rules and sets, with a wizard that
  turns "let A reach B" into rules. Counts packets, and lists those that a rule
  logs. One plain nftables file, loaded at boot. Nothing else runs on the host,
  except a reader of logged packets while the page is open.

| Package | Pages |
| --- | --- |
| `cockpit-machined` | Virtual machines, Containers, Networking, Backups, Customised units, Storage |
| `cockpit-image` | System image, Extensions |
| `cockpit-nftables` | Firewall |

Each package installs without the others.

## Install

Fedora 45 with Cockpit 215 or later and systemd 261 or later:

```sh
curl -fsSL https://api.github.com/repos/defrostediceman/cockpit-machined/releases/latest \
  | grep -oE "https://[^\"]*\.(noarch|$(uname -m))\.rpm\"" | tr -d '"' \
  | xargs sudo dnf install -y
```

Log in to Cockpit again to see the pages. See [docs/install.md](docs/install.md)
for a single package, a pinned version, sysext images for bootc hosts,
checking signatures and installing from source.

## Develop

[just](https://just.systems) runs everything. `just` lists the recipes.

| Recipe | What it does |
| --- | --- |
| `just build` | Fetch the Cockpit libraries and npm modules, build `dist/`, `dist-storage/`, `dist-image/` and `dist-nftables/` |
| `just watch` | Rebuild on every change |
| `just devel-install` | Link the build into `~/.local/share/cockpit` |
| `just unit` | Unit tests, no host needed |
| `just check` | Lint, type check, unit tests and a production build, in a container |
| `just vm-check KEY` | Browser tests against the test VM |
| `just dry-run` | Build, check and sign a release without publishing it |
| `just act` | Run the CI workflow locally |

## Docs

| Topic | |
| --- | --- |
| [Install](docs/install.md) | Packages, source installs, verifying downloads |
| [Architecture](docs/architecture.md) | How the pages talk to systemd |
| [Virtual machines](docs/vmspawn.md) | The `systemd-vmspawn` page |
| [Backups](docs/backups.md) | Backups of virtual machines and containers with restic |
| [Containers](docs/nspawn.md) | The `systemd-nspawn` page |
| [Networking](docs/networking.md) | The networking page: systemd-networkd & NetworkManager |
| [Extensions](docs/sysext.md) | The sysext and confext page |
| [Customised units](docs/units.md) | The page for changed units |
| [Storage](docs/storage.md) | The page with the disks |
| [System image](docs/bootc.md) | The page for bootc hosts and systemd-sysupdate |
| [Firewall](docs/firewall.md) | The nftables page |
| [Development](docs/development.md) | Building, linting, translations |
| [Testing](docs/testing.md) | Unit tests, the test VM, browser tests |
| [Releases](docs/releases.md) | How releases are cut and signed |
| [Security](SECURITY.md) | What runs as root, reporting a vulnerability |

## Licence

[LGPL-2.1-or-later](LICENSE), as cockpit-machines.
