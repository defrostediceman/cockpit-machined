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

/* Where a version is on this host */
export type Deployment = { kind: "ostree", path: string, commit: string } | { kind: "composefs", verity: string };

export interface Version {
    image: string | null,
    transport: string | null,
    version: string | null,
    // when the image was built, in ms
    built: number | null,
    digest: string | null,
    architecture: string | null,
    deployment: Deployment | null,
    pinned: boolean,
    // a restart alone does not switch to it
    downloadOnly: boolean,
}

export interface HostImage {
    booted: Version | null,
    staged: Version | null,
    rollback: Version | null,
    rollbackQueued: boolean,
    // something was put over /usr, until the next boot or, as a hotfix, until the next update
    usrOverlay: { writable: boolean, persistent: boolean } | null,
}

type Json = Record<string, unknown>;

const object = (value: unknown): Json => value && typeof value == "object" && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string | null => typeof value == "string" && value ? value : null;

function parseDeployment(entry: Json): Deployment | null {
    const { stateroot, checksum, deploySerial } = object(entry.ostree);
    if (text(stateroot) && text(checksum))
        return { kind: "ostree", path: `/ostree/deploy/${stateroot}/deploy/${checksum}.${Number(deploySerial ?? 0)}`, commit: String(checksum) };
    const verity = text(object(entry.composefs).verity);
    return verity ? { kind: "composefs", verity } : null;
}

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
        deployment: parseDeployment(object(entry)),
        pinned: object(entry).pinned === true,
        downloadOnly: object(entry).downloadOnly === true,
    };
}

export function parseStatus(json: string): HostImage {
    const status = object(object(JSON.parse(json)).status);
    const { accessMode, persistence } = object(status.usrOverlay);
    return {
        booted: parseVersion(status.booted),
        staged: parseVersion(status.staged),
        rollback: parseVersion(status.rollback),
        rollbackQueued: status.rollbackQueued === true,
        usrOverlay: status.usrOverlay ? { writable: accessMode != "readOnly", persistent: persistence == "persistent" } : null,
    };
}

/* Asked by the page, as Cockpit shows it on hosts with systemd-sysupdate as well */
export const isBootcHost = (): Promise<boolean> =>
    cockpit.spawn(["sh", "-c", "[ -x /usr/bin/bootc ] && { [ -e /run/ostree-booted ] || [ -e /sysroot/composefs ]; }"], { err: "ignore" })
            .then(() => true, () => false);

export async function readHostImage(): Promise<HostImage> {
    return parseStatus(await cockpit.spawn(["bootc", "status", "--json", "--format-version=1"],
                                           { err: "message", superuser: "require" }));
}

/* An update that failed to start, or that was rolled back, is what the
 * bootloader keeps as the previous version, and it is the newer one.
 */
const builtBefore = (a: Version | null, b: Version | null): boolean =>
    !!a?.built && !!b?.built && a.image == b.image && a.built < b.built;

export const previousIsNewer = ({ booted, rollback, rollbackQueued }: HostImage): boolean =>
    !rollbackQueued && builtBefore(booted, rollback);

/* The version that the booted one is an update of, when that is certain */
export const updatedFrom = ({ booted, rollback }: HostImage): Version | null =>
    builtBefore(rollback, booted) ? rollback : null;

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
const AUTH = `
set -- "$1"
for a in /run/ostree/auth.json /etc/ostree/auth.json /usr/lib/ostree/auth.json; do
    if [ -e "$a" ]; then set -- --authfile "$a" "$1"; break; fi
done
`;

export const CHECK = `
set -eu
f=$(mktemp)
trap 'rm -f "$f"' EXIT
${AUTH}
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

/* With OSTree, an image that was installed from the storage of podman has
 * another manifest there than in the registry, and so another digest.  Like
 * bootc, go by the digest of the configuration then, which stays the same.
 * Prints the one in the registry and then that of each commit.
 */
export const IMAGE_IDS = `
set -eu
f=$(mktemp)
trap 'rm -f "$f"' EXIT
image=$1
shift
for commit; do
    ostree --repo=/ostree/repo show --print-metadata-key=ostree.manifest "$commit" 2>/dev/null |
        sed -n 's/.*"config":{[^}]*"digest":"\\(sha256:[0-9a-f]*\\)".*/\\1/p' > "$f"
    echo "$commit $(cat "$f")"
