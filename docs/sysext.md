# Extensions

The "Extensions" page manages images that systemd merges into the
running system: `systemd-sysext` into `/usr` and `/opt`, `systemd-confext`
into `/etc`. On image-based hosts they add software without a new image.

## What it does

- Lists every extension with its version and state: merged, off, waiting to
  be merged, or not for this host, with the reason.
- Turns one off and on again.
- Merges what was added or changed by hand.
- Checks for updates and installs them, for extensions that a
  `systemd-sysupdate` component keeps.
- Adds one from a URL, and removes one.
- Lists the files of each, and which of those in `/etc` this host has changed.

## Turning one off

systemd has no switch for a single extension. An empty directory of the same
name, where systemd looks first, hides the image:

| | Permanently | Until the next boot |
| --- | --- | --- |
| System extension | `/etc/extensions/NAME` | `/run/extensions/NAME` |
| Configuration extension | not possible | `/run/confexts/NAME` |

`/etc` is read-only while a configuration extension is merged, unless it has
a [writable layer](#changed-files-in-etc). Without one, a system extension can
only be turned off until the next boot then.

The page can be part of an extension itself. If you turn off
`cockpit-machined`, the page goes away. To get it back:

```sh
sudo rmdir /etc/extensions/cockpit-machined && sudo systemd-sysext refresh
```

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

"Restore" deletes the change of the host, after showing what is lost, and
merges the extensions again. A directory that was deleted comes back as a
whole. What was replaced has to be sorted out by hand.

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

An update covers the whole component, so images that are released together
stay together. They cannot be removed here, because the next update would
bring them back: turn them off instead.

## Adding one

The image is downloaded to `/var/lib/extensions` or `/var/lib/confexts` by
`systemd-pull`, which checks it against the `SHA256SUMS` file next to it.

- **Signature**: `SHA256SUMS.gpg` must be signed with a key in
  `/etc/systemd/import-pubring.pgp` or systemd's own keyring.
- **Checksum**: only shows that the download is whole, not who made it.

Nothing is kept of a download that fails the check.

## On the host

Changes run one at a time, and go on if you close the page. Nothing else is
installed on the host, and the page keeps no state of its own.
