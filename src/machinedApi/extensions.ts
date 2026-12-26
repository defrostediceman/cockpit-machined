/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The system and configuration extensions of the host: images that
 * systemd-sysext merges into /usr and /opt, and systemd-confext into /etc.
 *
 * systemd has no switch for a single extension.  It takes the first one of a
 * name that it finds, in the order of its directories, and ignores one that
 * says nothing about the system it is for.  So an empty directory of that
 * name, in a directory that comes first, turns an extension off.
 */

import cockpit from 'cockpit';

import { addressToVerify, errorMessage, logDebug } from '../shared/util';

const _ = cockpit.gettext;

export type ExtensionClass = "sysext" | "confext";
/* For how long an extension is turned off */
export type Duration = "permanent" | "boot";

/* Where systemd looks for extensions: the first one of a name counts */
const SEARCH_PATH: Record<ExtensionClass, string[]> = {
    sysext: ["/etc/extensions", "/run/extensions", "/var/lib/extensions"],
    confext: ["/run/confexts", "/var/lib/confexts", "/usr/local/lib/confexts", "/usr/lib/confexts"],
};

/* Where a mask goes.  For configuration extensions nothing that outlives a
 * boot comes before the place where they are installed.
 */
const MASK_DIR: Record<ExtensionClass, Partial<Record<Duration, string>>> = {
    sysext: { permanent: "/etc/extensions", boot: "/run/extensions" },
    confext: { boot: "/run/confexts" },
};

/* Where images are that only symlinks in the directories above point to */
const STORES = ["/var/lib/extensions.d", "/var/lib/confexts.d"];

/* The extension that this very page may have come with */
export const OWN_NAME = "cockpit-image";

export const SYSUPDATE = "/usr/lib/systemd/systemd-sysupdate";
const PULL = "/usr/lib/systemd/systemd-pull";
const LOCK = "/run/cockpit-machined-extensions.lock";

/* What the scripts exit with, for the page to say why in the language of the user */
const BUSY = 75;
const READ_ONLY = 76;
const TAKEN = 77;
const CHANGED = 78;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
const look: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "try" };

export interface Extension {
    class: ExtensionClass;
    name: string;
    /* Where systemd finds it; null for one that is merged and not there any more */
    path: string | null;
    /* Where the symlinks of `path` end */
    target: string | null;
    type: "raw" | "directory";
    size: number | null;
    /* When it was put there, in seconds since the epoch */
    changed: number;
    /* The empty directories that turn it off */
    masks: string[];
    merged: boolean;
    /* Its extension-release file; null when that could not be read */
    release: Record<string, string> | null;
}

export interface Host { os: Record<string, string>, architecture: string }

export interface ExtensionStore {
    host: Host;
    extensions: Extension[];
    /* When the extensions were merged, in seconds since the epoch; null when none are */
    since: Record<ExtensionClass, number | null>;
}

/* A set of images that systemd-sysupdate keeps up to date */
export interface Component {
    name: string;
    version: string | null;
    /* The files of that version */
    files: string[];
    /* An update that was cut short is in the way of the next one */
    partial: boolean;
}

/*
 * What is there
 */

/* Between the fields of the listing.  Cockpit does not carry a NUL byte in text. */
const SEPARATOR = "\x1e";

/* Each entry: class, path, where it ends, kind, size and time of change */
const LIST = `
scan() {
    class=$1; shift
    for d; do
        for f in "$d"/*; do
            [ -e "$f" ] || continue
            target=$(readlink -f -- "$f") || continue
            if [ -d "$f" ]; then
                case $f in
                *.raw.v) kind=raw ;;
                *) [ -n "$(ls -A -- "$f")" ] && kind=directory || kind=empty ;;
                esac
            else
                case $f in *.raw) kind=raw ;; *) continue ;; esac
            fi
            size=$(stat -L -c %s -- "$f") && changed=$(stat -c %.3Z -- "$f" "$target" | sort -n | tail -n 1) || continue
            printf '%s\\036' "$class" "$f" "$target" "$kind" "$size" "$changed"
        done
    done
}
printf '%s\\036' "$(uname -m)" "$(cat /etc/os-release)" \
    "$(systemd-sysext status --json=short)" "$(systemd-confext status --json=short)" \
    "$(stat -c %.3Y /usr/.systemd-sysext /opt/.systemd-sysext 2>/dev/null)" "$(stat -c %.3Y /etc/.systemd-confext 2>/dev/null)"
scan sysext ${SEARCH_PATH.sysext.join(" ")}
scan confext ${SEARCH_PATH.confext.join(" ")}
`;

