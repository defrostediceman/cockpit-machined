# Extensions

The "Extensions" page shows the images that systemd merges into the
running system: `systemd-sysext` into `/usr` and `/opt`, `systemd-confext`
into `/etc`. On image-based hosts they add software without a new image.

## What it does

- Lists every extension with its version and state: merged, off, waiting to
  be merged, or not compatible, with the reason.
- Merges what was added or changed by hand.
- Checks for updates and installs them, for extensions that a
  `systemd-sysupdate` component keeps.
- Lists the files of each, and which of those in `/etc` the host has changed.
- Shows the commands to add, delete, turn off and turn on an extension, and to
  go back to a file of it. Run them in a terminal on the host. They start with
  `run0` where the host has no `sudo`.

## Turning one off

systemd has no switch for a single extension. An empty directory of the same
name, where systemd looks first, hides the image:

| | Permanently | Until the next reboot |
| --- | --- | --- |
| System extension | `/etc/extensions/NAME` | `/run/extensions/NAME` |
| Configuration extension | not possible | `/run/confexts/NAME` |

`/etc` is read-only while a configuration extension is merged, unless it has
a [writable layer](#changed-files-in-etc). Without one, a system extension can
only be turned off until the next reboot then.

The page can be part of an extension itself, `cockpit-image`. If you turn that
one off, the page goes away. To get it back:

```sh
sudo rmdir /etc/extensions/cockpit-image && sudo systemd-sysext refresh
```

## Hosts that cannot merge extensions

The kernel stacks two overlays at most. With the composefs backend of bootc the
image is the first one, and a transient directory is the second. The page says
when that leaves no room for extensions:

| Host | System extensions | Configuration extensions |
| --- | --- | --- |
| `root.transient` | no | yes |
| `etc.transient` | yes | no |
| after `bootc usr-overlay`, until the next reboot | no | yes |

## Changed files in /etc

A host can keep its own changes to `/etc` while configuration extensions are
merged: with `Mutable=auto` in `/etc/systemd/confext.conf`, in the section
`[ConfExt]`, and a directory `/var/lib/extensions.mutable/etc`.

A file that is changed or deleted that way stays as the host has it, whatever
an update of the extension brings. The "Files" tab says so for each file, and
the list counts them:

| State | |
| --- | --- |
| In use | `/etc` has the file of the extension |
| Changed, copied | The host has its own file, with other or the same content |
| Deleted | Deleted on the host, alone or with its directory |
| Replaced | Something else is there, or its directory was made anew |

"Restore" shows how the files differ, and the command that goes back to the file
of the extension. It moves the file of the host to `/root`, and merges the
extensions again. A directory that was deleted comes back as a whole. If the
systemd of the host does not know `--always-refresh`, leave that option out.
If the directory of the file was deleted and recreated on the host, it hides the
file of the extension also after that: put yours back from `/root`.
What was replaced has to be sorted out by hand.

systemd decides which units to start at boot before it merges `/etc`. A unit
that is enabled only in the writable layer does not start then, such as
`cockpit-nftables.service` of the RPM. Enable it while no configuration
extension is merged. The system extension of `cockpit-nftables` is not
affected: it starts the unit each time it is merged.

To change a file without losing its updates, use a drop-in where the program
has them. The [Networking](networking.md) page does that for the files of
systemd-networkd.

## Updates

The page shows an extension as updatable if its image belongs to a component
in `sysupdate.NAME.d`. [Install](install.md) has an example. "Check for
updates" asks the server; nothing is downloaded until you update.

Services that are already running keep the old version until you restart them.
The page reminds you of that after an update or a merge.

An update covers the whole component, so images that are released together
stay together. The page shows no command to delete them, because the next
update would bring them back: turn them off instead. An extension that is only a
link to an image elsewhere can come back as well, when a tool on the host
manages it. The page points that out.

## Adding one

Replace `URL` and `NAME`. The name must be the one that the image itself uses:

```sh
sudo mkdir -p /var/lib/extensions && sudo /usr/lib/systemd/systemd-pull raw --class=sysext --verify=signature --keep-download=no URL NAME && sudo systemd-sysext refresh
```

`systemd-pull` checks the image against the `SHA256SUMS` file next to it, and
keeps nothing of a download that fails the check.

- `--verify=signature`: `SHA256SUMS.gpg` must be signed with a key in
  `/etc/systemd/import-pubring.pgp` or systemd's own keyring.
- `--verify=checksum`: only shows that the download is whole, not who made it.

For a configuration extension, use `/var/lib/confexts`, `--class=confext` and
`systemd-confext refresh`. `/etc` is then read-only while it is merged, unless it has a writable
layer.

## On the host

Updates and merges that the page starts run one at a time, and go on if you
close the page. Nothing else is installed on the host, and the page keeps no
state of its own.
