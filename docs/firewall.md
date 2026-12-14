# Firewall

The "Firewall (nftables)" page, in the `cockpit-nftables` package. It needs
only `nft`, and works whatever manages the network.

## Zones

Zones work as in firewalld:

- An interface belongs to a zone.
- A zone says which services and ports of the host are open, which other
  zones it may reach through the host, and whether to NAT.
- A service or port can be open to one address or network only, such as
  `5000/tcp@192.168.1.20`.
- A zone with `*` as its interface takes every interface that is in no other
  zone. That makes it the firewall of the whole host. Without one,
  interfaces outside any zone are not filtered, so the table can sit next to
  other firewalls.
- Ports published to guests pass through the host, whatever the zones
  forward.

## On the host

| Path | What |
| --- | --- |
| `/etc/nftables/cockpit-nftables.nft` | Permanent zones, as one nftables table `inet cockpit_nftables` |
| `/run/cockpit-nftables` | Zones until the next boot |
| `cockpit-nftables.service` | Loads the permanent zones at boot with `nft -f` |

Nothing else runs on the host.

## Safety

- Every change has an undo. If the page cannot confirm it within 30 seconds,
  the host restores the previous rules.
- The page refuses a zone that would shut it out. The undo cannot catch that,
  because the page's own connection is let through as an established one.

## Also shown

All nftables tables on the host, with their rules, including those of other
tools.
