# Firewall

The "Firewall" page, in the `cockpit-nftables` package. It needs `nft`,
and works whatever manages the network.

It speaks the language of nftables: chains, rules and sets, in one table of
its own.

## Add a rule

**Add rule** asks for what you want and works out the rest:

1. **From and to**: anywhere, the host, an interface, an address, a network
   or a set. Both directions is only for when either side may start a
   connection: replies come back without it.
2. **Traffic**: everything, or services and ports such as `ssh`, `443/tcp` and
   `5000-5010/udp`. Then accept, reject or drop.
3. **Review**: the exact lines for nftables, and where they go.

The two ends decide the chain: `input` for what comes to the host, `output`
for what it sends, `forward` for what passes through it. A rule that accepts
goes in front of any rule that already decides all of its traffic. One that
rejects or drops goes to the front, after the replies if those come first.
Connections that are already open are not closed then.

## Chains, rules and sets

- The first rule that fits a packet decides, so the order counts. The arrows
  move a rule.
- The policy of a chain is what happens to everything that no rule decides.
- Each rule is listed in words, with its nftables lines beside it. **Edit**
  has every field, and shows the lines for logging as well.
- A chain of your own has rules that other chains jump to.
- A set gives addresses, ports or interfaces a name that many rules can use.
  It is edited in one place.
- `postrouting` masquerades: choose the interface that traffic leaves
  through.
- `prerouting` forwards ports to another address. If `forward` drops what no
  rule accepts, it also needs a rule that accepts forwarded ports.

For the rules, the traffic of a bridge or bond port arrives on the bridge or
bond. The page says so when a rule names a port.

**Use typical rules** makes a first firewall: replies, pings, ssh and
Cockpit come in, and nothing else. It leaves traffic that passes through the
host alone.

## Counters and logged packets

- Every rule and the policy of a chain count packets and bytes. The numbers
  start again with every change to the firewall, and at boot. `prerouting` and
  `postrouting` only see the first packet of a connection.
- A firewall of an earlier version counts from its next change on.
- **Log matching packets** in a rule and **Log packets that the policy drops** in the
  policy of a chain send packets to NFLOG group 9090: about 10 a second for
  each nftables line. The counters count all.
- **Logged packets** lists them while the page is open, with the chain and the
  number of the rule. Nothing is stored.
- It also lists the packets of rules in other tables that have `log group N`.
  Those with a plain `log` are in the journal: `journalctl -k`.
- Only one program can read a group. While the page is open, a program such as
  `ulogd` cannot start to read the groups that the page reads.

A version of the page without logging cannot change a firewall that logs. It
still loads at boot.

## From zones

Versions up to 0.9 had zones. Their files keep working, and the page shows the
chains that they become. **Review and convert** writes those down, with the
same traffic let through. An earlier version of the page cannot read the new
file.

## On the host

| Path | What |
| --- | --- |
| `/etc/nftables/cockpit-nftables.nft` | Permanent rules, as one nftables table `inet cockpit_nftables` |
| `/run/cockpit-nftables` | Rules until the next reboot |
| `cockpit-nftables.service` | Loads the permanent rules at boot with `nft -f` |
| `nftables.service.d/50-cockpit-nftables.conf` | Loads them again after `nftables.service` starts or reloads |

Nothing else runs on the host, except a reader of logged packets while the page
is open.

## Safety

- Every change has an undo. If the page cannot confirm it within 30 seconds,
  the host restores the previous rules.
- The page follows its own connection through the new rules first, and
  refuses a change that would shut it out. It names the rule that would.

## Also shown

All nftables tables on the host, with their rules, including those of other
tools. The page does not change them.
