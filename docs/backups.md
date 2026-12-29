# Backups

The "Backups" page backs virtual machines and containers up with
[restic](https://restic.net), which encrypts them and stores each block once.
Nothing happens until it is set up. The work is done by a program,
`/usr/libexec/cockpit-machined-helper backup`, which also runs without the page.

## What a backup of a VM has

- The image of the VM, its EFI variables, the state of its TPM, the disks that
  the "Virtual machines" page made for it, and its settings, with its start at
  boot, its start order and its SSH keys.
- Disks from elsewhere and block devices are not included. The page names them.
  ISO files and what is in shared directories are not included either.
- Virtual machines [in other units](vmspawn.md#virtual-machines-in-other-units),
  or with another image than `/var/lib/machines/NAME.raw`, are not backed up.

**Powered off**, a VM is backed up exactly as it is. **While it runs**, all of its
disks are read as they were at one moment, as after a power cut: file systems
and databases recover from that when they start. The EFI variables and the TPM
follow within seconds.

- The VM is not paused. What it overwrites during the backup is copied to
  `/var/lib/cockpit-machined/backup` first. When less than 1 GiB is free there,
  the backup is given up, and the VM goes on.
- When the disk or server with the backups stops answering, the backup waits for
  it, for up to a day, and the page says so. Stopping it takes about 30 seconds.
- A VM from before this version has to be saved in its settings, powered off and
  started once before it can be backed up while it runs.
- With a drop-in of yours that hides `/run` or `/var/lib/cockpit-machined` from its
  unit, or makes the latter read-only, as `ProtectSystem=strict` does, a VM can only be
  backed up while it is off.

## What a backup of a container has

"Include containers" in the settings turns this on. A host that was set up before
there was such a setting has it off.

| | Containers of the "Containers" page | Services of Podman |
| --- | --- | --- |
| Which | Those that the page made | Containers that run in a systemd unit, as those of quadlets do, of root and of users who are logged in or have lingering on |
| Name | `ct-NAME` | `podman-UNIT`, or `podman-UNIT@USER` for a user. An instance of root has an `@` at its end: `podman-app@one@` |
| Data | Its own files, the layers of its image, and the directories that it can write to | The directories and named volumes that its containers can write to |
| Settings | The `.nspawn` file, the drop-ins of its unit, and where its image came from | The quadlet file, and the YAML and environment files that it names |

- What is left out and could be missed is named: directories that it can only
  read, volumes without a name or that are not there, network file systems, a
  directory below another one that is a mount of its own, and directories of the
  whole system such as `/etc`, `/var/lib` or `/home`.
- **Powered off**, or without a directory to write to, it is read in one go.
- **While it runs**, all is read once, and then the container is paused and what has
  changed since is read again. That is as after a power cut, like a VM. The pause
  is often a few seconds, as each file is looked at, and never more than a minute.
  Connections stay open.
- When a minute is not enough, or the container cannot be paused, it goes on, and the
  first reading is kept. The page then says "Running, files copied at different
  times". A database in such a backup can be damaged: export it on a schedule into
  a directory that is backed up.
- Files with settings are saved as they are, with the passwords in them. They are
  looked for at each backup and cannot be left out. One in a directory that is
  saved comes with that directory.
- The containers of one service are paused together. Two services that use the same
  directory are each saved at another moment.
- A service of Podman has no containers while it is stopped, so its directories
  are remembered from the last time it ran. One that never ran since backups were set
  up is not listed. Start it once, and open the settings of the backups.
- A service that starts, stops or is replaced meanwhile is read once more. For one of a
  user that nothing else needs, such as a timer, a start and stop within the
  reading is not noticed.
- When Podman of a user does not answer, the others are backed up and the backup
  counts as failed. When it does not resume a container, the page says so,
  and other services of this user are not backed up until it does.

Not in a backup:

- Containers of Podman without a systemd unit.
- What changed inside of a container of Podman outside of its volumes, and its
  image. Only the name and digest of the image are saved. Podman downloads it again, but
  not one that was built on this host.
- Secrets of Podman, and other quadlet files, such as `.volume`, `.network` and
  `.pod`, drop-ins, and what is below `/usr` or `/run`.
- A link to a file with settings, as with a quadlet file that is kept elsewhere. The file
  that it points to is saved, and the link is named. Make it again after a restore.
- File systems that are mounted below a saved directory.
- The version of a container from before its last update.

## Restore a virtual machine

**Restore** makes a new virtual machine from a backup and never replaces one.
It gets the CPUs, memory, disks, Secure Boot setting, network, SSH keys, start
order, start after a crash and shared directories of the backup. The dialog names
all that this host cannot give it, before anything is restored.

- **MAC addresses:** While the original is on this host, the new one has another
  name and other MAC addresses. Without the original it keeps them, also one
  that `systemd-vmspawn` made up: that depends on the host and the name, so it is
  now set for the VM. An address that another VM of this host has is replaced.
  When the backup is of another host, the original can still be running there
  with the same addresses. The dialog says so.
- **Network:** An interface on a bridge that this host lacks is left out.
- **Shared directories** are shared again when this host has them, and virtiofsd.
  The VM would not start without them. The dialog lists them, with the access that
  the VM gets, and can leave them out. They are off at first while the original is
  on this host, or when the backup is of another host, as the VM works on what is
  in them now. That is not part of the backup.
- **Start order:** Only VMs that are on this host count, and none that already
  starts after this one. To keep the order, restore the VMs that start first
  before the others.
- **Start at boot:** When the original started at boot, the dialog offers it. It
  is off at first while the original is on this host, or when the backup is of
  another host, as two VMs with the same system and addresses could run. It is
  turned on once the disks are there, also when the page is closed by then.
- ISO files, USB devices and disks from elsewhere are not attached again.
  Drop-ins that you wrote and other options of `systemd-vmspawn` are not taken
  over, except for a MAC address in a drop-in. They are in the output of
  `show ID`, see below.
- The page also lists what other hosts have in the same place, so a new host can
  take over the virtual machines of a lost one.

## Restore a container

A restore never replaces a file, and it starts and stops nothing.

**Only restore backups of hosts that you trust.** The files and settings go back as
they are, to any path that the backup names, and can run programs as root.
Whoever has the password of a repository can write such a backup.

- A directory that is not there, or is empty, goes back to its place. One that is
  there stays, and the one of the backup goes beside it, as
  `DIRECTORY.restored-ID`. The same goes for single files, named volumes, and the
  files of the container itself. A disk that is mounted counts as one that is there.
- Files with settings that are missing go back to their places. Those that are there stay.
  One in a saved directory comes back with that directory, so also beside.
- Owners, modes and SELinux labels are those of the backup. The directories above are
  not in it. Those that are missing are made, above data for their owner only (0700).
- To use what is beside, stop the service, swap the directories and start
  the service. Do this for `NAME.mstack.restored-ID` before you update or delete
  other containers, as that deletes layers that only this one uses.
- **You start the service**, once you have checked the files. For the start at boot of
  a container of the "Containers" page, turn that on again.
- A user has to be there with the same ID, or the restore is refused. The
  subordinate IDs in `/etc/subuid` and `/etc/subgid` have to be the same as well,
  which is not checked.
- Everything goes to the path that it had, without following links. When a
  directory above it is a link on this host, the restore is refused.
- Another name is not possible.

## Notifications

A failed backup or system update shows on the Overview page of Cockpit. To be
told without opening a page, set an address up in the card "Notifications". It
gets one sentence for each failure, such as "Backup of virtual machines and
containers failed on host1 (cockpit-machined-backup.service, exit-code)."

- **Address**: a topic of [ntfy](https://ntfy.sh), such as
  `https://ntfy.example.com/topic`, or any other webhook that takes plain text.
  It is sent with POST, and with the header `Title`. Services that need JSON do
  not work.
- **Access token**: optional, sent as `Authorization: Bearer`. Only use it with an
  `https` address.
- **Address for successful backups**: optional. It is called with GET after each backup
  of all virtual machines and containers in which none failed. A service such as
  [healthchecks](https://healthchecks.io) can then tell you when the calls stop,
  also when this host is off. "Back up" for a single one does not call it, nor do
  "Try again" after some have failed and "Send test message".

These units are watched, on hosts that have them: `cockpit-machined-backup`,
`bootc-fetch-apply-updates`, `systemd-sysupdate` and `podman-auto-update`. Updates
that are started on a page are not. To watch another one, give it a drop-in with
`OnFailure=cockpit-machined-notify@%n.service` in the section `[Unit]`.

- A backup that is stopped by hand counts as failed.
- `podman-auto-update` does not fail when a container did not start with its new
  image and went back to the old one. Nothing is sent then; the journal of the
  service says `rolled back`.
- A message that cannot be sent is tried again for some minutes. After that
  `cockpit-machined-notify@UNIT.service` fails, which the Overview page shows.
- The addresses and the token are in `/var/lib/cockpit-machined/notify.json`, which
  only root can read. The page only shows the names of the servers. The file is not
  in `/etc`, as that goes back to an older state when the system image is
  rolled back.

Without the page:

```sh
n="/usr/libexec/cockpit-machined-helper notify"
sudo $n setup <<'EOT'
{ "address": "https://ntfy.example.com/topic", "token": "", "good": "" }
EOT
sudo $n test               # send a test message
sudo $n status             # the servers
sudo $n off                # forget the addresses and the token
```

## Set up without the page

`setup` reads the settings from standard input:

```sh
sudo mkdir -p /var/mnt/backup/host1
sudo /usr/libexec/cockpit-machined-helper backup setup <<'EOT'
{
  "repository": "/var/mnt/backup/host1",
  "password": "a long password",
  "create": true,
  "host": "host1",
  "env": [],
  "exclude": [],
  "containers": true,
  "schedule": { "time": "03:00", "days": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] },
  "keep": { "last": 3, "daily": 7, "weekly": 4, "monthly": 6 }
}
EOT
```

- **Store the password outside of this host.** Without it nobody can read the
  backups.
- `repository` is a directory, such as a mounted NFS share, or any other
  [address of restic](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html),
  such as `sftp:backup@192.0.2.7:/srv/backup`. SFTP uses the SSH key of root.
  `env` is for the credentials of others, such as `AWS_ACCESS_KEY_ID=...`.
- Use one repository for each host. Whoever has the password can read all that
  is in it.
- To change other settings, run `setup` again with an empty `password`, an empty
  `env`, and `create` as `false`.
- `create` is `false` for a repository that is there already. Only `setup`
  creates one: when a share is not mounted, a backup fails instead of
  filling the empty directory.
- `exclude` has what to leave out: `vm-NAME`, the name of a container as above, or
  one directory of a container, as `ct-NAME:/srv/data`. New ones are included.
- `containers` is `false`, or missing, to back up virtual machines only.
- `schedule` is `null` for backups on request only.
- `keep` are the backups of each VM that stay, as in `restic forget`. With 0
  everywhere all of them stay, for a server that does not allow deleting.

## Use without the page

```sh
b="/usr/libexec/cockpit-machined-helper backup"
sudo $b start              # back up now, or: start vm-web
sudo $b status             # settings, results and progress
sudo $b look               # the containers, with their directories
sudo $b list               # all backups
sudo $b show ID            # what is known of a guest, and the settings of a VM
sudo $b restore ID web2    # as the disks of a new VM
sudo $b restore ID         # a container; "target" in show ID is where each path goes
sudo $b forget ID          # delete a backup
sudo $b off                # forget the settings; the backups stay
```

- A backup on schedule that this host was off for is made 15 minutes after it
  starts. One that was cut short is repeated then.
- When a VM or container could not be backed up, `cockpit-machined-backup.service` fails,
  which Cockpit's Overview shows. The others are backed up all the same.
- Once a week, space that no backup needs is freed, and a thirteenth of the
  data is read back and checked.
- For a VM, `restore` never replaces one. It puts the disks in the places of a new one,
  which starts with the default settings. Those of the old one are in the
  output of `show ID`. `restore ID web2 autostart` also makes it start at boot.

## Restore without this program

The backups only need restic and the password. `restic snapshots` lists them,
with the name of the VM as `vm-NAME`:

```sh
export RESTIC_REPOSITORY=/var/mnt/backup/host1
restic snapshots
restic restore ID:/image --target /var/tmp/web --sparse --exclude-xattr security.selinux
restic restore ID:/disks --target /var/tmp/web-disks --sparse --exclude-xattr security.selinux
restic dump ID /guest.json
```

`disk.raw` is the image. Move it to `/var/lib/machines/NAME.raw`, and
`efinvramstate` and `tpmstate` to `NAME.raw.efinvramstate` and
`NAME.raw.tpmstate` beside it. Files from a backup that was made while the VM ran
are read-only: `chmod 600` them. `guest.json` has the settings.

A container has each directory and each file with settings at its place below `data`. This keeps the owners
when root runs it:

```sh
restic restore ID:/data/srv --target /var/tmp/web --include /app
```

## Go back to an older version

An upgrade needs nothing. After going back, `cockpit-machined-backup.service` fails
with the status `203/EXEC` when the settings of the backups were saved with the newer
version: save them once more, on the page or with `setup`. A rollback of the whole
system image takes `/etc` along, and needs nothing either.

## Files

| Path | What |
| --- | --- |
| `/var/lib/cockpit-machined/backup` | Settings, password, results, and the cache of restic |
| `/etc/systemd/system/cockpit-machined-backup.service` | Makes the backups |
| `/usr/lib/systemd/system/cockpit-machined-backup.service.d/50-cockpit-machined.conf` | Which program it starts |
| `/etc/systemd/system/cockpit-machined-backup.timer` | The schedule |
| `/var/lib/cockpit-machined/notify.json` | The addresses and the token for notifications |
| `/usr/lib/systemd/system/cockpit-machined-notify@.service` | Sends a notification |
| `/usr/lib/systemd/system/*.service.d/50-cockpit-machined-notify.conf` | Starts it when a unit fails |
