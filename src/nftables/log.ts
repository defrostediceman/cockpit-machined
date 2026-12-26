/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The packets that rules log, while the page is open */

import cockpit from 'cockpit';

/* Reads groups of NFLOG from the kernel and prints one line of JSON, a list,
 * for what arrives at a time.  A packet is copied up to the ports at most. */
const READER = String.raw`
import errno, json, socket, struct, sys, time

ROWS, COPY = 50, 128
PROTOCOLS = {1: "icmp", 2: "igmp", 6: "tcp", 17: "udp", 47: "gre", 50: "esp", 51: "ah", 58: "icmpv6", 112: "vrrp", 132: "sctp"}


def packet(kind, data):
    """What is known of a packet, as far as it is there"""
    row = {"what": {0x0800: "ip", 0x86dd: "ip6", 0x0806: "arp"}.get(kind, "0x%04x" % kind)}
    try:
        if kind == 0x0800 and data[0] >> 4 == 4:
            row["from"], row["to"] = (socket.inet_ntop(socket.AF_INET, data[i:i + 4]) for i in (12, 16))
            protocol, at = data[9], (data[0] & 15) * 4
            first = not struct.unpack_from("!H", data, 6)[0] & 0x1fff
        elif kind == 0x86dd and data[0] >> 4 == 6:
            row["from"], row["to"] = (socket.inet_ntop(socket.AF_INET6, data[i:i + 16]) for i in (8, 24))
            protocol, at, first = data[6], 40, True
            while first and protocol in (0, 43, 44, 60):
                if protocol == 44:
                    first = not struct.unpack_from("!H", data, at + 2)[0] & 0xfff8
                protocol, at = data[at], at + (8 if protocol == 44 else data[at + 1] * 8 + 8)
        else:
            return row
        name = row["what"] = PROTOCOLS.get(protocol, "protocol %d" % protocol)
        if first and protocol in (6, 17, 132):
            row["what"] = "%d/%s" % (struct.unpack_from("!H", data, at + 2)[0], name)
        elif first and protocol in (1, 58):
            row["what"] = "%s %d" % (name, data[at])
    except (IndexError, ValueError, struct.error):
        pass
    return row


def attributes(data):
    found = {}
    while len(data) >= 4:
        size, kind = struct.unpack_from("HH", data)
        found[kind & 0x3fff] = data[4:size]
        data = data[max(size + 3 & ~3, 4):]
    return found


def link(value):
    index = struct.unpack("!I", value)[0]
    try:
        return socket.if_indextoname(index)
    except OSError:
        return "#%d" % index


def main(groups):
    log = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 12)
    log.bind((0, 0))
    # NETLINK_NO_ENOBUFS: what is too much is lost without an error
    log.setsockopt(270, 5, 1)
    for group in groups:
        # bind to the group and have the start of each packet.  Only an error is answered.
        log.send(struct.pack("=IHHII", 40, 4 << 8 | 1, 1, group, 0) + struct.pack("!BBH", 0, 0, group) +
                 struct.pack("=HHB3x", 5, 1, 1) + struct.pack("=HH", 10, 2) + struct.pack("!IBB2x", COPY, 2, 0))
    second, room = 0, 0
    while True:
        data, rows = log.recv(1 << 17), []
        now = int(time.time())
        if now != second:
            second, room = now, ROWS
        while len(data) >= 16:
            size, kind, _flags, group, _port = struct.unpack_from("=IHHII", data)
            body, data = data[16:size], data[size + 3 & ~3:]
            if kind == 2:
                error = -struct.unpack_from("=i", body)[0]
                if error != errno.EPERM:
                    raise OSError(error, "NFLOG group %d" % group)
                rows.append({"busy": group})
            elif kind == 4 << 8 and room > 0:
                room -= 1
                at = attributes(body[4:])
                rows.append({
                    "time": now, "group": struct.unpack_from("!H", body, 2)[0],
                    "prefix": at.get(10, b"").rstrip(b"\0").decode(errors="replace"),
                    "links": [link(at[i]) for i in (4, 5) if i in at],
                    **packet(struct.unpack_from("!H", at[1])[0], at.get(9, b"")),
                } if room else {"time": now, "missed": True})
        if rows:
            print(json.dumps(rows), flush=True)


main([int(group) for group in sys.argv[1:]])
`;

/* A packet, a second with more than are listed, or a group that another program reads */
export type Logged =
    | { time: number, group: number, prefix: string, links: string[], from?: string, to?: string, what: string }
    | { time: number, missed: true }
    | { busy: number };

/* Ends when it is closed, and with the page: Cockpit stops what a page started */
export const readLog = (groups: string[], onLogged: (logged: Logged[]) => void) =>
    cockpit.spawn(["python3", "-I", "-c", READER, ...groups], { err: "message", superuser: "require" })
            .stream(data => {
                // what comes after the last whole line is kept for the next time
                const end = data.lastIndexOf("\n") + 1;
                onLogged(data.slice(0, end).split("\n")
                        .filter(Boolean)
                        .flatMap(line => JSON.parse(line)));
                return end;
            });
