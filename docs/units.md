# Customised units

The "Customised units" page answers "what has been customised on this host,
and is it running?". It lists every unit of systemd that is not as the
system came with it, and changes nothing.

| Change | What it means |
| --- | --- |
| Added | A unit file in `/etc`, `/run` or the user's home |
| Overridden | The same, in place of one that the system has |
| Extended | Drop-ins, as `NAME.d/*.conf` |
| Masked | Linked to `/dev/null`, so it cannot start |
| Generated | Made by a generator, such as from a container file of Podman |
| Transient | Made by `systemd-run` or a program, gone once it stops |

- The units of the system and those of the logged-in user are both listed.
- A row opens to the unit's files in the order in which systemd reads them,
  as `systemctl cat` prints them.
- A drop-in for a whole type, such as `service.d`, is listed as `*.service`.
- A template is one row, with the number of its instances.

## Filters

The page starts with what somebody set up by hand. Transient units and what a
generator makes of `/etc/fstab` are left out, because there are many of them
on every host. Choose another location to see them.

## What it leaves out

- Aliases and what enabling a unit links, such as `multi-user.target.wants`.
- Drop-ins in `/usr`. They are part of the system, or of the image.

To start, stop or enable a unit, open it in Cockpit's Services page from its
details.
