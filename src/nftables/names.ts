/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What rules are made of: services, protocols, ports, addresses and the
 * names of interfaces, as nft and this page both read them.
 */

export const TABLE = "cockpit_nftables";
/* The line of a file that has the firewall as data */
export const MODEL_MARK = "# cockpit-nftables: ";

export type Verdict = "accept" | "reject" | "drop";

export const SERVICES: Record<string, string[]> = {
    ssh: ["22/tcp"],
    cockpit: ["9090/tcp"],
    http: ["80/tcp"],
    https: ["443/tcp", "443/udp"],
    dns: ["53/tcp", "53/udp"],
    dhcp: ["67/udp"],
    "dhcpv6-client": ["546/udp"],
    mdns: ["5353/udp"],
    ntp: ["123/udp"],
    nfs: ["2049/tcp"],
    samba: ["139/tcp", "445/tcp", "137/udp", "138/udp"],
    smtp: ["25/tcp"],
    imaps: ["993/tcp"],
    postgresql: ["5432/tcp"],
    mysql: ["3306/tcp"],
    wireguard: ["51820/udp"],
};

/* Whole protocols that can be allowed.  The rules get their numbers: nft
 * knows only some of the names by itself and looks up the others on the host.
 */
export const PROTOCOLS: Record<string, number> = {
    esp: 50,
    ah: 51,
    gre: 47,
    igmp: 2,
    sctp: 132,
    vrrp: 112,
};

/* A name has up to 15 characters, for nft also with the "*" at its end */
export const validInterface = (name: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,13}([A-Za-z0-9_.-]|\*)?$/.test(name);
/* A number as nft and this page both read it: "010" is eight for nft */
const plainNumber = (text: string, digits: number) => new RegExp(`^(0|[1-9]\\d{0,${digits - 1}})$`).test(text);

/* An address as its bits, to compare the start of; null when it is not an
 * address in its plain form.
 */
export function bits(address: string): string | null {
    if (!address.includes(":")) {
        const parts = address.split(".");
        if (parts.length != 4 || !parts.every(p => plainNumber(p, 3) && Number(p) <= 255))
            return null;
        return parts.map(p => Number(p).toString(2)
                .padStart(8, "0"))
                .join("");
    }
    const halves = address.split("::");
    const [head, tail = []] = halves.map(half => half ? half.split(":") : []);
    // a "::" stands for one group or more, and there is only one of it
    if (halves.length > 2 || head.length + tail.length > (halves.length == 2 ? 7 : 8))
        return null;
    const groups = halves.length == 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
    if (groups.length != 8 || !groups.every(g => /^[0-9a-fA-F]{1,4}$/.test(g)))
        return null;
    return groups.map(g => parseInt(g, 16).toString(2)
            .padStart(16, "0")).join("");
}

export function validNetwork(value: string): boolean {
    const [address, prefix, ...rest] = value.split("/");
    const length = bits(address)?.length;
    return rest.length == 0 && length !== undefined && plainNumber(prefix ?? "", 3) && Number(prefix) <= length;
}

const isService = (name: string) => Object.prototype.hasOwnProperty.call(SERVICES, name);
const isProtocol = (name: string) => Object.prototype.hasOwnProperty.call(PROTOCOLS, name);
const validSource = (value: string) => validNetwork(value.includes("/") ? value : value + "/0");

/* A port or a range of ports that does not run backwards, which nft refuses */
function validPorts(what: string): boolean {
    const match = /^([1-9]\d{0,4})(?:-([1-9]\d{0,4}))?\/(?:tcp|udp)$/.exec(what);
    return !!match && Number(match[1]) <= Number(match[2] ?? match[1]) && Number(match[2] ?? match[1]) <= 65535;
}

export function validAllowed(item: string): boolean {
    const [what, source, ...rest] = item.split("@");
    return rest.length == 0 && (source === undefined || validSource(source)) &&
        (isService(what) || isProtocol(what) || validPorts(what));
}

export const matches = (pattern: string, name: string) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name == pattern;

export function inNetwork(address: string, network: string): boolean {
    const [base, prefix] = network.split("/");
    const a = bits(address);
    const b = bits(base);
    if (a === null || b === null)
        return false;
    const length = prefix === undefined ? b.length : Number(prefix);
    return a.length == b.length && a.slice(0, length) == b.slice(0, length);
}
