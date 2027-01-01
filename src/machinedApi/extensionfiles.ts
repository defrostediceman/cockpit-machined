/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The files that extensions bring, and which of those in /etc are in use.
 *
 * systemd-confext mounts an overlay on /etc: the configuration extensions
 * over the /etc of the host, and over them, when it is set up that way, a
 * directory that takes the changes made on this host.  A file that was
 * changed there hides the one of the extension, and so does the mark that is
 * left of a deleted one, also when an update brings a newer file.
 *
 * The extensions are mounted where only systemd sees them, so what is in
 * them is asked of systemd-dissect.
 */

import cockpit from 'cockpit';

import { logDebug, quoteForShell } from '../shared/util';
import { type Extension, listExtensions } from './extensions';

const _ = cockpit.gettext;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
const look: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "try" };

/* Between fields.  Cockpit does not carry a NUL byte in text. */
const SEPARATOR = "\x1e";

/* How /etc is put together while configuration extensions are merged */
export interface EtcLayers {
    /* The extensions, and the first one that has a file counts */
    order: string[];
    /* Where the changes of this host are; null when there are none to look at */
    local: string | null;
    /* Can /etc be changed, and is that for longer than until the next merge? */
    writable: boolean;
    kept: boolean;
}

export const unescapeMount = (text: string) => text.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));

