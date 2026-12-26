/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The network cards of a virtual machine.
 *
 * systemd-vmspawn makes the first one, and takes its MAC address from the
 * environment.  It can only make one: the others are asked of QEMU, which
 * creates a tap interface for each by itself.
 *
 * A guest finds what is on the first PCI bus before what is behind a port of
 * it, as the first card is.  So the others are behind ports as well, which
 * come after all of vmspawn: "eth0" stays the first card, and the others stay
 * in the order of their numbers when one of them is removed.
 */

/* On a bridge that keeps VLANs apart: the one that a card is on, without
 * knowing of it, or all of them, with tags, as a router needs them
 */
export type VmVlan = number | "all";

export const validVlan = (vlan: number): boolean => Number.isInteger(vlan) && vlan >= 1 && vlan <= 4094;

export interface VmCard {
    /* 2 to MAX_CARDS; the first card is not one of these */
    id: number;
    mac: string;
    /* the bridge of the host, or null for what systemd-networkd does with such interfaces */
    bridge: string | null;
    vlan?: VmVlan | undefined;
}

export const MAX_CARDS = 8;

/* The last place that vmspawn would use for its ports, which are eight to a place from 0x10 on */
const PCI_SLOT = "0x1e";

/* An address of a single card, in the way that the kernel writes it */
export const validMac = (mac: string): boolean =>
    /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && !(parseInt(mac.slice(0, 2), 16) & 1) && mac != "00:00:00:00:00:00";

export const normalizeMac = (text: string): string => text.trim().toLowerCase()
        .replaceAll("-", ":");

/* In the range that QEMU and libvirt use for virtual machines */
export const randomMac = (): string =>
    "52:54:00:" + Array.from(crypto.getRandomValues(new Uint8Array(3)), byte => byte.toString(16).padStart(2, "0")).join(":");

export const freeCardId = (cards: Pick<VmCard, "id">[]): number | null => {
    for (let id = 2; id <= MAX_CARDS; id++) {
        if (!cards.some(card => card.id == id))
            return id;
    }
    return null;
};

/* "tap" gives the name of the interface on the host */
export function cardArgs(cards: Pick<VmCard, "id" | "mac">[], tap: (id: number) => string): string[] {
    // the guest only looks for the others when there is something at the first port
    const ports = cards.length > 0 ? [2, ...cards.map(card => card.id).filter(id => id != 2)] : [];
    return [
        ...ports.map(id => `-device pcie-root-port,id=cockpit-port${id},chassis=${100 + id},slot=${100 + id},addr=${PCI_SLOT}.${id - 2}` +
                           (id == 2 ? ",multifunction=on" : "")),
        ...cards.map(({ id, mac }) =>
            `-netdev tap,id=cockpit-net${id},ifname=${tap(id)},script=no,downscript=no ` +
            `-device virtio-net-pci,netdev=cockpit-net${id},mac=${mac},bus=cockpit-port${id}`),
    ];
}

const MAC_VARIABLE = "Environment=SYSTEMD_VMSPAWN_NETWORK_MAC=";

export const macSetting = (mac: string): string => MAC_VARIABLE + mac;

/* What the drop-in of a VM has of these */
export function parseCards(dropin: string | null): { mac: string | null, cards: Pick<VmCard, "id" | "mac">[] } {
    const text = dropin ?? "";
    return {
        mac: text.split("\n").find(line => line.startsWith(MAC_VARIABLE))
                ?.slice(MAC_VARIABLE.length) ?? null,
        cards: [...text.matchAll(/ -device virtio-net-pci,netdev=cockpit-net(\d+),mac=([0-9a-f:]+),/g)]
                .map(([, id, mac]) => ({ id: Number(id), mac })),
    };
}