/* The lines of an os-release or extension-release file */
export function parseRelease(text: string): Record<string, string> {
    const release: Record<string, string> = {};
    for (const line of text.split("\n")) {
        const match = line.match(/^\s*([A-Z0-9_]+)=(.*?)\s*$/);
        if (!match)
            continue;
        const quoted = match[2].match(/^(["'])(.*)\1$/);
        release[match[1]] = quoted ? quoted[2].replace(/\\(["$`\\])/g, "$1") : match[2];
    }
    return release;
}

/* The names that systemd has for what uname calls the machine, as far as they differ */
const ARCHITECTURES: Record<string, string> = {
    x86_64: "x86-64", i686: "x86", i386: "x86", aarch64: "arm64", armv7l: "arm", ppc64le: "ppc64-le",
};

const nameOf = (path: string) => path.replace(/^.*\//, "").replace(/(\.raw)?(\.v)?$/, "");
const dirOf = (path: string) => path.replace(/\/[^/]*$/, "");

interface Status { names: string[], since: number | null }

/* "marks" are when the directories were made that systemd leaves at each
 * merge.  With a writable layer the time that systemd tells is when
 * something was last added to that layer, and not when it was merged.
 */
function parseStatus(json: string, marks: string): Status {
    const names = new Set<string>();
    let since: number | null = null;
    for (const { extensions, since: merged } of JSON.parse(json) as { extensions: unknown, since: number | null }[]) {
        if (Array.isArray(extensions))
            extensions.forEach(name => names.add(String(name)));
        if (merged)
            since = Math.max(since ?? 0, merged / 1e6);
    }
    const merges = marks.split("\n").filter(Boolean)
            .map(Number);
    return { names: [...names], since: since !== null && merges.length > 0 ? Math.max(...merges) : since };
}

export function parseListing(text: string): ExtensionStore {
    const [machine, os, sysext, confext, sysextMarks, confextMarks, ...fields] = text.split(SEPARATOR);
    const status = { sysext: parseStatus(sysext, sysextMarks), confext: parseStatus(confext, confextMarks) };
    const found = new Map<string, Extension>();
    const masks = new Map<string, string[]>();

    // in the order of the directories, so the first one of a name is the one that counts
    for (let i = 0; i + 6 <= fields.length; i += 6) {
        const [cls, path, target, kind, size, changed] = fields.slice(i, i + 6);
        const extensionClass = cls as ExtensionClass;
        const name = nameOf(path);
        const key = `${cls}/${name}`;
        if (found.has(key))
            continue;
        if (kind == "empty") {
            masks.set(key, [...masks.get(key) ?? [], path]);
            continue;
        }
        found.set(key, {
            class: extensionClass,
            name,
            path,
            target,
            type: kind == "raw" ? "raw" : "directory",
            size: kind == "raw" && !path.endsWith(".v") ? Number(size) : null,
            changed: Number(changed),
            masks: masks.get(key) ?? [],
            merged: status[extensionClass].names.includes(name),
            release: null,
        });
    }

    for (const extensionClass of ["sysext", "confext"] as const) {
        for (const name of status[extensionClass].names) {
            if (!found.has(`${extensionClass}/${name}`)) {
                found.set(`${extensionClass}/${name}`, {
                    class: extensionClass, name, path: null, target: null, type: "raw", size: null, changed: 0, masks: [], merged: true, release: null,
                });
            }
        }
    }

    return {
        host: { os: parseRelease(os), architecture: ARCHITECTURES[machine] ?? machine },
        extensions: [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || b.class.localeCompare(a.class)),
        since: { sysext: status.sysext.since, confext: status.confext.since },
    };
}

/* Reading an image means to mount it, so only look into what is new */
const releases = new Map<string, Record<string, string>>();

async function readRelease(extension: Extension): Promise<Record<string, string> | null> {
    if (!extension.path || !extension.target)
        return null;
    const key = [extension.class, extension.target, extension.changed].join("\0");
    const known = releases.get(key);
    if (known)
        return known;
    try {
        let release: Record<string, string>;
        if (extension.type == "directory") {
            const dir = extension.class == "sysext" ? "usr/lib/extension-release.d" : "etc/extension-release.d";
            release = parseRelease(await cockpit.spawn(["cat", "--", `${extension.target}/${dir}/extension-release.${extension.name}`], look));
        } else {
            const info = JSON.parse(await cockpit.spawn(["systemd-dissect", "--json=short", "--", extension.path], root));
            const lines: string[] | undefined = extension.class == "sysext" ? info.sysextRelease : info.confextRelease;
            release = parseRelease((lines ?? []).join("\n"));
        }
        releases.set(key, release);
        return release;
    } catch (ex) {
        logDebug("cannot read the release file of", extension.path, ex);
        return null;
    }
}

/* What is there, without a look into the images */
export const listExtensions = async (): Promise<ExtensionStore> =>
    parseListing(await cockpit.spawn(["sh", "-c", LIST], look));

export async function readExtensions(): Promise<ExtensionStore> {
    const store = await listExtensions();
    await Promise.all(store.extensions.map(async extension => { extension.release = await readRelease(extension) }));
    return store;
}

/* Why systemd does not merge an extension on this host; null when it does,
 * and when nobody could look.  These are the rules of systemd itself.
 */
export function mismatch(extension: Extension, host: Host): string | null {
    const { release } = extension;
    if (!release)
        return null;
    const prefix = extension.class == "sysext" ? "SYSEXT" : "CONFEXT";
    if (Object.keys(release).length == 0)
        return _("It does not specify which system it is for");
    const scope = release[`${prefix}_SCOPE`];
    if (scope && !scope.split(/\s+/).includes("system"))
        return _("It is not meant for a running system");
    if (release.ARCHITECTURE && release.ARCHITECTURE != "_any" && release.ARCHITECTURE != host.architecture)
        return cockpit.format(_("It is for $0, and this host is $1"), release.ARCHITECTURE, host.architecture);
    if (!release.ID)
        return _("It does not specify which system it is for");
    if (release.ID == "_any")
        return null;
    const { ID = "linux", ID_LIKE = "", VERSION_ID = "" } = host.os;
    const level = host.os[`${prefix}_LEVEL`];
    if (release.ID != ID && !ID_LIKE.split(/\s+/).includes(release.ID))
        return cockpit.format(_("It is for $0, and this host is $1"), release.ID, ID);
    if (!VERSION_ID && !level)
        return null;
    if (level && release[`${prefix}_LEVEL`]) {
        return release[`${prefix}_LEVEL`] == level
            ? null
            : cockpit.format(_("It is for level $0 of $1, and this host has level $2"), release[`${prefix}_LEVEL`], ID, level);
    }
    if (VERSION_ID && release.VERSION_ID != VERSION_ID) {
        return release.VERSION_ID
            ? cockpit.format(_("It is for $0 $1, and this host is $2 $3"), release.ID, release.VERSION_ID, ID, VERSION_ID)
            : _("It does not specify which version of the system it is for");
    }
    return null;
}

/* Does a refresh change anything?  Not known of an extension that nobody could look into. */
export function isPending(extension: Extension, store: ExtensionStore): boolean {
    if (!extension.path)
        return true;
    if (extension.masks.length > 0)
        return extension.merged;
    if (extension.merged)
        return extension.changed > (store.since[extension.class] ?? 0);
    return !!extension.release && !mismatch(extension, store.host);
}

/* The version in the name of the file, such as NAME-1.2-fc45.raw */
export function versionOf(extension: Extension): string | null {
    if (extension.release?.IMAGE_VERSION)
        return extension.release.IMAGE_VERSION;
    const file = (extension.target ?? "").replace(/^.*\//, "").replace(/\.raw$/, "");
    return file.startsWith(extension.name) && /^[-_]./.test(file.slice(extension.name.length))
        ? file.slice(extension.name.length + 1)
        : null;
}

/*
 * What can be done
 */

const order = (extensionClass: ExtensionClass, path: string) => SEARCH_PATH[extensionClass].indexOf(dirOf(path));

/* For how long an extension can be turned off: a mask has to come before it */
export function maskDurations(extension: Extension): Duration[] {
    const { path } = extension;
    if (!path)
        return [];
    return (["permanent", "boot"] as const).filter(duration => {
        const dir = MASK_DIR[extension.class][duration];
        return !!dir && SEARCH_PATH[extension.class].indexOf(dir) < order(extension.class, path);
    });
}

/* Which files go away with an extension: its own, and the image that only a
 * symlink of it points to.  None when it is part of the system.
 */
export function filesOf(extension: Extension): string[] {
    const { path, target } = extension;
    if (!path || !target || path.startsWith("/usr/"))
        return [];
    const ours = [...STORES, ...SEARCH_PATH[extension.class].filter(dir => !dir.startsWith("/usr/"))];
    return path != target && ours.includes(dirOf(target)) ? [path, target] : [path];
}

/* A change goes on when the page is closed in the middle of it, and there
 * is one at a time.  These run in the session of the user and not as a unit:
 * as one, SELinux keeps systemd-pull from the keyring and the images.
 */
const CHANGE = `
trap '' HUP TERM PIPE
exec 9>${LOCK}
flock -n 9 || exit ${BUSY}
set -e
`;

const refreshCommand = (extensionClass: ExtensionClass) => `systemd-${extensionClass} refresh`;

/* systemd-pull and systemd-sysupdate tell all that they do, and at the end why they failed */
const lastLines = (output: string): string =>
    output.split("\n").map(line => line.trim())
            .filter(line => line && line != "Exiting.")
            .slice(-2)
            .join("\n");

/* "reasons" are for what a script exits with on its own account */
export async function change(script: string, args: string[] = [], reasons: Record<number, string> = {}): Promise<void> {
    try {
        await cockpit.spawn(["sh", "-c", CHANGE + script, "sh", ...args], root);
    } catch (ex) {
        const status = (ex as cockpit.ProcessError).exit_status;
        if (status !== null && reasons[status])
            throw new Error(reasons[status]);
        if (status == BUSY)
            throw new Error(_("Another change to the extensions of this host is still running"));
        if (status == READ_ONLY)
            throw new Error(_("/etc is read-only while configuration extensions are merged. Turn the extension off until the next boot instead."));
        if (status == TAKEN)
            throw new Error(_("An extension with this name already exists"));
        if (status == CHANGED)
            throw new Error(_("The extension has changed in the meantime"));
        throw new Error(lastLines(errorMessage(ex)));
    }
}

export const refreshExtensions = (extensionClass: ExtensionClass): Promise<void> =>
    change(refreshCommand(extensionClass));

/* An extension that cannot be merged or unmerged is left as it was */
export async function turnOff(extension: Extension, duration: Duration): Promise<void> {
    const dir = MASK_DIR[extension.class][duration];
    if (!dir || !maskDurations(extension).includes(duration))
        throw new Error(_("This extension cannot be turned off"));
    const refresh = refreshCommand(extension.class);
    await change(`
mkdir -p "$1" 2>/dev/null || exit ${READ_ONLY}
[ -w "$1" ] || exit ${READ_ONLY}
[ ! -e "$1/$2" ] || exit ${CHANGED}
mkdir -- "$1/$2"
${refresh} || { status=$?; rmdir -- "$1/$2"; ${refresh} >/dev/null 2>&1 || true; exit $status; }
`, [dir, extension.name]);
}

export async function turnOn(extension: Extension): Promise<void> {
    const refresh = refreshCommand(extension.class);
    await change(`
for mask; do
    [ -w "\${mask%/*}" ] || exit ${READ_ONLY}
    [ ! -d "$mask" ] || rmdir -- "$mask"
done
${refresh} || { status=$?; mkdir -- "$@"; ${refresh} >/dev/null 2>&1 || true; exit $status; }
`, extension.masks);
}

export async function removeExtension(extension: Extension): Promise<void> {
    const files = filesOf(extension);
    if (files.length == 0)
        throw new Error(_("This extension is part of the system"));
    await change(`
path=$1 target=$2 masks=$3
shift 3
[ "$(readlink -f -- "$path")" = "$target" ] || exit ${CHANGED}
while [ "$masks" -gt 0 ]; do rmdir -- "$1"; shift; masks=$((masks - 1)); done
rm -rf -- "$@"
${refreshCommand(extension.class)}
`, [extension.path!, extension.target!, String(extension.masks.length), ...extension.masks, ...files]);
}

export type Verification = "signature" | "checksum";

/* systemd takes names like those of files; the rest would only be trouble */
export const validExtensionName = (name: string): boolean => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(name) && name.length <= 128;
export const validExtensionUrl = (url: string): boolean => /^https?:\/\/[^\s/]+\/\S+$/.test(url);

/* What to call the image at an address: without its version, the Fedora
 * release that it is for and the ending
 */
export const extensionNameFor = (url: string): string =>
    url.replace(/[?#].*$/, "").replace(/^.*\//, "")
            .replace(/\.raw(\.(xz|gz|bz2|zst))?$/, "")
            .replace(/[-_]v?\d+(\.\d+)*([-_.].*)?$/, "");

export async function downloadExtension(
    url: string, name: string, extensionClass: ExtensionClass, verify: Verification
): Promise<void> {
    if (!validExtensionUrl(url) || !validExtensionName(name))
        throw new Error(_("An extension cannot be downloaded from this address"));
    const dir = extensionClass == "sysext" ? "/var/lib/extensions" : "/var/lib/confexts";
    await change(`
name=$1 class=$2 verify=$3 url=$4 dir=$5
for f in "$dir/$name" "$dir/$name.raw" "$dir/$name.raw.v"; do
    if [ -e "$f" ] || [ -L "$f" ]; then exit ${TAKEN}; fi
done
mkdir -p -- "$dir"
${PULL} raw --class="$class" --verify="$verify" --keep-download=no "$url" "$name"
systemd-"$class" refresh
`, [name, extensionClass, verify, addressToVerify(url, verify), dir]);
}

/*
 * Updates
 */

/* Without a component this is about the system itself */
export async function sysupdate<T>(component: string | null, ...args: string[]): Promise<T> {
    return JSON.parse(await cockpit.spawn([SYSUPDATE, ...component ? ["-C", component] : [], ...args, "--json=short"], look));
}

/* The components that keep one of these extensions up to date.  This asks
 * the host alone and not the servers that the updates come from.
 */
export async function readComponents(extensions: Extension[]): Promise<Component[]> {
    let names: string[];
    try {
        names = (await sysupdate<{ components: string[] }>(null, "components")).components;
    } catch (ex) {
        logDebug("cannot list the components of systemd-sysupdate", ex);
        return [];
    }
    const targets = new Set(extensions.map(e => e.target));
    const components = await Promise.all(names.map(async (name): Promise<Component | null> => {
        try {
            // the newest first
            const { all } = await sysupdate<{ all: string[] }>(name, "list", "--offline");
            const versions = await Promise.all(all.map(async version => ({
                version, ...await sysupdate<{ partial: boolean, contents: { path: string }[] }>(name, "list", version, "--offline")
            })));
            const current = versions.find(v => !v.partial);
            return current
                ? { name, version: current.version, files: current.contents.map(c => c.path), partial: versions.some(v => v.partial) }
                : null;
        } catch (ex) {
            logDebug("cannot read the component", name, ex);
            return null;
        }
    }));
    return components.filter((c): c is Component => !!c && c.files.some(file => targets.has(file)));
}

export const componentOf = (extension: Extension, components: Component[]): Component | undefined =>
    components.find(c => extension.target !== null && c.files.includes(extension.target));

/* The version to update to, or null when this is the latest */
export async function checkNew(component: string | null): Promise<string | null> {
    // it exits with 1 when there is nothing new, and says so all the same
    const output = await cockpit.spawn(
        ["sh", "-c", `out=$(${SYSUPDATE} "$@" check-new --json=short) || [ -n "$out" ] || exit 1; printf '%s' "$out"`, "sh",
            ...component ? ["-C", component] : []], look);
    return (JSON.parse(output) as { available: string | null }).available;
}

export const checkForUpdate = (component: Component): Promise<string | null> => checkNew(component.name);

/* Merge what is there even when the download fails: an image of before may wait for it */
export async function updateComponent(component: Component, classes: ExtensionClass[]): Promise<void> {
    await change(`
status=0
{ [ "$2" = false ] || ${SYSUPDATE} -C "$1" vacuum; } && ${SYSUPDATE} -C "$1" update || status=$?
shift 2
for class; do systemd-"$class" refresh || status=$?; done
exit $status
`, [component.name, String(component.partial), ...classes]);
}
