# System image

The "System image" page is for hosts that boot a container image with
[bootc](https://bootc-dev.github.io/bootc/), and for those that
[systemd-sysupdate updates](#systemd-sysupdate). On a bootc host it shows which version runs,
checks for a newer one, and lists what in `/etc` differs from the image. It
also shows which file systems are transient. For an update, a rollback and
automatic updates it shows the command to run in a terminal, with `run0` where
the host has no `sudo`.
Other hosts do not show the page. It works with
OSTree and with the composefs backend, and needs administrative access, as
`bootc status` and `systemd-sysupdate` do.

The versions are called as in `bootc status`: **Staged** starts with the next
reboot, **Booted** is running, and **Rollback** is the one before.

## Update

1. **Check for updates** compares the image in the registry with the versions
   on the host.
2. `sudo bootc upgrade` downloads the update. The new version is staged, and
   the running system does not change.
3. **Reboot host** starts the staged version. Any other reboot does as well,
   except for a version that was only downloaded, with
   `bootc upgrade --download-only`. The page shows that one as **Downloaded**.

With OSTree, `bootc status` waits until a running update has ended. The page
shows the versions as they were until then.

`bootc upgrade --check` is not used for the check, because on composefs it can
carry out an update that was partly downloaded before.

## Roll back

`sudo bootc rollback` selects the rollback version for the next reboot. The
same command cancels that, and the page says which of the two it does.

- A staged version is discarded, as `bootc rollback` does.
- Every version has its own `/etc`. Changes made since the rollback version ran
  are not in it. `/var` and `/home` are shared.
- After a rollback, bootc does not install the version you came from again. The
  page says so, and you can roll back to it.

When the rollback version is newer than the booted one, the page points that
out: either it did not start, or someone rolled back.

## File systems

The page shows for `/`, `/usr`, `/etc` and `/var` whether they take changes, and
for how long those last. It goes by what is mounted, and not by a configuration
file, so it does not matter whether bootc, OSTree or systemd has set it up.

| State | Meaning |
| --- | --- |
| Read-only | Usual for `/` and `/usr` |
| Persistent | Changes are kept. Usual for `/etc` and `/var` |
| Transient, Volatile | Changes are lost with the next reboot: `root.transient`, `etc.transient`, `bootc usr-overlay`, `systemd.volatile=` |

States that are not the usual ones stand out in orange, and the page says what is
usual. It also says when
`/usr` was unlocked for a hotfix, which lasts until the next update, and which
of the directories have extensions merged into them.

## Differences in /etc

With an update, a file in `/etc` that was modified on the host stays as it is,
even when the new image changes it as well. bootc does not report that. The
page compares `/etc` with the image and shows for each file:

- **Modified**, **Added** or **Removed** on this host.
- **Image change not applied**: the update to the booted image changed the
  file, but it had been modified on the host before, and not since.
- **Staged change will not be applied**: the same for the staged image. This
  shows before the reboot, so the file can still be put right.

Expand a file to see the difference, and what the image changed. The content of
files that not every user on the host can read is not shown.

Differences that every host has are hidden until you select **Show expected
differences**: host keys, the machine ID, certificates generated on the host,
backups of account files and similar. Accounts, the host name, the generated CA
bundles and the SELinux policy are hidden as well, unless the image has a change
to them that was not applied.

- Only the last update can be looked into, because it takes the rollback
  version, and that has to be an older build of the same image. A change that an
  earlier update did not apply shows as **Modified**.
- The files of merged configuration extensions do not count as differences, but
  changes made while they are merged do. See [Extensions](sysext.md).
- With a transient `/etc`, the page says that changes last until the next reboot.
- Where `/etc` is a persistent overlay on that of the image (`mount = "overlay"`
  with composefs), the page cannot tell what the last update did not apply.
- The page changes nothing in `/etc`.

## Automatic updates

The page shows the state of `bootc-fetch-apply-updates.timer`, and the command
that turns it on or off. The stock service reboots the host without confirmation
once it has installed an update. If the host has replaced its command, the page
says what it knows about it.

- An image can turn the timer on from `/usr`. A timer of the image is therefore
  masked to turn it off.
- Stock bootc skips the timer on composefs, as it waits for
  `/run/ostree-booted`. The page then says that it is turned on, but not running.
- The setting is in `/etc`, so it belongs to one version. If a configuration
  extension sets up the timer, a change made here takes precedence over it.

## systemd-sysupdate

Images with an A/B scheme, such as ParticleOS, describe in `sysupdate.d` how
[systemd-sysupdate](https://www.freedesktop.org/software/systemd/man/latest/systemd-sysupdate.html)
updates the system. The page then has a card "System updates". A bootc host
that has such definitions as well shows it below its versions. The definitions
of a component, in `sysupdate.NAME.d`, do not count: those for extensions are
on the page [Extensions](sysext.md).

| State | Meaning |
| --- | --- |
| Booted | Runs now, by `IMAGE_VERSION` in `/etc/os-release` |
| Installed | Complete. A newer one than the booted version is used after a reboot |
| Downloaded | Fetched with `systemd-sysupdate acquire`, not installed yet |
| Incomplete | A part is missing, as after an update that failed or was cancelled |
| Did not start | The boot loader has used up its tries, where the definitions count them |

- When there is a newer version, the page shows the command that installs it. If
  a cancelled or failed update left something, the command removes that first.
- To make room, systemd-sysupdate deletes the oldest version first, and it is
  gone even when the update fails. The definitions protect the booted version
  only with `ProtectVersion=%A`. Without it, the page shows no command when the
  booted version is the oldest of several.
- Without `IMAGE_VERSION` the page cannot tell whether a reboot is needed, and
  says so.
- While `systemd-sysupdate-update.service` runs, the page shows no command. It
  does not notice an update that `updatectl` or a terminal started.
- It uses the command and not `updatectl`: that has systemd-sysupdated download,
  and Fedora's SELinux policy keeps `systemd-pull` from the disks there.

It leaves out going back to an older version, which is done in the menu of the
boot loader, optional features, the timers and deleting old versions, which
every update does.

## What it leaves out

- Switching to another image: use `bootc switch`.
- Pinning and deleting versions.
- Differences outside `/etc`: `/usr` is read-only, and the page says so when it
  has been made writable until the next reboot. `/var` belongs to the host.
