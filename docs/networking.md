# Networking

The "Networking" page manages the network of hosts where systemd-networkd
or NetworkManager sets it up, or both, each for interfaces of its own.

## What it does

- Lists every interface with addresses, traffic and state, and which of the
  two manages it: systemd-networkd, NetworkManager, or neither.
- Shows the routes that each interface has now, in every table, and the
  rules of policy routing besides the three that every host has. Neither
  can be changed there.
- Changes addresses, gateways, routes, DNS servers and MTU of an interface,
  with whichever manages it. "Gateway" takes an IPv4 address, an IPv6
  address, or both.
- Adds, changes and deletes bridges, bonds and VLANs, with either of the two.
- Without systemd-networkd, reads the interfaces from the kernel, so a host
  with NetworkManager alone, such as a desktop, is listed as well.

For systemd-networkd only:

- Shows the `.netdev`, `.network` and `.link` files of an interface, and the
  leases of its DHCP server.
- Gives a bridge an optional DHCP server and NAT for what is attached, and can
  have it keep VLANs apart.
- Takes over an interface that no one managed, keeping its addresses and
  routes.
- Edits, adds and deletes configuration files directly, for anything without
  a dialog.

## VLANs on a bridge

With "Keep VLANs apart", a bridge made on this page tells VLANs apart as a
switch does (`VLANFiltering=yes`), and each interface of a virtual machine can
be put on one of them.

- **Tagged VLANs** are what the ports of the bridge carry, usually one physical
  interface that is connected to a switch. The bridge itself carries them as
  well, so the host can have an address on one: add a VLAN with the bridge as its
  parent.
- Traffic without a tag is VLAN 1. That is where the bridge has its own address,
  and where everything is that was not put on a VLAN.
- Name each port. A pattern such as `vt-*` would come before the setting of a
  virtual machine, so its own VLAN would have no effect.
- Turning it off puts everything on the bridge into one network again.

## Routes

Routes are typed as `ip route` writes them, separated by commas:

```
10.0.0.0/8 via 192.168.1.1
198.18.5.0/24 via 192.0.2.254 metric 1
0.0.0.0/0 scope link metric 10
203.0.113.0/24 via 192.0.2.1 table 112
10.5.0.0/16 via 10.9.9.9 onlink
```

A route keeps what it has besides these, such as other keys of its
`[Route]` section or other route attributes of NetworkManager, as long as
its destination, gateway and table stay the same. NetworkManager takes
route tables by number only, or `main`, `local` and `default`.

## systemd-networkd

systemd-networkd uses the first `.network` file, in name order, that
matches an interface. The page writes `50-cockpit-NAME.network` for an
interface, which is used in place of a file that comes after it.

A file that is not of the page often comes from the image of the host, or
from an extension, and should keep getting updates. So when routes are
all that is changed, they go into a drop-in for that file and the file stays
in use: `/etc/systemd/network/FILE.network.d/50-cockpit-routes.conf`. Any
other change, also to a route of the file itself, writes a file of the page
in its place, and the dialog says which of the two it will be.

When the other file comes before those of the page, routes in a drop-in are
all that the dialog can change; the rest needs the file edited or
overridden. The page checks that systemd-networkd uses the drop-in, and
undoes it when not.

A file that is for several interfaces, such as one with `Name=en*`, gets no
drop-in: all of them would get the routes.

A file in `/etc` can also come from a [configuration
extension](sysext.md#changed-files-in-etc). The page marks it, and offers a
drop-in in place of "Edit" and "Delete", which would cut it off from updates.

A change to a `.link` file takes effect at the next reboot. The
page says so after saving or deleting one. Some settings of a `.netdev` file,
such as a VLAN ID, only change when the interface is deleted and created again.

## NetworkManager

For an interface that NetworkManager manages, the page changes the
connection that is active on it, with `nmcli connection modify`, and has it
take effect with `nmcli device reapply`. nmcli keeps the secrets of the
connection, such as the key of a Wi-Fi network, as they are. The page shows
where the connection is kept, but not its file, which holds those secrets.

A connection that comes with the image of the host, in
`/usr/lib/NetworkManager/system-connections`, is marked as such. Saving it
permanently makes NetworkManager write a copy where it keeps the connections
of the host, `/etc/NetworkManager/system-connections` unless configured
otherwise, and what newer images bring for it is then not used: the dialog
says so first.
A change until the next reboot leaves it as it is.

NetworkManager applies an MTU that is set back to automatic only when the
interface is made again, such as at the next reboot.

Sharing a connection (`ipv4.method shared`) and IPv4 link-local are not for
the dialog.

### Bridges, bonds and VLANs

On a host where both run, a new interface is for the one that manages the
network cards, or for systemd-networkd when both have some. The dialog has a
choice. An interface and its ports or parent need the same manager.

- The page names its connections `cockpit-NAME`, and `cockpit-NAME-PORT` for a
  port. It deletes only those, and changes ports only on bridges and bonds that
  it made, not on those of libvirt, podman or an administrator.
- A port is an Ethernet interface by its full name. Its own connection stays
  as it is, unused, because that of the page has a higher priority. An interface
  that other software set up is refused: the undo of NetworkManager does not
  bring back its routes.
- The connection of a port has no Ethernet settings, such as 802.1X or an MTU.
- To make a port of the interface that you reach the host through, give the
  bridge its address and gateway. With DHCP, the bridge may get another address
  than the interface had, and the change is then undone.
- When a bridge or bond is deleted, or a port leaves it, NetworkManager
  connects the port again with the connection that it had. If there is none,
  NetworkManager makes one with DHCP, which stays.
- A bridge or bond that something else is on, such as a VLAN, is not deleted.
- **Virtual machines only join bridges that systemd-networkd manages.** For a VM
  on a bridge, choose systemd-networkd for it. A DHCP server, NAT and
  "Keep VLANs apart" need systemd-networkd as well.

## Permanent or until the next reboot

Each change is either:

- **Permanent**: written to `/etc/systemd/network`, or saved in the
  connection of NetworkManager.
- **Until the next reboot**: written to `/run/systemd/network`, on top of the
  permanent configuration, or kept by NetworkManager in memory only
  (`nmcli connection modify --temporary`).

## Undo

If a change cuts the connection to the host, it is undone after 30 seconds,
as Cockpit's own Networking page does: by a timer on the host for
systemd-networkd, and by a checkpoint of NetworkManager for its interfaces.
The page refuses changes that would plainly lock you out.

## Secrets

Files that hold keys, such as WireGuard private keys, are limited to root and
systemd-network before the secret is written. If that fails, the secret is
not written.
