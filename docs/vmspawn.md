# Virtual machines

The "Virtual machines (systemd)" page runs disk images with
`systemd-vmspawn`. It looks and works like cockpit-machines.

## What it does

- Lists running machines and the images that systemd-machined finds, such as
  in `/var/lib/machines`, with state, CPU and memory.
- Creates a VM from a cloud image URL, a local install ISO with a new blank
  disk, or an imported local disk image.
- Verifies cloud image downloads by signature, by checksum, or not at all.
- Sets up access on first boot: SSH keys for root and, for cloud-init images,
  a first user with a password. That user can become root with `sudo` or
  `doas` if the image has one.
- Starts, powers off, reboots and kills VMs.
- Edits vCPUs and memory.
- Adds and removes disks: new empty disks, existing images or block devices.
- Switches networking between a tap interface on the host, QEMU user
  networking, and none.
- Opens VNC and serial consoles, and ejects the CD.
- Opens the consoles of VMs that
  [spawnah](https://github.com/defrostediceman/spawnah) runs, from
  `/run/spawnah/NAME/console` and `/run/spawnah/NAME/vnc`. Other VMs that
  this page did not start get a read-only console from the journal.
- Shows guest IP addresses on a bridge.
- Clones and deletes images, and makes them read-only.
- Covers both system VMs and the logged-in user's.

## Files

| Path | What |
| --- | --- |
| `/var/lib/machines` | Images |
| `/var/lib/cockpit-machined` | New disks and cloud-init seeds |
| `/etc/systemd/system/systemd-vmspawn@NAME.service.d` | Settings of a VM |

## Not done yet

- The send key menu, storage pools, networks, more than one network
  interface, snapshots and migration.
- Consoles rely on `SYSTEMD_VMSPAWN_QEMU_EXTRA`, which systemd does not
  document. A systemd update may break them.
- Importing a disk runs `systemd-import` as root directly, because Fedora's
  SELinux policy stops systemd-importd from running it.
- Fedora cloud images only download with verification set to "None".
