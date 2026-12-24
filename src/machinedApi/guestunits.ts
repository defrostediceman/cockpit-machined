/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Virtual machines and containers that a unit of somebody else runs: a
 * service of the system with systemd-vmspawn or systemd-nspawn in its command
 * line, whoever wrote it, by hand or with a tool such as spawnah.
 *
 * machined knows such a guest only while it runs.  The unit is there before
 * and after, and it is what starts and stops the guest: with "Restart=", a
 * guest that is stopped any other way comes back.  Its settings belong to
 * whoever wrote it, so they are shown and not changed here.
 */

import cockpit from 'cockpit';

import type { GuestUnit } from '../types';
import { logDebug } from '../helpers';
import { type Props, call, getAll, str, systemd } from './client';

const SYSTEMD_PATH = "/org/freedesktop/systemd1";
const MANAGER = "org.freedesktop.systemd1.Manager";

/* Where units are, without those that generators make.  The units of these
 * pages are instances of the templates of systemd, and not files here.
 */
const LIST = `
for dir in /etc/systemd/system /run/systemd/system /usr/local/lib/systemd/system /usr/lib/systemd/system; do
    grep -lsE 'systemd-(vm|n)spawn' "$dir"/*.service
done | sed 's|.*/||' | grep -v '@' | sort -u
true
`;

/* The program and the machine name in the command line of a unit, also
 * behind another program that starts it; null when there is none.  Without
 * a name systemd makes one up from the image, and then only machined knows.
 */
export function parseGuestCommand(argv: string[]): { class: "vm" | "container", name: string | null } | null {
    const start = argv.findIndex(arg => /^(.*\/)?systemd-(vm|n)spawn$/.test(arg));
    if (start < 0)
        return null;
    let name: string | null = null;
    for (let i = start + 1; i < argv.length && argv[i] != "--" && name === null; i++) {
        if (argv[i] == "-M" || argv[i] == "--machine")
            name = argv[i + 1] ?? null;
        else
            name = argv[i].match(/^(?:--machine=|-M)(.+)$/)?.[1] ?? null;
    }
    return { class: argv[start].endsWith("vmspawn") ? "vm" : "container", name };
}

const strings = (props: Props, name: string): string[] => {
    const value = props[name]?.v;
    return Array.isArray(value) ? value.map(String) : [];
};

export async function readGuestUnit(file: string): Promise<GuestUnit | null> {
    const client = systemd("system");
    // unlike GetUnit, this works for stopped units
    const [path] = await call<[string]>(client, SYSTEMD_PATH, MANAGER, "LoadUnit", "s", [file]);
    const [unit, service] = await Promise.all([
        getAll(client, path, "org.freedesktop.systemd1.Unit"), getAll(client, path, "org.freedesktop.systemd1.Service")]);
    // one that is masked, or that another file with this name overrides
    if (str(unit, "LoadState") != "loaded")
        return null;
    const argv = ((service.ExecStart?.v ?? []) as [string, string[]][])[0]?.[1] ?? [];
    const command = parseGuestCommand(argv);
    return command && {
        ...command,
        unit: str(unit, "Id") || file,
        argv,
        description: str(unit, "Description"),
        documentation: strings(unit, "Documentation"),
        file: str(unit, "FragmentPath"),
        activeState: str(unit, "ActiveState"),
        enabled: str(unit, "UnitFileState") == "enabled",
        abrupt: !((service.ExecStop?.v ?? []) as unknown[]).length,
    };
}

/* The unit that a running machine belongs to, by what machined says about
 * the machine: "unit" is the one of its control group.  Without
 * "--keep-unit", root's machines have a scope of their own next to it.
 */
export async function guestUnitOf(guests: GuestUnit[], name: string, unit: string, uid: unknown): Promise<GuestUnit | undefined> {
    const found = guests.find(guest => guest.unit == unit);
    if (found)
        return found;
    if (uid !== 0)
        return undefined;
    if (/^machine-.*\.scope$/.test(unit))
        return guests.find(guest => guest.name == name && guest.activeState != "inactive" && guest.activeState != "failed");
    // from a template, or made by a generator
    if (unit.endsWith(".service")) {
        return await readGuestUnit(unit).catch(ex => {
            logDebug("cannot read the unit", unit, ex);
            return null;
        }) ?? undefined;
    }
    return undefined;
}

export async function listGuestUnits(): Promise<GuestUnit[]> {
    let files: string[];
    try {
        files = (await cockpit.spawn(["sh", "-c", LIST], { err: "ignore", superuser: "try" })).split("\n").filter(Boolean);
    } catch (ex) {
        logDebug("cannot look for units with guests", ex);
        return [];
    }
    const units = await Promise.all(files.map(file => readGuestUnit(file).catch(ex => {
        logDebug("cannot read the unit", file, ex);
        return null;
    })));
    // two names of one unit are one guest
    return [...new Map(units.filter((unit): unit is GuestUnit => !!unit).map(unit => [unit.unit, unit])).values()];
}

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
const systemctl = (...args: string[]) => cockpit.spawn(["systemctl", ...args], root);

/* Take a guest down at once: with "terminate", or else kill it.  That is
 * for what runs in the guest and not systemd-nspawn or systemd-vmspawn,
 * which clean up on the way out.  The stop job is there first, so that
 * "Restart=" does not bring the guest back.  machined refuses to signal a
 * machine that is stopping.
 */
export async function forceStopUnit(unit: string, name: string, terminate?: () => Promise<unknown>): Promise<void> {
    await systemctl("stop", "--no-block", unit);
    if (terminate) {
        try {
            await terminate();
            await stopUnit(unit);
            return;
        } catch (ex) {
            logDebug("could not terminate", name, ex);
        }
    }
    const script = 'pid=$(machinectl show "$1" --property=Leader --value) && [ -n "$pid" ] && kill -KILL "$pid"';
    await cockpit.spawn(["sh", "-c", script, "sh", name], root).catch(ex => logDebug("nothing to kill", ex));
    await stopUnit(unit);
}

/* Stopping with systemd keeps to the time limit of the unit, and does not
 * count as a failure that "Restart=" would act on.
 */
export async function stopUnit(unit: string): Promise<void> {
    try {
        await systemctl("stop", unit);
    } finally {
        // a guest that was killed counts as failed
        await systemctl("reset-failed", unit).catch(() => null);
    }
}

/* Wait for the run of a unit to end, and stop the unit before "Restart="
 * has the guest boot again.  This looks often, so that a new run is stopped
 * before there is anything in it to lose.
 */
const KEEP_OFF = `
pid=$(systemctl show -P MainPID -- "$1")
[ "\${pid:-0}" != 0 ] || exit 0
while [ "$(systemctl show -P MainPID -- "$1")" = "$pid" ]; do sleep 0.1; done
systemctl stop -- "$1"
`;

export const keepUnitOff = (unit: string): cockpit.Spawn<string> =>
    cockpit.spawn(["sh", "-c", KEEP_OFF, "sh", unit], root);

export const restartUnit = async (unit: string): Promise<void> => {
    await systemctl("restart", unit);
};
