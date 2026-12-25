/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The image that a bootc host boots: which versions there are, updating to a
 * newer one, and going back.  This works the same on OSTree and on composefs.
 *
 * bootc only changes what the next boot starts, never the running system.
 */

import cockpit from 'cockpit';

const _ = cockpit.gettext;

export interface Version {
    image: string | null,
    transport: string | null,
    version: string | null,
    // when the image was built, in ms
    built: number | null,
    digest: string | null,
    architecture: string | null,
    pinned: boolean,
    // a restart alone does not switch to it
    downloadOnly: boolean,
}

export interface HostImage {
    booted: Version | null,
    staged: Version | null,
    rollback: Version | null,
    rollbackQueued: boolean,
    // something was put over /usr until the next boot
    usrOverlay: boolean,
}

type Json = Record<string, unknown>;

const object = (value: unknown): Json => value && typeof value == "object" && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string | null => typeof value == "string" && value ? value : null;

function parseVersion(entry: unknown): Version | null {
    if (!entry)
        return null;
    const image = object(object(entry).image);
    const reference = object(image.image);
    const built = Date.parse(text(image.timestamp) ?? "");
    return {
        image: text(reference.image),
        transport: text(reference.transport),
        version: text(image.version),
        built: Number.isNaN(built) ? null : built,
        digest: text(image.imageDigest),
        architecture: text(image.architecture),
        pinned: object(entry).pinned === true,
        downloadOnly: object(entry).downloadOnly === true,
    };
}

export function parseStatus(json: string): HostImage {
    const status = object(object(JSON.parse(json)).status);
    return {
        booted: parseVersion(status.booted),
        staged: parseVersion(status.staged),
        rollback: parseVersion(status.rollback),
        rollbackQueued: status.rollbackQueued === true,
        usrOverlay: !!status.usrOverlay,
    };
}

export async function readHostImage(): Promise<HostImage> {
    return parseStatus(await cockpit.spawn(["bootc", "status", "--json", "--format-version=1"],
                                           { err: "message", superuser: "require" }));
}

/* An update that failed to start, or that was rolled back, is what the
 * bootloader keeps as the previous version, and it is the newer one.
 */
export const previousIsNewer = ({ booted, rollback, rollbackQueued }: HostImage): boolean =>
    !rollbackQueued && !!booted?.built && !!rollback?.built && booted.image == rollback.image && rollback.built > booted.built;

/*
 * Looking for a newer image
 */

const TRANSPORTS: Record<string, string> = {
    registry: "docker://",
    oci: "oci:",
    "oci-archive": "oci-archive:",
    "containers-storage": "containers-storage:",
};

/* "bootc upgrade --check" is not used: on composefs it carries the update out
 * when a part of it was downloaded before.  The credentials are where bootc
 * looks for its own.
 */
export const CHECK = `
set -eu
f=$(mktemp)
trap 'rm -f "$f"' EXIT
set -- "$1"
for a in /run/ostree/auth.json /etc/ostree/auth.json /usr/lib/ostree/auth.json; do
    if [ -e "$a" ]; then set -- --authfile "$a" "$1"; break; fi
done
timeout 60 skopeo inspect --raw "$@" > "$f"
sha256sum < "$f" | cut -d' ' -f1
cat "$f"
`;

/* An image for several architectures has a digest of its own and one for each
 * of them, and which of the two bootc has recorded depends on its version.
 */
export function digestsOf(output: string, architecture: string | null): string[] {
    const end = output.indexOf("\n");
    const digests = ["sha256:" + output.slice(0, end)];
    const { manifests } = object(JSON.parse(output.slice(end + 1)));
    if (Array.isArray(manifests)) {
        for (const manifest of manifests.map(object)) {
            const digest = text(manifest.digest);
            if (digest && (!architecture || object(manifest.platform).architecture == architecture))
                digests.push(digest);
        }
    }
    return digests;
}

export type Found = "current" | "staged" | "previous" | "available";

