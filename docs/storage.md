# Storage

The "Storage" page answers "which disks does this host have, what is on them,
and how full are they?". It is what `lsblk` prints, as a table, and changes
nothing.

- Partitions, RAID, LUKS and LVM are below the disk that they are on. A RAID
  is there once for each of its disks. Loop devices and optical drives are below
  all disks.
- Each has its size, its file system with the label, and every place where it
  is mounted. A mounted file system also says how much of it is used.
- A disk is an SSD, an HDD or removable, with its model. A virtual disk without
  a model is a "Disk".
- Shared directories from elsewhere, such as with NFS, SMB or virtiofs, come
  last. Their size is left out when the server does not answer within 5
  seconds. With sshfs and virtiofs nothing ends that wait, and the page does not
  list or update shares until there is an answer.
- A loop device is only listed while something on it is mounted. The images of
  extensions and of guests are loop devices as well.
- A disk is "Healthy" or "Failing", as its own SMART test says. A failing one
  is also mentioned on the "Overview" page, and "Storage" has the command for
  the details.

The health needs `smartctl` of the package `smartmontools` and administrative
access. Without that access the page says that it is missing. The health is read
when the page loads and then every 30 minutes. A disk that sleeps is not woken up
for this. Virtual disks and many USB disks say nothing about their health.

The page reads everything else again every 10 seconds. It works without
administrative access, except for the use of file systems in directories that
only root can open.

On an image-based host `/` is not listed. It is an overlay on files of the
disk that is mounted at `/sysroot`, often together with `/etc` and `/var`.

## With cockpit-storaged

Cockpit's own page, of the package `cockpit-storaged`, has the same name and the
same address. Where that is installed, this one is hidden. Remove it to get
this one:

```sh
sudo dnf remove cockpit-storaged
```
