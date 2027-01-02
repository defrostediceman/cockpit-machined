# Virtual machines

The "Virtual machines" page runs disk images with
`systemd-vmspawn`. It looks and works like cockpit-machines.

## What it does

- Lists running machines and the images that systemd-machined finds, such as
  in `/var/lib/machines`, with state, CPU and memory.
- Creates a VM from a cloud image URL, a local install ISO with a new blank
  disk, or an imported local disk image.
- Verifies cloud image downloads by [signature](#verified-downloads), by
  checksum, or not at all.
- Sets up access on first boot: SSH keys for root and, for cloud-init images,
  a first user with a password. That user can become root with `sudo` or
  `doas` if the image has one.
- Shows VMs that a full disk of the host has [stopped](#disk-space), and resumes them.
- Starts, powers off and reboots VMs. A reboot powers the guest off
  and starts the VM again.
- Edits vCPUs and memory.
- Offers a [reboot](#changes-to-a-running-vm) when a change needs one.
- Adds and removes disks: new empty disks, existing images or block devices.
  Refuses a disk that is [in use](#disks-in-use).
- Makes raw disks [larger](#larger-disks), and takes and restores
  [snapshots](#snapshots). Only restoring needs the VM to be off.
- Switches networking between a tap interface on the host, a bridge of the
  host, QEMU user networking, and none. Sets the MAC address, and adds more
  [interfaces](#networks).
- Starts VMs when the host boots, in an [order](#start-order).
- Starts VMs again after a [crash](#crashes).
- Turns on [Secure Boot](#secure-boot) with the keys of Microsoft.
- Shares [directories of the host](#shared-directories) with VMs.
- Passes [USB devices of the host](#usb-devices) to VMs.
- Inserts, changes and ejects a CD image.
- Opens VNC and serial consoles. On a touch screen they have a row of keys that
  a phone's keyboard lacks: Esc, Tab, Ctrl, Up and Down.
- Opens the consoles of VMs that
  [spawnah](https://github.com/defrostediceman/spawnah) runs, from
  `/run/spawnah/NAME/console` and `/run/spawnah/NAME/vnc`, and the display of
  VMs in units from `spawnah export`, from `/run/vmspawn-NAME/vnc`. Other VMs
  that this page did not start get a read-only console from the journal.
- Shows guest IP addresses on a bridge.
- Clones and deletes images, and makes them read-only. Deleting a VM also
  deletes its snapshots.
- Covers both system VMs and the logged-in user's.

## Verified downloads

**Signature** depends on the image:

- **Cloud images of Fedora**, with the name that Fedora gave them: the page
  gets the `-CHECKSUM` file next to the image, over https only, and checks its
  signature with the key of that release on the host. The key is
  `RPM-GPG-KEY-fedora-RELEASE-primary` in `/etc/pki/rpm-gpg`,
  `/usr/share/pki/rpm-gpg` or `/usr/share/distribution-gpg-keys/fedora`. Then
  `systemd-pull` downloads the image and compares it with the signed SHA-256
  before it unpacks it. Keep the page open until that is done.
- **Other images** need a `SHA256SUMS` file next to them, signed with a key
  that systemd trusts.

Nothing is kept of a download that fails the check. Without the key, or
without `curl`, `gpg` and `gpgv`, nothing is downloaded.

**Checksum** needs a `SHA256SUMS` file as well. It only shows that the download
is whole, not who made it.

## Virtual machines in other units

A VM can also run in a service that you or a tool such as spawnah wrote. The
page finds the services of the system that have `systemd-vmspawn` and
`--machine=NAME` in `ExecStart=`, also behind a wrapper.

- They are listed when they do not run as well, with their unit, its
  description, and the files in `Documentation=`. Those from a template or a
  generator are only listed while they run.
- Start, power off and force power off act on the unit, so `Restart=` does not
  start the VM again.
- Nothing about them is changed here: not the settings, the disks or the
  autostart. Change the unit, or use the tool that wrote it.

Give such a unit an `ExecStop=` that shuts the guest down and waits for it.
The page then stops the unit. Without one, stopping the unit can cut the
power: `systemd-vmspawn` only shuts down guests with systemd that it can
reach. So the page presses the VM's power button instead, and stops the unit
once the guest is off.

## Changes to a running VM

vCPUs, memory, disks, CDs, shared directories, USB devices, and the type, number
and MAC addresses of network interfaces change with the next start of the VM.
After such a change the page offers to reboot the VM now or later. Until then
the page of the VM shows **Reboot required**.

- A reboot from inside the guest is not enough: it does not start QEMU again.
- The bridge, the VLAN, the size of a disk, the start order and the restart after
  a crash need no reboot.
- The page compares what `systemd-vmspawn` was started with to its unit. It shows
  nothing without administrative access, and for VMs in other units.

## Power off and reboot

A power-off with the power button, and a reboot, are carried out on the host by
a temporary unit, `cockpit-machined-power-NAME.service`. It finishes the
request even if the page is closed.

- The power button is pressed again for up to five minutes, because a guest
  that is still booting ignores it. If the guest has not shut down by then,
  the page reports an error, and the VM is not started again if the guest
  shuts down later.
- Force power off cancels a pending power-off or reboot. Data that is not saved in
  the guest is lost.

When the host powers off or reboots, or something else stops the unit of a VM,
its power button is pressed as well, for up to three minutes. After that the
power is cut. `systemd-vmspawn` alone would cut it at once for every guest whose
systemd it cannot reach. The package does this with a drop-in for
`systemd-vmspawn@.service`, for all VMs in that unit, also those from before. A
VM without a system that hears the button, such as one at a boot menu, holds the
host up for these three minutes.

The same drop-in keeps QEMU from using io_uring, because QEMU since 10.2 can miss
an event with it: the guest then hangs, mostly before it boots, until something
talks to QEMU. This holds from the next start of a VM, and not for VMs of the
logged-in user or in other units.

## Crashes

With **Restart automatically** at "After a crash", systemd starts a VM again 10 seconds
after QEMU has crashed or was killed, such as when the host ran out of memory.
After five starts in ten minutes it gives up, and the VM shows **Failed**. This
also holds for a VM that cannot start.

- A guest that shuts down, and a VM that you power off, stay off.
- A guest that hangs or whose kernel panics still runs for the host. On Linux,
  `kernel.panic=10` in the guest makes it reboot.
- It is `Restart=on-failure` in the drop-in of the VM. A clone does not get it.

## Snapshots

A snapshot is a copy of the image of a VM, its EFI variables, the state of its
TPM, and the disks that this page made for it. Restoring puts all of them back.

- **Powered off**, the VM cannot be started until the copy is complete.
- **While it runs**, the snapshot has what is on the disks, not what is in
  memory, as after a power cut: there is no agent in the guest that would
  prepare its file systems or databases. All disks, the EFI variables and the
  TPM are of one moment, for which the VM is paused: usually well below a
  second, some seconds when the disks of the host are busy. Where the disks are
  copied in full, that happens before the pause, makes writes of the VM slower,
  and the snapshot is of its end. If the VM shuts down before that, or is resumed
  during the pause, there is no snapshot.
- The copy is made by a temporary unit, `cockpit-machined-storage-NAME.service`,
  and is finished even if the page is closed.
- A snapshot is refused while a backup of the VM runs. A backup that meets a
  snapshot tries that VM once more, after the others.
- Shut the VM down to restore one.
- On Btrfs, and on XFS with reflinks, a snapshot shares its data with the disk:
  it takes no time, and only needs space for what changes later. Elsewhere,
  such as on ext4, it is a full copy. The page refuses when less than 1 GiB
  would stay free. Images that systemd downloaded or imported have copy-on-write
  turned off on Btrfs, and are copied in full.
- Restoring makes the copy first and then replaces the disks, so a restore that
  fails leaves them as they were.
- Disks from elsewhere on the host and block devices are not included. The
  dialog names them. CPU, memory and network settings are not included either.
- Snapshots are on the same host as the VM, so they are no backup. See
  [Backups](backups.md).

## Larger disks

**Grow** makes a raw disk that belongs to the VM larger, and never smaller. While
the VM runs, it sees the new size at once. Extend the partition and the file
system in it, such as with `growpart /dev/vda 3` and `resize2fs` or `xfs_growfs`;
many cloud images do that at their next start. Block devices are grown with the
tool that made them.

## Disk space

Raw disks are sparse: a new or larger disk takes no space until the VM writes to
it, so the disks of a host can have more capacity than there is space.

- The dialogs for a new VM, a new disk, a larger disk and a clone show how much
  is free on the file system that the disk goes to, and warn when the disk may
  need more. They do not refuse, and do not count what other disks may still need,
  or what a disk needs again when it overwrites data that it shares with a
  snapshot or a clone.
  The size of a cloud image or an imported image is not known in advance, so
  there is only a warning for a size that you enter.
- When a write finds no space on the host, QEMU stops the VM, and the page shows
  **Stopped by disk error**. The VM keeps its memory and waits. Free some space,
  then choose **Resume**: the write is tried again, and the guest does not see an
  error. If there is still no space, the VM stops again.
- With systemd before 261, without administrative access, or with more than 20
  VMs and containers running, the page does not ask for the state and shows such
  a VM as running.

## Disks in use

**Add disk** refuses an existing image or block device that this host uses, or a
part of it: for a mounted file system, swap, LVM, LUKS, RAID or a loop device.
It also refuses a disk that was added to another VM of this page, but not the
image of that VM in `/var/lib/machines`: the two cannot run at the same time.
This is only checked when the disk is added, so do not mount it later.

## Files

| Path | What |
| --- | --- |
| `/var/lib/machines` | Images |
| `/var/lib/cockpit-machined` | New disks and cloud-init seeds |
| `/var/lib/cockpit-machined/snapshots/NAME` | Snapshots |
| `/etc/systemd/system/systemd-vmspawn@NAME.service.d` | Settings of a VM |
| `/etc/systemd/network/50-cockpit-vm-NAME.network`, `50-cockpit-vm-NAME@2.network` | Bridges of a VM |

## Secure Boot

VMs start with UEFI. By default systemd-vmspawn uses firmware without keys,
which starts every system. With **Secure Boot**, in the dialog for a new VM or
at **Firmware** on its page, the VM only starts what is signed for the keys of
Microsoft: the 2011 and 2023 certificates for Windows and for other systems.

- Most distributions have a shim that is signed for them. Images without one,
  such as those of Alpine, do not start.
- The setting can be changed while the VM is off. That makes new EFI
  variables for the VM: its own boot entries and keys are lost, and disks that
  its TPM unlocks can ask for their recovery key.
- A snapshot has the EFI variables of then, so it is only restored while the
  setting is the same.
- The option is not there on hosts without such firmware, and only for images in
  `/var/lib/machines`.

## Start order

VMs with autostart start together when the host boots. **Start order**, below
Autostart on the page of a VM, sets which VMs start before it, such as a router.

- A VM counts as started when QEMU runs, not when its system is ready. Give the
  router a **delay**: the VMs that start after it wait that long, up to 10
  minutes, or until the router is off. The boot of the host, `multi-user.target`,
  is only complete after the delays.
- The order only holds between VMs that start together. One that is deleted, does
  not start at boot, or fails to start is not waited for. Starting a VM by hand
  starts no other, and has no delay.
- When the host shuts down, the order is reversed.
- VMs cannot wait for each other in a circle. The page refuses that, also when a
  part of it is in a drop-in that you wrote.
- A clone starts without an order, as it does without autostart.
- It is `After=`, `ExecStartPost=` and `TimeoutStartSec=` in the drop-in of the
  VM. The delay runs while `machines.target` starts, so
  `systemctl restart machines.target` has it as well. A shorter
  `TimeoutStartSec=` in a drop-in of yours ends a VM during its delay.

## Shared directories

A directory of the host can be mounted in a VM, writeable or read-only. It
takes effect when the VM is started again, and needs `virtiofsd` on the host.

- **Guests with systemd** mount it at its mount point when they start, before
  their services. systemd-vmspawn passes them the `fstab.extra` credential.
- **Other guests** mount it by the tag that the page shows, which counts from
  `mnt0`: `mount -t virtiofs mnt0 /media`. Removing a directory changes the
  tags of those after it, from the next start on.
- **Owners** are the same numbers on both sides. Root in the guest is root in
  the directory, so share only what the guest may change, or read-only.
- **Read-only** also holds against root in the guest: the unit of the VM gets
  `ReadOnlyPaths=`, as `--bind-ro=` is only a request to the guest. The VM does
  not see file systems that the host mounts below the directory later, and
  keeps those that are mounted there busy while it runs.
- **Mounts on the host:** the VM starts after the file system of the directory
  is mounted, and does not start without the directory.
- Snapshots, clones and deleting a VM leave the files alone.

## USB devices

A USB device of the host can be passed to a VM, from its next start on. Then it
can be unplugged and plugged in at any time, and may be missing when the VM
starts. A device is only for one VM.

- The host loses the device whenever the VM starts, with autostart at each boot.
  It gets it back when the VM shuts down, but after **Force power off** only when
  it is plugged in again.
- The VM gets any device with the same vendor and product number, in any port,
  also one that the host uses. If two of a kind are plugged in when you add one,
  it only gets the one in that port. To change to that, add it again while both
  are plugged in.
- Other USB controllers in the host, or a USB 2 port instead of a USB 3 one,
  change the name of a port. Then remove the device and add it again.
- Hubs are not passed on; choose the devices behind them.
- Clones and restored VMs have no USB devices. Data on a USB disk is not in
  snapshots or backups.
- It needs the package `qemu-device-usb-host`. A VM with a USB device does not
  start without it.

## Networks

- **Tap interface on the host:** systemd-vmspawn makes `vt-NAME`, and
  systemd-networkd sets it up by its own rules. By default, systemd's
  `80-vm-vt.network` gives it an address, a DHCP server and NAT. A host
  that leaves `vt-*` unmanaged gives the VM no network this way. Where
  systemd-networkd does not run, a new VM gets QEMU user networking unless you
  choose otherwise.
- **Bridge:** the VM is plugged into a bridge of the host, such as one made
  on the Networking page. With a physical interface as a port of the bridge,
  the VM is on that network and gets its address from there. The file of the
  VM puts `vt-NAME` into the bridge. Its name sorts before
  `80-vm-vt.network` and before files that leave `vt-*` unmanaged, such as
  `50-vm-vt-unmanaged.network`. Only bridges with a `.netdev` file are offered:
  systemd-networkd does not put an interface into one that a container engine or
  NetworkManager made.
- **VLAN:** on a bridge that keeps VLANs apart, see
  [Networking](networking.md#vlans-on-a-bridge), an interface is on one VLAN, or
  gets all of them with their tags. On one VLAN the VM does not see the tag and
  reaches nothing else. All VLANs are for a VM that is a router or a firewall.
- **MAC address:** by default systemd-vmspawn derives it from the host and the
  name of the VM. Set one with **Edit**, for example for a reservation on a
  DHCP server. The page refuses an address that is set for another of its VMs.
  It does not know the ones that systemd-vmspawn derives.
- **More interfaces:** up to eight, each a tap interface or on a bridge. QEMU
  makes those after the first as `vt-NAME+2`, `vt-NAME+3` and so on. The guest
  sees them after the first one, in that order. Where the guest names
  interfaces by their place, such as `enp10s0`, adding a disk can change the
  names, so match them by MAC address there.
- A clone has as many interfaces in the same networks, with other addresses.
- Changes to interfaces take effect when the VM is started again, except for the
  bridge and the VLAN, which change at once.
- Containers join the same bridges with "Private, with a link to bridge" on
  the Containers page, so VMs and containers can share one network.

## Not done yet

- The send key menu, storage pools, networks, and migration.
- Consoles, additional network interfaces and USB devices rely on
  `SYSTEMD_VMSPAWN_QEMU_EXTRA`, an environment variable for developers. A
  systemd update may break them. On arm64 no VM boots without that variable: the
  firmware does not find disks that systemd-vmspawn adds to a port with a power
  controller, so the package and the page set it there.
- Importing a disk runs `systemd-import` as root directly, because Fedora's
  SELinux policy stops systemd-importd from running it.
- Cloud images of Fedora 40, of pre-releases and of Rawhide only download with
  verification set to "None".