/* From /proc/self/mountinfo; null when nothing is merged into /etc */
export function parseLayers(mountinfo: string): EtcLayers | null {
    let layers: EtcLayers | null = null;
    for (const line of mountinfo.split("\n")) {
        const [mount, filesystem] = line.split(" - ");
        if (!filesystem || mount.split(" ")[4] != "/etc")
            continue;
        // the last one mounted there is the one that is seen
        layers = null;
        const [type, , options = ""] = filesystem.split(" ");
        if (type != "overlay")
            continue;
        const dirs = (key: string) => {
            const option = options.split(/(?<!\\),/).find(o => o.startsWith(key + "="));
            return option ? unescapeMount(option.slice(key.length + 1)).split(/(?<!\\):/) : [];
        };
        const lower = dirs("lowerdir");
        const order = lower.map(dir => dir.match(/\/confexts\/([^/]+)\/etc$/)?.[1]).filter((name): name is string => !!name);
        if (order.length == 0)
            continue;
        const upper = dirs("upperdir")[0];
        // "import" has the changes as one more layer that is only read
        const local = [upper, ...lower].find(dir => dir?.endsWith("/extensions.mutable/etc"));
        layers = {
            order,
            // merged in the initrd, where the system is below /sysroot
            local: local?.replace(/^\/sysroot\//, "/") ?? null,
            writable: !!upper,
            kept: !!upper && upper == local,
        };
    }
    return layers;
}

export const readLayers = async (): Promise<EtcLayers | null> =>
    parseLayers(await cockpit.spawn(["cat", "/proc/self/mountinfo"], look));

/* A file of an extension: its path without the first slash, and its
 * SHA-256, which is null for what is not a plain file
 */
export interface ImageFile { path: string, sum: string | null }

/* systemd writes odd bytes of a name as \xNN */
function unescapeName(name: string): string {
    if (!name.includes("\\x"))
        return name;
    const bytes = [...name.matchAll(/\\x([0-9a-f]{2})|[^\\]+|\\/gi)]
            .flatMap(([part, hex]) => hex ? [parseInt(hex, 16)] : [...new TextEncoder().encode(part)]);
    return new TextDecoder().decode(new Uint8Array(bytes));
}

const isRelease = (path: string) => /^(etc|usr\/lib)\/extension-release\.d\//.test(path);

/* The output of systemd-dissect --mtree */
export function parseMtree(output: string): ImageFile[] {
    const files: ImageFile[] = [];
    for (const line of output.split("\n")) {
        const match = line.match(/^\.\/(\S+) type=(\S+)(.*)$/);
        if (!match || match[2] == "dir")
            continue;
        const path = unescapeName(match[1]);
        if (!isRelease(path))
            files.push({ path, sum: match[3].match(/ sha256sum=([0-9a-f]{64})/)?.[1] ?? null });
    }
    return files;
}

/* Looking into an image means to mount it, so only look into what is new */
const contents = new Map<string, Promise<ImageFile[]>>();

export function readImageFiles(extension: Extension): Promise<ImageFile[]> {
    const { path } = extension;
    if (!path)
        return Promise.reject(new Error(_("The image of the extension no longer exists.")));
    const key = [extension.class, extension.target, extension.changed].join("\0");
    let files = contents.get(key);
    if (!files) {
        // the sums take long for a large image, and only those of /etc are compared
        files = extension.class == "confext"
            ? cockpit.spawn(["systemd-dissect", "--mtree", "--", path], root).then(parseMtree)
            : cockpit.spawn(["systemd-dissect", "--list", "--", path], root).then(output => output.split("\n")
                    .filter(file => file && !file.endsWith("/") && !isRelease(file))
                    .map(file => ({ path: file, sum: null })));
        contents.set(key, files);
        // what failed may work the next time
        files.catch(() => contents.delete(key));
    }
    return files;
}

/* used       the file of the extension is the one in /etc
 * changed    this host has a file of its own in its place
 * same       ... with the same content
 * deleted    it was deleted on this host, or the directory "by" that it is in
 * replaced   something else is where the file, or a directory above it, was
 * covered    the extension "by" has the file as well, and comes first
 */
export type FileState = "used" | "changed" | "same" | "deleted" | "replaced" | "covered";

export interface ShippedFile {
    path: string;
    state: FileState;
    by: string | null;
}

/* What is in the directory with the changes of this host: "d" for a
 * directory, "c" for the mark of something deleted, "f" and others
 */
export type LocalEntries = Map<string, string>;

export const isHidden = (file: ShippedFile) => file.state != "used" && file.state != "covered";
/* Can the file of the extension be brought back by removing one thing? */
export const isRestorable = (file: ShippedFile) => ["changed", "same", "deleted"].includes(file.state);

/* "present" is what /etc has, and "sums" are those of the files of this host */
export function shippedState(
    { path, sum }: ImageFile, covering: string | null, local: LocalEntries, present: Set<string>, sums: Map<string, string>
): ShippedFile {
    const name = path.replace(/^etc\//, "");
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        const type = local.get(dir);
        if (type == "c")
            return { path, state: "deleted", by: "etc/" + dir };
        if (type && type != "d")
            return { path, state: "replaced", by: "etc/" + dir };
    }
    const type = local.get(name);
    if (type == "c")
        return { path, state: "deleted", by: null };
    if (type == "d")
        return { path, state: "replaced", by: null };
    if (type)
        return { path, state: sum && sums.get(name) == sum ? "same" : "changed", by: null };
    // a directory that was deleted and made again hides all that was in it
    if (!present.has(name))
        return { path, state: "replaced", by: null };
    return covering ? { path, state: "covered", by: covering } : { path, state: "used", by: null };
}

const LOCAL = `
[ -z "$1" ] || [ ! -d "$1" ] || find "$1" -mindepth 1 -printf '%y%P\\036'
printf '\\035'
find /etc -mindepth 1 -printf '%P\\036' 2>/dev/null || true
`;

const SUMS = `
cd "$1" || exit 1
shift
for file; do
    sum=$(sha256sum < "$file") || sum=
    printf '%s\\036' "\${sum%% *}"
done
`;

/* The files of every configuration extension that is merged, by its name.
 * null for one that nobody can look into.
 */
export type Shipped = Map<string, ShippedFile[] | null>;

export async function readShipped(layers: EtcLayers, extensions: Extension[]): Promise<Shipped> {
    const images = new Map(await Promise.all(layers.order.map(async (name): Promise<[string, ImageFile[] | null]> => {
        const extension = extensions.find(e => e.class == "confext" && e.name == name && e.merged && e.path);
        try {
            return [name, extension ? await readImageFiles(extension) : null];
        } catch (ex) {
            logDebug("cannot look into", name, ex);
            return [name, null];
        }
    })));

    const [localOutput, presentOutput = ""] = (await cockpit.spawn(["sh", "-c", LOCAL, "sh", layers.local ?? ""], root)).split("\x1d");
    const local: LocalEntries = new Map(localOutput.split(SEPARATOR).filter(Boolean)
            .map(entry => [entry.slice(1), entry[0]]));
    const present = new Set(presentOutput.split(SEPARATOR));

    const compare = [...new Set([...images.values()].flatMap(files => files ?? []).map(file => file.path.replace(/^etc\//, "")))]
            .filter(name => local.get(name) == "f");
    const sums = new Map<string, string>();
    if (compare.length > 0) {
        const output = await cockpit.spawn(["sh", "-c", SUMS, "sh", layers.local!, ...compare.map(name => "./" + name)], root);
        output.split(SEPARATOR).slice(0, compare.length)
                .forEach((sum, i) => sums.set(compare[i], sum));
    }

    const first = new Map<string, string>();
    return new Map([...images].map(([name, files]) => [name, files && files.map(file => {
        const covering = first.get(file.path) ?? null;
        if (!covering)
            first.set(file.path, name);
        return shippedState(file, covering, local, present, sums);
    })]));
}

/* Where a file in /etc comes from, for the pages that change files there.
 * This asks nothing more of a host that has no configuration extensions.
 */
export interface Origin { extension: string, state: FileState }

export async function readOrigins(): Promise<Map<string, Origin>> {
    const origins = new Map<string, Origin>();
    const layers = await readLayers();
    if (!layers)
        return origins;
    for (const [extension, files] of await readShipped(layers, (await listExtensions()).extensions)) {
        for (const { path, state } of files ?? []) {
            if (state != "covered")
                origins.set("/" + path, { extension, state });
        }
    }
    return origins;
}

/* What was changed on this host, as a diff from the file of the extension */
export async function readDifference(extension: Extension, layers: EtcLayers, file: ShippedFile): Promise<string> {
    return cockpit.spawn(["sh", "-c", `
dir=$(mktemp -d /run/cockpit-machined-diff.XXXXXX) || exit 1
trap 'rm -rf "$dir"' EXIT
systemd-dissect --copy-from "$1" "/$2" "$dir/shipped" >/dev/null || exit 1
diff -u --label "$3" --label "$4" -- "$dir/shipped" "$5" > "$dir/diff"
[ $? -le 1 ] || exit 1
head -c 20000 "$dir/diff"
`, "sh", extension.path!, file.path, extension.name, _("the host"), `${layers.local}/${file.path.replace(/^etc\//, "")}`], root);
}

/* What has to go for the file of the extension to be back: the file, or the
 * mark of the directory that was deleted with it
 */
export const hiddenBy = (file: ShippedFile) => file.by ?? file.path;

/* Go back to the file of the extension.  The file of this host is kept: when
 * its directory was made anew here, that one still hides the extension's.  An
 * overlay does not notice what is done to its directories, so everything is
 * merged again, which systemd leaves out when the extensions are the same.
 * A file of that name in /root, such as from an earlier time, is kept as well.
 */
export function restoreCommand(layers: EtcLayers, file: ShippedFile): string {
    const local = quoteForShell(`${layers.local}/${hiddenBy(file).replace(/^etc\//, "")}`);
    return `sudo ${file.state == "deleted" ? `rm ${local}` : `mv --backup=numbered ${local} /root/`} && sudo systemd-confext refresh --always-refresh=yes`;
}

/* The number of files that this host has in place of those of an extension */
export const hiddenCount = (files: ShippedFile[] | null | undefined) => (files ?? []).filter(isHidden).length;
