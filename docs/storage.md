# Storage

The "Storage" page answers "which disks does this host have, what is on them,
and how full are they?". It is what `lsblk` prints, as a table, and changes
nothing.

- Partitions, RAID, LUKS and LVM are below the disk that they are on. A RAID
  is there once for each of its disks.
- Each has its size, its file system with the label, and every place where it
  is mounted. A mounted file system also says how much of it is used.
- A disk is an SSD, an HDD or removable, with its model. A virtual disk without
  a model is a "Disk".
- Shared directories from elsewhere, such as with NFS, SMB or virtiofs, come
  last. Their size is left out when the server does not answer within 5
  seconds. With sshfs and virtiofs nothing ends that wait, and the page does not
  list or update shares until there is an answer.
- A loop device is only listed while it is mounted or has partitions. The
  images of extensions and of guests are loop devices as well.

The page reads this again every 10 seconds. It works without administrative
access, except for the use of file systems in directories that only root can
open.

On an image-based host `/` is not listed. It is an overlay on files of the
disk that is mounted at `/sysroot`, often together with `/etc` and `/var`.

## With cockpit-storaged

Cockpit's own page, of the package `cockpit-storaged`, has the same name and the
same address. Where that is installed, this one is hidden. Remove it to get
this one:

```sh
sudo dnf remove cockpit-storaged
```
