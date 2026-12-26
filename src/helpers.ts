/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import cockpit from 'cockpit';

import type { Machine } from './types';

const _ = cockpit.gettext;

export { addressToVerify, errorMessage, logDebug } from './shared/util';

/* Made when it is asked for and not when this file is loaded: the
 * translations are loaded after the code of the page.
 */
const transform = (): Record<string, Record<string, string>> => ({
    connections: {
        system: _("System"),
        session: _("User session"),
    },
    resourceStates: {
        running: _("Running"),
        paused: _("Paused"),
        'io-error': _("Stopped by disk error"),
        opening: _("Starting"),
        closing: _("Shutting down"),
        'shut off': _("Shut off"),
    },
    imageTypes: {
        directory: _("Directory"),
        subvolume: _("Btrfs subvolume"),
        raw: _("Disk image"),
        block: _("Block device"),
    },
});

export function rephraseUI(key: string, original: string): string {
    return transform()[key]?.[original] ?? original;
}

/* A DOM id for a machine.  Machine names are valid host names, but dots
 * are awkward in CSS selectors.
 */
export function machineId(machine: { name: string, connectionName: string }): string {
    return `machine-${machine.name.replace(/\./g, "_")}-${machine.connectionName}`;
}

export function machineHref(machine: Machine): string {
    return '#' + cockpit.format("machine?name=$0&connection=$1",
                                encodeURIComponent(machine.name), machine.connectionName);
}

/* Disk images boot as a VM; directory trees and subvolumes have no kernel and
 * boot loader to do that with, and are containers.
 */
export function isVm(machine: Machine): boolean {
    if (machine.running)
        return machine.running.class == "vm";
    if (machine.guest)
        return machine.guest.class == "vm";
    return machine.image?.type == "raw" || machine.image?.type == "block";
}

/* Does it run, or does a unit try to start or stop it?  A guest that fails
 * again and again is never quite there, and can be stopped all the same.
 */
export const isActive = (machine: Machine) => !!machine.running || (!!machine.guest && machine.state != "shut off");

const inRange = (value: string, min: number, max: number) => /^\d+(\.\d+)?$/.test(value) && +value >= min && +value <= max;

/* What people type into the forms: vCPUs, and GiB of memory and disk */
export const validCpus = (value: string) => /^\d+$/.test(value) && inRange(value, 1, 512);
export const validMemory = (value: string) => inRange(value, 0.25, 4096);
export const validDisk = (value: string) => inRange(value, 1, 65536);

export function errorName(ex: unknown): string {
    if (ex && typeof ex == "object" && "name" in ex && typeof ex.name == "string")
        return ex.name;
    return "";
}

/* Can this browser draw a terminal?  Asked once: every question makes a
 * context, and browsers only keep so many.
 */
let webgl2: boolean | null = null;
export const hasWebgl2 = () => (webgl2 ??= !!document.createElement("canvas").getContext("webgl2"));