export async function checkForUpdate(host: HostImage): Promise<Found> {
    // an image that was switched to, and waits for the restart, is what gets updated
    const { image, transport, architecture } = host.staged ?? host.booted ?? {};
    const prefix = TRANSPORTS[transport ?? ""];
    if (!image || !prefix)
        throw new Error(_("This host does not follow an image that can be checked for updates"));
    const digests = digestsOf(await cockpit.spawn(["sh", "-c", CHECK, "sh", prefix + image], { err: "message", superuser: "require" }),
                              architecture ?? null);
    const is = (version: Version | null) => !!version?.digest && digests.includes(version.digest);
    if (is(host.staged))
        return "staged";
    if (is(host.booted))
        return "current";
    return is(host.rollback) ? "previous" : "available";
}

/*
 * Updating
 */

const JOB = "/run/cockpit-machined/system-image";
const JOB_UNIT = "cockpit-machined-system-image.service";

/* What bootc says about its progress is kept in a file, of which only the
 * last line matters: whoever opens the page meanwhile sees it as well.
 */
export const UPDATE = `
dir=$1
mkdir -p -m 0700 "$dir" || exit
rm -f "$dir/status" "$dir/progress"
{
    bootc upgrade --quiet --progress-fd 3 3>&1 >"$dir/log" 2>&1
    echo $? > "$dir/status"
} | while IFS= read -r line; do printf '%s\\n' "$line" > "$dir/progress"; done
exit "$(cat "$dir/status")"
`;

export const READ_JOB = `
if systemctl -q is-active "$2"; then echo running; else cat "$1/status" 2>/dev/null || echo none; fi
head -n 1 "$1/progress" 2>/dev/null || :
echo
tail -n 5 "$1/log" 2>/dev/null || :
`;

export interface Job {
    state: "none" | "running" | "done" | "failed",
    // what it is at, and how far in percent when that is known
    task: string | null,
    percent: number | null,
    // the last lines that bootc printed
    log: string,
}

export function parseJob(output: string): Job {
    const [state, progress, ...rest] = output.split("\n");
    let task = null;
    let percent = null;
    try {
        const event = object(JSON.parse(progress));
        task = text(event.task);
        const [done, total] = event.type == "ProgressBytes" ? [event.bytes, event.bytesTotal] : [event.steps, event.stepsTotal];
        if (typeof done == "number" && typeof total == "number" && total > 0)
            percent = Math.min(100, Math.floor(done / total * 100));
    } catch {
        // nothing was said yet, or it is being written just now
    }
    return {
        state: state == "running" || state == "none" ? state : state == "0" ? "done" : "failed",
        task,
        percent,
        log: rest.join("\n").trim(),
    };
}

export async function readJob(): Promise<Job> {
    return parseJob(await cockpit.spawn(["sh", "-c", READ_JOB, "sh", JOB, JOB_UNIT], { err: "message", superuser: "require" }));
}

/* Download the newer image and have the next boot start it.  This returns
 * once that has begun; it goes on when the page is closed.
 */
export async function startUpdate(): Promise<void> {
    try {
        await cockpit.spawn(["systemd-run", "--system", "--quiet", "--collect", "--service-type=exec", "--expand-environment=no",
            "--unit=" + JOB_UNIT, "--description=Update of the system image", "--", "/bin/sh", "-c", UPDATE, "sh", JOB],
                            { err: "message", superuser: "require" });
    } catch (ex) {
        // someone else has started it, which the page shows next
        if (!/already loaded/.test((ex as Error).message))
            throw ex;
    }
}

/* Until the restart nothing of an update is in use, so it can stop anywhere */
export async function cancelUpdate(): Promise<void> {
    await cockpit.spawn(["systemctl", "stop", JOB_UNIT], { err: "message", superuser: "require" });
    await forgetUpdate();
}

export async function forgetUpdate(): Promise<void> {
    await cockpit.spawn(["rm", "-rf", "--", JOB], { err: "message", superuser: "require" });
}

/* Have the next boot start the previous version, or no longer when that was
 * so already: bootc has one command for both.  What the page shows can be out
 * of date, and the command would then do the opposite.
 */
export async function setRollback(queued: boolean): Promise<void> {
    if ((await readHostImage()).rollbackQueued != queued)
        await cockpit.spawn(["bootc", "rollback"], { err: "message", superuser: "require" });
    // it discards an update that waited, so what that one said no longer holds
    await forgetUpdate();
}

