/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* A host whose system systemd-sysupdate keeps up to date, by the transfer
 * definitions in sysupdate.d: it writes a new version beside the one that
 * runs, to partitions or files, and the boot loader starts the newest.
 *
 * The components in sysupdate.NAME.d are other things that it updates, such
 * as the extensions.  They have nothing to do with which system runs.
 */

import cockpit from 'cockpit';

import { SYSUPDATE, checkNew, parseRelease, sysupdate } from './extensions';

export interface SystemVersion {
    version: string,
    /* "downloaded" is not installed yet, of "incomplete" a part is missing,
     * and "failed" was tried by the boot loader as often as it may
     */
    state: "booted" | "installed" | "downloaded" | "incomplete" | "failed",
    // what an interrupted download left, which has to go before the next one
    partial: boolean,
    // the definitions keep it when room is made for another one
    kept: boolean,
}

export interface System {
    /* The version that runs; null when the image does not say */
    booted: string | null,
    /* From the newest to the oldest */
    versions: SystemVersion[],
    /* The one that waits for a restart */
    next: string | null,
    /* The timer of systemd is updating it just now */
    automatic: boolean,
}

/* Many hosts have systemd-sysupdate, and few have definitions for the system.
 * With some that cannot be read the page has to say so.
 */
export async function hasSystemDefinitions(): Promise<boolean> {
    try {
        return (await sysupdate<{ default: boolean }>(null, "components")).default;
    } catch (ex) {
        return (ex as cockpit.ProcessError).problem != "not-found";
    }
}

interface Details { partial: boolean, pending: boolean, incomplete: boolean, protected: boolean, contents: { "tries-left"?: number | null }[] }

function stateOf(version: string, booted: string | null, { partial, pending, incomplete, contents }: Details): SystemVersion["state"] {
    if (version == booted)
        return "booted";
    if (partial || incomplete)
        return "incomplete";
    if (pending)
        return "downloaded";
    return contents.some(c => c["tries-left"] === 0) ? "failed" : "installed";
}

const isNewer = (a: string, b: string): Promise<boolean> =>
    cockpit.spawn(["systemd-analyze", "compare-versions", "--", a, "gt", b], { err: "message" }).then(() => true, () => false);

/* This asks the host alone.  "systemd-sysupdate pending" is not used: it also
 * takes a version for installed of which only a part was downloaded.
 */
export async function readSystem(): Promise<System> {
    const [release, { all }, service] = await Promise.all([
        cockpit.file("/etc/os-release").read(),
        sysupdate<{ all: string[] }>(null, "list", "--offline"),
        cockpit.spawn(["systemctl", "show", "-P", "ActiveState", "systemd-sysupdate-update.service"], { err: "message" }),
    ]);
    const booted = parseRelease(release ?? "").IMAGE_VERSION || null;
    const versions = await Promise.all(all.map(async (version): Promise<SystemVersion> => {
        const details = await sysupdate<Details>(null, "list", version, "--offline");
        return { version, state: stateOf(version, booted, details), partial: details.partial, kept: details.protected };
    }));
    const newest = versions.find(v => v.state == "installed")?.version;
    return {
        booted,
        versions,
        next: newest && booted && await isNewer(newest, booted) ? newest : null,
        automatic: ["active", "activating"].includes(service.trim()),
    };
}

export const checkForNewSystem = (): Promise<string | null> => checkNew(null);

/* How to install the newest version; null when that could delete the version
 * that runs: it makes room by deleting the oldest one, whichever that is.
 * It refuses to update for as long as there is a part of a version.
 */
export function updateCommand({ versions }: System): string | null {
    const complete = versions.filter(v => !v.partial && v.state != "downloaded");
    const oldest = complete[complete.length - 1];
    if (complete.length > 1 && oldest.state == "booted" && !oldest.kept)
        return null;
    return [...versions.some(v => v.partial) ? ["vacuum"] : [], "update"].map(verb => `sudo ${SYSUPDATE} ${verb}`).join(" && ");
}
