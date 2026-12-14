# Networking

The "Networking (systemd)" page manages the network of hosts where
systemd-networkd sets it up.

## What it does

- Lists every interface, managed by systemd-networkd or not, with addresses,
  traffic and state.
- Shows the `.netdev`, `.network` and `.link` files of an interface, and the
  leases of its DHCP server.
- Adds bridges, with an optional DHCP server and NAT for what is attached,
  plus bonds and VLANs.
- Changes addresses, routes, DNS servers and MTU of any interface.
- Takes over an interface that systemd-networkd did not manage, keeping its
  addresses and routes.
- Edits, adds and deletes configuration files directly, for anything without
  a dialog.

## Permanent or until reboot

Each change is either:

- **Permanent**: written to `/etc/systemd/network`.
- **Until the next boot**: written to `/run/systemd/network`, on top of the
  permanent configuration.

## Undo

If a change cuts the connection to the host, the host undoes it after 30
seconds, as Cockpit's own Networking page does. The page refuses changes
that would plainly lock you out.

## Secrets

Files that hold keys, such as WireGuard private keys, are limited to root and
systemd-network before the secret is written. If that fails, the secret is
not written.
