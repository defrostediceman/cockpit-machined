# System image

The "System image" page is for hosts that boot a container image with
[bootc](https://bootc-dev.github.io/bootc/). It shows which version runs,
updates to a newer one, and goes back to the previous one. Other hosts do not
show the page. It works with OSTree and with the composefs backend, and needs
administrative access, as `bootc status` does.

## Update

1. **Check for updates** compares the image in the registry with the versions
   on the host.
2. **Download update** runs `bootc upgrade`. It goes on when the page is
   closed, and can be cancelled. The running system does not change.
3. **Restart** starts the new version. Any other restart does as well.

`bootc upgrade --check` is not used for the check, because on composefs it can
carry out an update that was partly downloaded before.

## Go back

**Use previous version** selects the previous version for the next restart.
**Keep running version** takes that back.

- An update that waits for a restart is discarded, as `bootc rollback` does.
- Every version has its own `/etc`. Changes made since the previous version ran
  are not in it. `/var` and `/home` are shared.
- After going back, bootc does not install the version you came from again. The
  page says so, and you can select it in the list.

When the previous version is newer than the running one, the page points that
out: either it did not start, or someone went back.

## Automatic updates

The switch controls `bootc-fetch-apply-updates.timer`. The stock service
restarts the host without asking once it has installed an update. If the host
has replaced its command, the page says what it knows about it.

- An image can turn the timer on from `/usr`. Turning it off then masks it.
- Stock bootc skips the timer on composefs, as it waits for
  `/run/ostree-booted`. The page reports that instead of leaving it turned on.
- The setting is in `/etc`, so it belongs to one version. If a configuration
  extension sets up the timer, a change made here takes precedence over it.

## What it leaves out

- Switching to another image: use `bootc switch`.
- Pinning and deleting versions.