done
set -- "$image"
${AUTH}
timeout 60 skopeo inspect --raw --config "$@" > "$f"
echo "registry sha256:$(sha256sum < "$f" | cut -d' ' -f1)"
`;

async function sameImage(image: string, versions: (Version | null)[]): Promise<Version | null> {
    const commitOf = (version: Version | null) => version?.deployment?.kind == "ostree" ? version.deployment.commit : null;
    const commits = versions.map(commitOf).filter(commit => commit !== null);
    if (commits.length == 0)
        return null;
    const output = await cockpit.spawn(["sh", "-c", IMAGE_IDS, "sh", image, ...commits], { err: "message", superuser: "require" });
    const ids = Object.fromEntries(output.split("\n").map(line => line.split(" ")));
    return versions.find(v => ids[commitOf(v) ?? ""] && ids[commitOf(v) ?? ""] == ids.registry) ?? null;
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
    const versions = [host.staged, host.booted, host.rollback];
    const found = versions.find(v => v?.digest && digests.includes(v.digest)) ?? await sameImage(prefix + image, versions);
    if (!found)
        return "available";
    return found == host.staged ? "staged" : found == host.booted ? "current" : "previous";
}

/*
 * Changing the version
 */

/* The page shows these instead of running them.  The second one also takes a rollback back. */
export const UPDATE_COMMAND = "sudo bootc upgrade";
export const ROLLBACK_COMMAND = "sudo bootc rollback";

export async function reboot(): Promise<void> {
    await cockpit.spawn(["systemctl", "reboot"], { err: "message", superuser: "require" });
}

export async function restartHost(host: HostImage): Promise<void> {
    if (host.staged?.downloadOnly)
        await cockpit.spawn(["bootc", "upgrade", "--from-downloaded"], { err: "message", superuser: "require" });
    await reboot();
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
    // its file is part of the image
    maskable: boolean,
}

/* The stock service runs "bootc upgrade --apply", which restarts the host.
 * Hosts replace that, for example to only download.
 */
export function restartsHost(execStart: string): boolean | null {
    const commands = [...execStart.matchAll(/argv\[\]=(.*?) ;/g)].map(m => m[1].split(" "));
    const isUpdate = ([program, action]: string[]) => /(^|\/)bootc$/.test(program) && ["upgrade", "update"].includes(action);
    if (commands.some(c => (isUpdate(c) && c.includes("--apply")) || c.some(word => /^(reboot|soft-reboot|kexec)$/.test(word))))
        return true;
    return commands.length > 0 && commands.every(isUpdate) ? false : null;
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
        maskable: (t.FragmentPath ?? "").startsWith("/usr/"),
    };
}

export async function readAutoUpdate(): Promise<AutoUpdate> {
    const [timer, service, timers] = await Promise.all([
        ["systemctl", "show", "--property=LoadState,ActiveState,UnitFileState,FragmentPath", TIMER],
        ["systemctl", "show", "--property=ActiveState,ExecStart", SERVICE],
        ["systemctl", "list-timers", "--all", "--output=json", TIMER],
    ].map(argv => cockpit.spawn(argv, { err: "message" })));
    return parseAutoUpdate(timer, service, timers);
}

/* An image can turn the timer on from /usr, which "disable" does not change:
 * then it takes a mask.  That does not work for a unit that is in /etc.  The
 * timer is stopped first, as a masked one that runs ends up as failed.
 */
export const autoUpdateCommand = (auto: AutoUpdate): string =>
    !auto.enabled
        ? `sudo systemctl unmask ${TIMER} && sudo systemctl enable --now ${TIMER}`
        : auto.maskable
            ? `sudo systemctl stop ${TIMER} && sudo systemctl mask ${TIMER}`
            : `sudo systemctl disable --now ${TIMER}`;
