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

- Downloads OCI images from a registry, and OS tarballs from a URL. Downloads
  keep running if the page is closed.
- Creates containers with the cockpit-podman dialog: command, memory limit,
  CPU weight, restart policy, port mapping, volumes and environment. The image
  can be one that is here already, or an address to download it from first.
- Without a command, the container boots the image's OS, on a private
  network that gets an address from the host when systemd-networkd runs on
  both sides.
- Sets up a private network for a container that runs a command, which has
  nothing in it that would. A `systemd-networkd` for this container alone,
  `cockpit-machined-container-network@NAME.service`, asks for an address by
  DHCP and puts the DNS servers into the container's `/etc/resolv.conf`,
  unless a volume is mounted there. The command starts without waiting for the
  address. The host needs `systemd-networkd` installed, though it need not run,
  and something has to hand out addresses: the DHCP server of the bridge's
  network, or the host's own `systemd-networkd` for a private link to the host.
- Gives such a container a fixed address on a bridge instead, with a gateway and
  DNS servers, when it is created or with **Edit** next to its network. Nothing
  checks that the address is free: choose one that DHCP does not hand out.
- Starts, stops, restarts, renames and deletes containers. A program gets the
  stop signal of its image, or `SIGTERM`, and ten seconds to end. Containers
  that an earlier version made from an image without a stop signal are ended at
  once: add `KillSignal=SIGTERM` below `[Exec]` in
  `/etc/systemd/nspawn/NAME.nspawn`, or create them again.
- Changes the network of a container: a private link to the host, a link to a
  bridge of the host, or the host's own network. A running container gets it when
  it is restarted: the page offers that after saving, and shows "Restart
  required" until then. Only `[Network]` of its `.nspawn` file changes. Published
  ports stay on a private network and go with the host's. A container and a VM on
  the same bridge, such as one with a physical interface as its port, share that
  network.
- Updates a container after its image was downloaded again, and goes back to the
  version from before. See [Updates](#updates).
- Shows CPU and memory, settings, the journal and a shell. The shell is on the
  Console tab of a container and in its menu, as **Open console**. On a touch
  screen it has the same row of keys as the consoles of VMs.
- Downloads an image again from its source, and deletes images with no
  containers.

## Updates

Download an image again on the Images card to get its latest version. Containers
that were made from it then show "Update available". This is for containers from
OCI images; other containers are full copies and are updated from the inside.

- **Update** creates the container again from the layers that its image has now,
  with the same settings and volumes. The command and the environment variables
  are settings too, so new defaults of the image are not taken over.
- Data in volumes stays. Everything else that the container wrote stays with the
  previous version, which is kept in `/var/lib/machines/.cockpit-previous`.
- **Go back to previous version** swaps the two, with the data of each.
- A container that ran is restarted. If it fails, or its unit has to restart it,
  within six seconds, the version from before is put back.
- One previous version is kept for each container, until the next update or
  until you delete it. Its layers use disk space until then.

An update is carried out on the host by a temporary unit,
`cockpit-machined-update-NAME.service`, and is finished even if the page is
closed.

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

- Pods, health checks, checkpoint and restore, commit, registry search, and
  looking for newer images or updating by itself.
- Containers for the logged-in user. Only system containers can be created.
- Editing a container's settings after creating it.
- Downloads and deletes run systemd's helpers as root directly, because
  Fedora's SELinux policy stops systemd-importd and systemd-machined from
  doing all of it.