export async function restartHost(host: HostImage): Promise<void> {
    if (host.staged?.downloadOnly)
        await cockpit.spawn(["bootc", "upgrade", "--from-downloaded"], { err: "message", superuser: "require" });
    await cockpit.spawn(["systemctl", "reboot"], { err: "message", superuser: "require" });
}

/*
 * Automatic updates
 */

const TIMER = "bootc-fetch-apply-updates.timer";
const SERVICE = "bootc-fetch-apply-updates.service";

export interface AutoUpdate {
    exists: boolean,
    // it is turned on, and it is waiting for its time: a timer whose conditions are not met does not
    enabled: boolean,
    active: boolean,
    // an automatic update is under way
    running: boolean,
    // whether it restarts the host; null when its command is not one that is known
    restarts: boolean | null,
    // in ms
    next: number | null,
}

/* The stock service runs "bootc upgrade --apply", which restarts the host.
 * Hosts replace that, for example to only download.
 */
export function restartsHost(execStart: string): boolean | null {
    const commands = [...execStart.matchAll(/argv\[\]=(.*?) ;/g)].map(m => m[1]);
    if (commands.some(c => /\bbootc (upgrade|update|switch)\b.* --apply\b/.test(c) || /\b(reboot|soft-reboot|kexec)\b/.test(c)))
        return true;
    return commands.length > 0 && commands.every(c => /^\S*\bbootc (upgrade|update)( --?[a-z-]+)*$/.test(c)) ? false : null;
}

const properties = (output: string): Record<string, string> => Object.fromEntries(
    output.split("\n").filter(Boolean)
            .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

export function parseAutoUpdate(timer: string, service: string, timers: string): AutoUpdate {
    const t = properties(timer);
    const s = properties(service);
    const next = Number(object(JSON.parse(timers.trim() || "[]")[0]).next);
    return {
        exists: t.LoadState == "loaded" || t.LoadState == "masked",
        enabled: /^enabled/.test(t.UnitFileState ?? "") || t.ActiveState == "active",
        active: t.ActiveState == "active",
        running: s.ActiveState == "activating" || s.ActiveState == "active",
        restarts: restartsHost(s.ExecStart ?? ""),
        next: t.ActiveState == "active" && next > 0 ? next / 1000 : null,
    };
}

export async function readAutoUpdate(): Promise<AutoUpdate> {
    const [timer, service, timers] = await Promise.all([
        ["systemctl", "show", "--property=LoadState,ActiveState,UnitFileState", TIMER],
        ["systemctl", "show", "--property=ActiveState,ExecStart", SERVICE],
        ["systemctl", "list-timers", "--all", "--output=json", TIMER],
    ].map(argv => cockpit.spawn(argv, { err: "message" })));
    return parseAutoUpdate(timer, service, timers);
}

/* An image can turn the timer on from /usr, which "disable" does not change:
 * it would be back after the next boot.  Then it takes a mask.  The timer is
 * stopped first, as a masked one that runs ends up as failed.
 */
export const AUTO_OFF = `
set -eu
systemctl stop "$1"
systemctl --quiet disable "$1"
[ -z "$(systemctl show -P WantedBy "$1")" ] || systemctl --quiet mask "$1"
`;

export const NOT_WAITING = 95;

export const AUTO_ON = `
set -eu
systemctl --quiet unmask "$1"
systemctl --quiet enable --now "$1"
if ! systemctl -q is-active "$1"; then
    systemctl --quiet disable "$1"
    exit ${NOT_WAITING}
fi
`;

export async function setAutoUpdate(on: boolean): Promise<void> {
    try {
        await cockpit.spawn(["sh", "-c", on ? AUTO_ON : AUTO_OFF, "sh", TIMER], { err: "message", superuser: "require" });
    } catch (ex) {
        if ((ex as cockpit.ProcessError).exit_status == NOT_WAITING)
            throw new Error(cockpit.format(_("$0 does not start on this host, as its conditions are not met"), TIMER));
        throw ex;
    }
}
