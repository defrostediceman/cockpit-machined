# Containers

The "Containers" page runs images with `systemd-nspawn`. It looks
and works like cockpit-podman.

## Images and containers

systemd has no split between images and containers. The page makes one:

- A **container** is an image with a settings file in `/etc/systemd/nspawn`.
- Everything else in `/var/lib/machines` is an **image** to make containers
  from.

A container from an OCI image shares the image's layers and has its own
writable layer. Containers from other images get a full copy.

## What it does

- Pulls OCI images from a registry, and OS tarballs from a URL. Pulls keep
  running if the page is closed.
- Creates containers with the cockpit-podman dialog: command, memory limit,
  CPU weight, restart policy, port mapping, volumes and environment.
- Without a command, the container boots the image's OS, on a private
  network that gets an address from the host when systemd-networkd runs on
  both sides.
- Starts, stops, restarts, renames and deletes containers.
- Changes the network of a container, from its next start: a private link to
  the host, a link to a bridge of the host, or the host's own network. Only
  `[Network]` of its `.nspawn` file changes. Published ports stay on a
  private network and go with the host's. A container and a VM on the same
  bridge, such as one with a physical interface as its port, share that
  network.
- Shows CPU and memory, settings, the journal and a shell.
- Pulls an image again from its source, and prunes images with no
  containers.

## Containers in other units

Containers that run in a service of your own, or of a tool such as spawnah,
are listed too, whether they run or not. The page finds services with
`systemd-nspawn` and `--machine=NAME` in `ExecStart=`. It starts, stops and
restarts them with their unit, so `Restart=` does not undo a stop, and shows
their journal. It does not rename, change or delete them. See
[Virtual machines in other units](vmspawn.md#virtual-machines-in-other-units).

## Isolation

Containers from OCI images run without user namespaces. Root in the container
is root on the host, limited only by the capabilities and system call filter
of `systemd-nspawn`, with no SELinux label of its own. Only run images you
would install on the host. See [SECURITY.md](../SECURITY.md).

User namespaces need systemd-mountfsd for the layers, and Fedora's SELinux
policy keeps it out of `/var/lib/machines`.

## Not done yet

- Pods, health checks, checkpoint and restore, commit, registry search and
  auto-update.
- Containers for the logged-in user. Only system containers can be created.
- Editing a container's settings after creating it.
- A private network for a container that runs a command instead of an OS. It
  has to share the host's network.
- Downloads and deletes run systemd's helpers as root directly, because
  Fedora's SELinux policy stops systemd-importd and systemd-machined from
  doing all of it.
