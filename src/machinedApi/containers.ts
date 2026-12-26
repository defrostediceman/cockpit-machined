/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Containers of systemd-nspawn, in the way that cockpit-podman shows those
 * of Podman: images that are downloaded once, and containers that are made
 * from them.
 *
 * systemd has no such split, an image in /var/lib/machines is run as it is.
 * A container here is an image with a settings file of ours in
 * /etc/systemd/nspawn; everything else is an image to make containers from.
 * A container of an OCI image shares the layers of the image and has a
 * writable layer of its own; other images are copied.
 */

import cockpit from 'cockpit';

import type { Machine } from '../types';
import { addressToVerify, errorName, logDebug } from '../helpers';
import { call, machined } from './client';
import { PREVIOUS, runContainerUpdate } from './containerupdates';
import { listBridges, machineStart, machineTerminate, setAutostart, validBridgeName as validBridge } from './engine';
import { forceStopUnit, stopUnit } from './guestunits';

const _ = cockpit.gettext;

const MANAGER_PATH = "/org/freedesktop/machine1";
const MANAGER = "org.freedesktop.machine1.Manager";

const IMAGES = "/var/lib/machines";
const SETTINGS = "/etc/systemd/nspawn";
const IMAGE_MARK = "# cockpit-machined-image=";
/* Where an image came from, one file for each, so that it can be pulled again */
const SOURCES = "/var/lib/cockpit-machined/images";
/* Held by a download from its start to its end, and by whoever removes layers */
const LOCK = IMAGES + "/.cockpit-machined.lock";
/* A lock for each name of a container that is being made */
const CREATING = "/var/lib/cockpit-machined/creating";
/* What a script exits with when what it is to act on is not as it was */
const REFUSED = 75;
/* What the scripts that make and rename containers exit with, for the page
 * to say why in the language of the user: a name that is taken, a copy of
 * that name that machined is still making, settings of that name that are
 * there already, and an image that is not a directory.
 */
const TAKEN = 76;
const COPYING = 77;
const SETTINGS_TAKEN = 78;
const NOT_DIRECTORY = 79;
/* ... and settings that this page did not write */
const NOT_OURS = 80;
const CLONE_TIMEOUT = 30 * 60 * 1000;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };

export const containerUnit = (name: string) => `systemd-nspawn@${name}.service`;
const dropinDir = (name: string) => `/etc/systemd/system/${containerUnit(name)}.d`;
const DROPIN = "/50-cockpit.conf";

export type RestartPolicy = "no" | "on-failure" | "always";
export type ContainerNetwork = "host" | "veth";

export interface Volume { hostPath: string, containerPath: string, readOnly: boolean }
export interface PublishedPort { protocol: "tcp" | "udp", hostPort: string, containerPort: string }

export interface ContainerSettings {
    /* The image it was made from; null when we do not know */
    image: string | null;
    /* Empty to boot the init system of the image */
    command: string[];
    env: string[];
    volumes: Volume[];
    ports: PublishedPort[];
    network: ContainerNetwork;
    /* The bridge of the host that the link is a port of; null for a link to the host alone */
    bridge: string | null;
    /* Bytes */
    memoryMax: number | null;
    cpuWeight: number | null;
    restart: RestartPolicy;
    /* Lines of [Exec] that we carry along without understanding them */
    extra: string[];
}

export { listBridges };

/* The host's end of a private network gets its address, its DHCP server and
 * its NAT from systemd-networkd.  Without it a container is left to itself.
 */
export const networkdActive = (): Promise<boolean> =>
    cockpit.spawn(["systemctl", "is-active", "--quiet", "systemd-networkd.service"], { err: "ignore" })
            .then(() => true, () => false);

export const defaultSettings = (): ContainerSettings => ({
    image: null,
    command: [],
    env: [],
    volumes: [],
    ports: [],
    network: "veth",
    bridge: null,
    memoryMax: null,
    cpuWeight: null,
    restart: "no",
    extra: [],
});

/*
 * What may be written
 */

/* Names of containers and of images that are made here */
const validName = (name: string) => /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(name) && name.length <= 64;

/* systemd ends a line at a line feed, a carriage return and a NUL byte.
 * None of the other control characters has a place in a settings file
 * either, but for the tab, which is white space.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

const MAX_PORT = 65535;

export const validPort = (value: unknown): boolean =>
    /^\d+$/.test(String(value ?? "")) && Number(value) >= 1 && Number(value) <= MAX_PORT;

/* Colons separate the parts of a bind mount in a settings file, and a
 * backslash would keep one from doing so.
 */
export const validPath = (value: unknown): boolean =>
    typeof value == "string" && value.startsWith("/") && !/[:\\\s]/.test(value) && !CONTROL.test(value);

export const validEnvName = (name: unknown): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name ?? ""));

const validEnv = (entry: string) => validEnvName(entry.split("=")[0]) && entry.includes("=") && !CONTROL.test(entry);

/* The settings of [Exec] that are taken over from an image, and what their
 * values have to look like for that.  The file that comes with an image is
 * not trusted by systemd-nspawn, and ours in /etc is: anything that gives a
 * container more than it has by default must not get from the one into the
 * other, and neither must anything that systemd would read as a line of its
 * own.
 */
const CARRIED = new Map<string, RegExp>([
    // TERM, SIGRTMIN+3, 15
    ["KillSignal", /^[A-Z0-9+]{1,16}$/],
    // printable, and no backslash, which carries a line on at its end
    ["WorkingDirectory", /^\/[\x20-\x5b\x5d-\x7e]{0,255}$/],
    // a name or a number
    ["User", /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/],
]);

function carried(line: string): boolean {
    const eq = line.indexOf("=");
    return eq > 0 && !!CARRIED.get(line.slice(0, eq))?.test(line.slice(eq + 1));
}

/* Why these settings cannot be written, or null when they can.  All of it
 * ends up in files that systemd trusts.
 */
export function settingsProblem(settings: ContainerSettings): string | null {
    if (settings.image !== null && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(settings.image))
        return _("This is not a valid image name");
    if (settings.command.some(word => CONTROL.test(word)))
        return _("The command has a control character in it");
    if (!settings.env.every(entry => validEnvName(entry.split("=")[0]) && entry.includes("=")))
        return _("Key must be a variable name");
    if (settings.env.some(entry => CONTROL.test(entry)))
        return _("An environment variable has a control character in it");
    if (!settings.extra.every(carried))
        return _("The settings of the image cannot be taken over");
    if (!settings.volumes.every(v => validPath(v.hostPath) && validPath(v.containerPath)))
        return _("An absolute path without colons, backslashes and spaces");
    if (!settings.ports.every(p => (p.protocol == "tcp" || p.protocol == "udp") && validPort(p.hostPort) && validPort(p.containerPort)))
        return _("1 to 65535");
    if (settings.network != "host" && settings.network != "veth")
        return _("This is not a valid network type");
    if (settings.bridge !== null && !validBridge(settings.bridge))
        return _("This is not a valid bridge name");
    if (settings.memoryMax !== null && !(Number.isSafeInteger(settings.memoryMax) && settings.memoryMax >= 0))
        return _("The memory limit has to be a whole number of bytes");
    if (settings.cpuWeight !== null && !(Number.isSafeInteger(settings.cpuWeight) && settings.cpuWeight >= 1 && settings.cpuWeight <= 10000))
        return _("The CPU weight has to be from 1 to 10000");
    if (!["no", "on-failure", "always"].includes(settings.restart))
        return _("This is not a valid restart policy");
    return null;
}

/*
 * The syntax of systemd's configuration files
 */

const isSpace = (c: string) => c == " " || c == "\t" || c == "\n" || c == "\r";
const strip = (text: string) => text.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "");

/* Split a value into words, as systemd does for these settings: white space
 * separates, and single and double quotes group.  A backslash is nothing
 * special, there are no escapes.
 */
export function splitWords(value: string): string[] {
    const words: string[] = [];
    let word: string | null = null;
    let quote: string | null = null;

    for (const c of value) {
        if (quote) {
            if (c == quote)
                quote = null;
            else
                word += c;
        } else if (c == '"' || c == "'") {
            quote = c;
            word = word ?? "";
        } else if (isSpace(c)) {
            if (word !== null)
                words.push(word);
            word = null;
        } else {
            word = (word ?? "") + c;
        }
    }
    if (word !== null)
        words.push(word);
    return words;
}

/* A double quote inside double quotes cannot be escaped, so it gets single
 * quotes of its own, right next to the rest.  A line break cannot be
 * written at all.
 */
export function quoteWord(word: string): string {
    if (/^[A-Za-z0-9_/.:=,@%+-]+$/.test(word))
        return word;
    const line = word.replace(/[\r\n]+/g, " ");
    if (!line.includes('"'))
        return '"' + line + '"';
    if (!line.includes("'"))
        return "'" + line + "'";
    return '"' + line.replace(/"/g, '"\'"\'"') + '"';
}

export const quoteWords = (words: string[]) => words.map(quoteWord).join(" ");

/* The lines of a file as systemd reads them.  A line ends at a line feed, a
 * carriage return and a NUL byte, comments are left out, and a line that
 * ends in a backslash carries on with the next one.
 */
export function iniLines(text: string): string[] {
    const lines: string[] = [];
    let carry: string | null = null;

    // eslint-disable-next-line no-control-regex
    for (const raw of text.split(/[\n\r\x00]/)) {
        const line = raw.replace(/^[ \t]+/, "");
        if (line.startsWith("#") || line.startsWith(";"))
            continue;
        const whole: string = (carry ?? "") + line;
        carry = null;
        // a backslash before the last one takes its meaning away
        if ((whole.match(/\\+$/)?.[0].length ?? 0) % 2 == 1)
            carry = whole.slice(0, -1) + " ";
        else
            lines.push(whole);
    }
    if (carry !== null)
        lines.push(carry);
    return lines;
}

type Section = [key: string, value: string][];

export function parseIni(text: string): Record<string, Section> {
    // without a prototype: a section can have any name, also "constructor"
    const sections: Record<string, Section> = Object.create(null);
    let current: Section | null = null;

    for (const raw of iniLines(text)) {
        const line = strip(raw);
        if (!line)
            continue;
        const header = line.match(/^\[(.+)\]$/);
        if (header) {
            current = sections[header[1]] ??= [];
            continue;
        }
        const eq = line.indexOf("=");
        if (current && eq > 0)
            current.push([strip(line.slice(0, eq)), strip(line.slice(eq + 1))]);
    }
    return sections;
}

const isTrue = (value: string) => ["1", "yes", "true", "on"].includes(value.toLowerCase());

/* What a .nspawn file says, as far as this page has a field for it */
export function parseSettings(text: string): ContainerSettings {
    const settings = defaultSettings();
    const ini = parseIni(text);
    let boot = true;

    // eslint-disable-next-line no-control-regex
    const mark = text.split(/[\n\r\x00]/).find(l => l.startsWith(IMAGE_MARK));
    if (mark)
        settings.image = mark.slice(IMAGE_MARK.length).trim() || null;

    for (const [key, value] of ini.Exec ?? []) {
        if (key == "Boot")
            boot = isTrue(value);
        else if (key == "Parameters")
            settings.command = splitWords(value);
        else if (key == "Environment")
            settings.env.push(...splitWords(value).filter(validEnv));
        else if (carried(`${key}=${value}`))
            settings.extra.push(`${key}=${value}`);
    }
    // an init system has no command worth showing
    if (boot)
        settings.command = [];

    for (const [key, value] of ini.Files ?? []) {
        if (key == "Bind" || key == "BindReadOnly") {
            const [hostPath, containerPath] = value.split(":");
            settings.volumes.push({ hostPath, containerPath: containerPath || hostPath, readOnly: key == "BindReadOnly" });
        }
    }

    for (const [key, value] of ini.Network ?? []) {
        if (key == "Private" && !isTrue(value))
            settings.network = "host";
        else if (key == "Bridge")
            settings.bridge = value;
        else if (key == "Port") {
            const parts = value.split(":");
            const protocol = parts[0] == "udp" ? "udp" : "tcp";
            if (parts[0] == "tcp" || parts[0] == "udp")
                parts.shift();
            settings.ports.push({ protocol, hostPort: parts[0], containerPort: parts[1] || parts[0] });
        }
    }

    return settings;
}

/* The [Service] part of our drop-in for the unit of a container */
export function parseDropin(text: string, settings: ContainerSettings) {
    for (const [key, value] of parseIni(text).Service ?? []) {
        if (key == "MemoryMax" && /^\d+$/.test(value))
            settings.memoryMax = Number(value);
        else if (key == "CPUWeight" && /^\d+$/.test(value))
            settings.cpuWeight = Number(value);
        else if (key == "Restart" && (value == "on-failure" || value == "always"))
            settings.restart = value;
    }
}

/* Everything that Linux has for root to be allowed, and what of it Docker
 * and Podman leave to a container.
 */
const CAPABILITIES = [
    "CHOWN", "DAC_OVERRIDE", "DAC_READ_SEARCH", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID", "SETPCAP",
    "LINUX_IMMUTABLE", "NET_BIND_SERVICE", "NET_BROADCAST", "NET_ADMIN", "NET_RAW", "IPC_LOCK", "IPC_OWNER",
    "SYS_MODULE", "SYS_RAWIO", "SYS_CHROOT", "SYS_PTRACE", "SYS_PACCT", "SYS_ADMIN", "SYS_BOOT", "SYS_NICE",
    "SYS_RESOURCE", "SYS_TIME", "SYS_TTY_CONFIG", "MKNOD", "LEASE", "AUDIT_WRITE", "AUDIT_CONTROL", "SETFCAP",
    "MAC_OVERRIDE", "MAC_ADMIN", "SYSLOG", "WAKE_ALARM", "BLOCK_SUSPEND", "AUDIT_READ", "PERFMON", "BPF",
    "CHECKPOINT_RESTORE",
];
const KEPT_CAPABILITIES = [
    "CHOWN", "DAC_OVERRIDE", "FSETID", "FOWNER", "SETGID", "SETUID", "SETFCAP", "SETPCAP", "NET_BIND_SERVICE",
    "NET_RAW", "SYS_CHROOT", "KILL", "MKNOD", "AUDIT_WRITE",
];

/* Throws when something in the settings must not get into the file */
export function formatSettings(settings: ContainerSettings, layered: boolean): string {
    const problem = settingsProblem(settings);
    if (problem)
        throw new Error(problem);

    const boot = settings.command.length == 0;
    const lines = [
        "# Written by cockpit-machined",
        IMAGE_MARK + (settings.image ?? ""),
        "",
        "[Exec]",
        "Boot=" + (boot ? "yes" : "no"),
    ];
    // Layers can only be put together with the user namespaces of
    // systemd-nsresourced, or with none.  Fedora's SELinux policy keeps
    // systemd-mountfsd, which the first needs, out of /var/lib/machines.
    if (layered) {
        lines.push("PrivateUsers=no");
        // Root in the container is root of the host then.  A program gets no
        // more of that than Docker and Podman would give it; an init system
        // needs what systemd-nspawn leaves it.
        if (!boot) {
            lines.push("NoNewPrivileges=yes",
                       "DropCapability=" + CAPABILITIES.filter(c => !KEPT_CAPABILITIES.includes(c))
                               .map(c => "CAP_" + c)
                               .join(" "));
        }
    }
    lines.push(...settings.extra.filter(l => !boot || !l.startsWith("KillSignal=")));
    // without a signal systemd-nspawn kills the program at once, also when the host shuts down
    if (!boot && !settings.extra.some(l => l.startsWith("KillSignal=")))
        lines.push("KillSignal=SIGTERM");
    lines.push(...settings.env.map(e => "Environment=" + quoteWord(e)));
    if (!boot)
        lines.push("Parameters=" + quoteWords(settings.command));

    if (settings.volumes.length > 0) {
        lines.push("", "[Files]");
        // In a user namespace the files of the host would belong to nobody,
        // unless the mount maps the users of the container to those of the host
        const options = layered ? "" : ":idmap";
        for (const v of settings.volumes)
            lines.push(`${v.readOnly ? "BindReadOnly" : "Bind"}=${v.hostPath}:${v.containerPath}${options}`);
    }

    lines.push("", "[Network]");
    if (settings.network == "host") {
        lines.push("Private=no", "VirtualEthernet=no");
    } else {
        lines.push(settings.bridge ? "Bridge=" + settings.bridge : "VirtualEthernet=yes");
        for (const p of settings.ports)
            lines.push(`Port=${p.protocol}:${p.hostPort}:${p.containerPort}`);
    }

    // whatever got past the checks above
    if (lines.some(line => CONTROL.test(line)))
        throw new Error(_("The settings have a control character in them"));

    return lines.join("\n") + "\n";
}

export function formatDropin(settings: ContainerSettings): string {
    const lines = ["# Written by cockpit-machined", "[Service]"];
    if (settings.memoryMax)
        lines.push("MemoryMax=" + settings.memoryMax);
    if (settings.cpuWeight)
        lines.push("CPUWeight=" + settings.cpuWeight);
    if (settings.restart != "no")
        lines.push("Restart=" + settings.restart);
    // A program that runs as the first process of a container only stops
    // for signals that it handles.  Wait as long as Podman does.
    if (settings.command.length > 0)
        lines.push("TimeoutStopSec=10s");
    return lines.join("\n") + "\n";
}

/*
 * Reading
 */

export type ImageVerification = "signature" | "checksum" | "no";
export interface ImageSource { source: string, verify: ImageVerification }

export interface ContainerStore {
    /* Do we get to see the files at all?  Without them nobody can tell the
     * containers of the system from its images.
     */
    readable: boolean;
    /* Our settings, by the name of the container */
    containers: Record<string, ContainerSettings>;
    /* The settings that came with an image, by the name of the image */
    imageDefaults: Record<string, ContainerSettings>;
    /* Where the images that this page downloaded came from */
    sources: Record<string, ImageSource>;
    /* The containers whose last run failed */
    failed: string[];
    /* The containers whose image has other layers now, as it was pulled again */
    outdated: string[];
    /* The containers whose version from before the last update is kept */
    previous: string[];
}

/* The names in here come from files: no name gets to be a property that
 * every object has.
 */
export const emptyStore = (): ContainerStore => ({
    readable: false,
    containers: Object.create(null),
    imageDefaults: Object.create(null),
    sources: Object.create(null),
    failed: [],
    outdated: [],
    previous: [],
});

/* One line for each file: what it is, and its content in base64, so that
 * nothing in a file can pass for the start of another one.
 */
const LIST_SCRIPT = `
command -v base64 >/dev/null || exit 1
emit() { tighten "$1" "$2"; printf '%s ' "$1"; head -c 262144 "$2" | base64 -w0; echo; }
# earlier builds left the files of the page readable by everybody
tighten() {
    [ "$(head -n 1 "$2")" = "# Written by cockpit-machined" ] || [ "\${1%%/*}" = source ] || return 0
    chmod go= -- "$2" 2>/dev/null || true
}
[ ! -d ${SOURCES} ] || chmod 0700 ${SOURCES} 2>/dev/null || true
plain() { [ -f "$1" ] && [ ! -L "$1" ] && case "$2" in ""|*[!A-Za-z0-9_.-]*) false;; esac; }
cd ${SETTINGS} 2>/dev/null && for f in *.nspawn; do n=\${f%.nspawn}; plain "$f" "$n" && emit "container/$n" "$f"; done
cd ${IMAGES} 2>/dev/null && for f in *.nspawn; do n=\${f%.nspawn}; plain "$f" "$n" && emit "image/$n" "$f"; done
for f in /etc/systemd/system/systemd-nspawn@*.service.d${DROPIN}; do
    n=\${f#/etc/systemd/system/systemd-nspawn@}
    n=\${n%.service.d${DROPIN}}
    plain "$f" "$n" && emit "unit/$n" "$f"
done
cd ${SOURCES} 2>/dev/null && for f in *; do plain "$f" "$f" && emit "source/$f" "$f"; done
layers() { find "${IMAGES}/$1.mstack" -mindepth 1 -maxdepth 1 ! -name rw -printf '%f %l\\n' 2>/dev/null | sort; }
for f in ${SETTINGS}/*.nspawn; do
    n=\${f##*/}
    n=\${n%.nspawn}
    plain "$f" "$n" && [ -d "${IMAGES}/$n.mstack" ] || continue
    [ ! -d "${IMAGES}/${PREVIOUS}/$n.mstack" ] || echo "previous/$n "
    m=$(sed -n 's/^${IMAGE_MARK}//p' "$f" | head -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]].*//')
    case $m in ""|*[!A-Za-z0-9_.-]*) continue ;; esac
    i=$(layers "$m")
    [ -z "$i" ] || [ "$i" = "$(layers "$n")" ] || echo "outdated/$n "
done
printf 'failed/ '
systemctl list-units --failed --plain --no-legend 'systemd-nspawn@*.service' 2>/dev/null | base64 -w0
echo
`;

function fromBase64(text: string): string {
    return new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0)));
}

/* What LIST_SCRIPT printed.  A file that cannot be made sense of costs its
 * own record and no other; without the last line the listing is not whole,
 * and says nothing.
 */
export function parseStoreListing(output: string): ContainerStore {
    const store = emptyStore();
    const dropins: Record<string, string> = Object.create(null);

    for (const line of output.split("\n")) {
        const space = line.indexOf(" ");
        if (space < 0)
            continue;
        const [kind, name] = line.slice(0, space).split(/\/(.*)/);
        try {
            const text = fromBase64(line.slice(space + 1));
            if (kind == "container")
                store.containers[name] = parseSettings(text);
            else if (kind == "image")
                store.imageDefaults[name] = parseSettings(text);
            else if (kind == "unit")
                dropins[name] = text;
            else if (kind == "source") {
                const [source, verify] = text.split("\n");
                if (source && !CONTROL.test(source) && !/\s/.test(source))
                    store.sources[name] = { source, verify: verify == "signature" || verify == "checksum" ? verify : "no" };
            } else if (kind == "outdated" || kind == "previous") {
                store[kind].push(name);
            } else if (kind == "failed") {
                store.failed = [...text.matchAll(/systemd-nspawn@(.+?)\.service/g)].map(m => m[1]);
                store.readable = true;
            }
        } catch (ex) {
            logDebug("cannot read the record", kind, name, ex);
        }
    }
    for (const name in dropins) {
        if (name in store.containers) {
            try {
                parseDropin(dropins[name], store.containers[name]);
            } catch (ex) {
                logDebug("cannot read the drop-in of", name, ex);
            }
        }
    }
    return store;
}

/* Everything that only the files know.  Only for the system; /var/lib/machines
 * is closed to everybody but root.
 */
export async function readContainerStore(): Promise<ContainerStore> {
    try {
        return parseStoreListing(await cockpit.spawn(["sh", "-c", LIST_SCRIPT], root));
    } catch (ex) {
        logDebug("cannot read container settings", ex);
        return emptyStore();
    }
}

/* machined does not know how big a layered image is.  This follows the links
 * to the layers, so that an image counts all that it needs.
 */
export async function readLayeredSizes(names: string[]): Promise<Record<string, number>> {
    const sizes: Record<string, number> = Object.create(null);
    if (names.length == 0)
        return sizes;
    try {
        // only the links to the layers are followed, not those in the trees
        const script = 'cd "$0" && for n; do du -s -D -c --block-size=1 -- "$n.mstack"/* | tail -n 1 | sed "s|total\\$|$n|"; done';
        // du has a word for "total" in every language
        const output = await cockpit.spawn(["sh", "-c", script, IMAGES, ...names], { ...root, environ: ["LC_ALL=C"] });
        for (const line of output.split("\n")) {
            const match = line.match(/^(\d+)\s+(.+)$/);
            if (match)
                sizes[match[2]] = Number(match[1]);
        }
    } catch (ex) {
        logDebug("cannot measure images", ex);
    }
    return sizes;
}

/* Is this something that systemd-nspawn runs from a directory tree?  Disk
 * images are left to the page for virtual machines.
 */
const isTree = (machine: Machine) => !!machine.image && ["directory", "subvolume", "mstack"].includes(machine.image.type);

/* A tree of the system that does not run is a container or an image by its
 * settings file.  As long as those have not been read it is neither: taking
 * a container for an image would offer it for pruning.
 */
export function isContainer(machine: Machine, store: ContainerStore): boolean {
    if (machine.running)
        return machine.running.class == "container";
    if (machine.guest)
        return machine.guest.class == "container";
    return machine.connectionName == "system" && isTree(machine) && store.readable && machine.name in store.containers;
}

export const isImage = (machine: Machine, store: ContainerStore) =>
    !machine.running && isTree(machine) && (machine.connectionName != "system" || store.readable) &&
    !isContainer(machine, store);

/* Our own unit runs it, so systemd can stop and restart it */
export const hasUnit = (machine: Machine) =>
    machine.connectionName == "system" && !machine.guest && (!machine.running || machine.running.unit == containerUnit(machine.name));

/* A shell is for the containers that the system runs for root, and for
 * those of the user.  Anybody with a session can register a machine with
 * the machined of the system, with a process of their choice as its leader.
 */
export const hasShell = (machine: Machine) =>
    !!machine.running && machine.running.class == "container" &&
    (machine.connectionName != "system" || machine.running.unit == containerUnit(machine.name) || machine.running.uid === 0);

/*
 * Images
 */

/* A name for the image of a registry reference or URL: its last part,
 * without tag, digest and file name extensions.
 */
export function imageNameFor(source: string): string {
    const last = source.replace(/[?#].*$/, "").replace(/\/+$/, "")
            .split("/")
            .pop() ?? "";
    return last.replace(/@.*$/, "").replace(/:.*$/, "")
            .replace(/\.(tar|tgz|txz)(\.\w+)?$/, "")
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "");
}

export const isUrl = (source: string) => /^https?:\/\//.test(source);

/* What the systemd of the host can download */
export interface DownloadSupport {
    /* Tar archives into /var/lib/machines; systemd-pull has "--class=" since systemd 256 */
    tar: boolean;
    /* OCI images and their layers, since systemd 260 */
    oci: boolean;
    /* The version of systemd; null when it does not say */
    version: number | null;
}

export function parsePullHelp(help: string): Pick<DownloadSupport, "tar" | "oci"> {
    return {
        tar: /^\s*tar\s/m.test(help) && help.includes("--class="),
        oci: /^\s*oci\s/m.test(help),
    };
}

const PULL = "/usr/lib/systemd/systemd-pull";

export async function readDownloadSupport(): Promise<DownloadSupport> {
    const [help, version] = await Promise.all([
        cockpit.spawn([PULL, "--help"], { err: "ignore" }).catch(() => ""),
        cockpit.spawn(["systemctl", "--version"], { err: "ignore" }).catch(() => ""),
    ]);
    return { ...parsePullHelp(help), version: Number(version.match(/^systemd (\d+)/)?.[1]) || null };
}

/* Layers that no image and no container uses anymore */
const PRUNE_LAYERS = `
cd ${IMAGES}
exec 9>${LOCK}
flock 9
# a download that was not started here does not take the lock
if command -v pgrep >/dev/null && pgrep -x systemd-pull >/dev/null; then exit 0; fi
for l in .oci-sha256:*; do
    [ -d "$l" ] || continue
    used=
    for s in *.mstack/* ${PREVIOUS}/*.mstack/*; do
        [ -L "$s" ] && [ "$(readlink "$s")" = "../$l" ] && used=1 && break
    done
    # layers are marked immutable, and machined does not remove hidden images
    [ -n "$used" ] || { chattr -i "$l" 2>/dev/null || true; rm -rf -- "$l"; }
done
`;

/* This waits for a download to end.  It is housekeeping: when it fails, what
 * was asked for is done all the same.
 */
const pruneLayers = () =>
    cockpit.spawn(["sh", "-ec", PRUNE_LAYERS], root).then(() => null, ex => logDebug("cannot prune layers", ex));

/*
 * Downloads, which go on when the page is closed
 */

/* A directory for each download that was started here and not looked at
 * since it ended: "source", "unit" (its scope), "log" (what systemd-pull
 * says) and, once it has ended, "status" (its exit status, or "cancelled").
 */
const DOWNLOADS = "/run/cockpit-machined/downloads";

/* What runs in the scope of a download.  It holds the lock for as long as it
 * downloads: the layers are on disk before anything points at them, and
 * look unused until then.  Downloads wait for each other on it, so they
 * run one at a time, in the order in which they were started.  A download
 * that replaces an image checks under the lock that nothing else changed
 * our files of it in between: it is not replaced when a container has the
 * name now, or when it is no longer the image that was downloaded from
 * there.  Where an image came from is kept for root alone.
 */
const RUN_DOWNLOAD = `
dir=$1; again=$2; source=$3; verify=$4; name=$5; shift 5
exec >>"$dir/log" 2>&1 </dev/null
(
    exec 9>${LOCK}
    flock 9
    if [ "$again" = yes ]; then
        if [ -e "${SETTINGS}/$name.nspawn" ] || [ "$(head -n 1 "${SOURCES}/$name" 2>/dev/null)" != "$source" ]; then
            exit ${REFUSED}
        fi
    fi
    exec "$@"
)
status=$?
if [ $status -eq 0 ]; then
    (
        set -e
        mkdir -p ${SOURCES}
        chmod 0700 ${SOURCES}
        umask 077
        printf '%s\\n%s\\n' "$source" "$verify" > "${SOURCES}/$name.tmp"
        mv "${SOURCES}/$name.tmp" "${SOURCES}/$name"
    ) || status=1
fi
echo $status > "$dir/status.tmp"
mv "$dir/status.tmp" "$dir/status"
# What a failed one got before it stopped, and what a newer version of an
# image has no more use for.  After the status: pruning waits for the lock,
# which the next download may hold by now.
if [ $status -ne 0 ] || [ "$again" = yes ]; then
    ( ${PRUNE_LAYERS} ) || true
fi
`;

/* Start a download in a scope of its own, outside of the session of this
 * page, and return once it runs.  A scope keeps the SELinux context of the
 * page, which a service would not.  $1 is the name, $2 the source, $3 the
 * unit of the scope; then what runs in it.
 */
const START_DOWNLOAD = `
dir=${DOWNLOADS}/$1; unit=$3
mkdir -p -m 0700 ${DOWNLOADS}
mkdir -m 0700 "$dir" 2>/dev/null || exit ${REFUSED}
printf '%s\\n' "$2" > "$dir/source"
printf '%s\\n' "$unit" > "$dir/unit"
: > "$dir/log"
shift 3
setsid -f systemd-run --scope --quiet --collect --unit="$unit" -- "$@" </dev/null >/dev/null 2>"$dir/log"
for i in $(seq 50); do
    if systemctl -q is-active "$unit" || [ -e "$dir/status" ]; then exit 0; fi
    sleep 0.1
done
cat "$dir/log" >&2
rm -rf "$dir"
exit 1
`;

/* The downloads, one line each: name, state, and in base64 the source and
 * the last lines that it printed.  The state is "running", the exit status,
 * "cancelled", or "lost" for one that stopped without saying how.
 */
/* A download runs while its scope is active, and also in the seconds after
 * it was started, before systemd has the scope: START_DOWNLOAD gives up
 * after five of them.
 */
const RUNS = `
runs() {
    systemctl -q is-active "$(cat "$1/unit" 2>/dev/null)" 2>/dev/null ||
        [ -n "$(find "$1/unit" -newermt '15 seconds ago' 2>/dev/null)" ]
}
`;

const LIST_DOWNLOADS = `
${RUNS}
cd ${DOWNLOADS} 2>/dev/null || exit 0
for d in *; do
    case $d in *.*|"*") continue ;; esac
    [ -d "$d" ] || continue
    state=$(cat "$d/status" 2>/dev/null) || state=
    if [ -z "$state" ]; then
        if runs "$d"; then state=running
        else state=$(cat "$d/status" 2>/dev/null) || state=lost; fi
    fi
    last=$(tail -c 4096 "$d/log" 2>/dev/null | tr '\\r' '\\n' | grep -v '^[[:space:]]*$' | grep -vx 'Exiting.' | tail -n 3 | base64 -w0)
    printf '%s %s %s %s\\n' "$d" "$state" "$(base64 -w0 < "$d/source")" "$last"
done
`;

/* Prune in the background: the next download may hold the lock by now */
const PRUNE_LATER = `setsid -f sh -c '${PRUNE_LAYERS.replace(/'/g, "'\\''")}' </dev/null >/dev/null 2>&1 || true`;

/* Stop a download: it ends as cancelled, unless it has ended already */
const CANCEL_DOWNLOAD = `
${RUNS}
dir=${DOWNLOADS}/$1
[ -d "$dir" ] || exit 0
unit=$(cat "$dir/unit")
# one that was just started: wait for its scope, or it runs after all
for i in $(seq 50); do
    if [ -e "$dir/status" ] || systemctl -q is-active "$unit" || ! runs "$dir"; then break; fi
    sleep 0.1
done
# cancelled before it stops: in between, another session takes it for lost
[ -e "$dir/status" ] || echo cancelled > "$dir/status" 2>/dev/null || true
systemctl stop "$unit" 2>/dev/null || true
${PRUNE_LATER}
`;

/* Take a download that has ended out of the list, once: it exits with
 * ${REFUSED} when another session took it already, or when it still runs.
 * What one that was lost got is pruned.
 */
const FORGET_DOWNLOAD = `
${RUNS}
dir=${DOWNLOADS}/$1
[ -d "$dir" ] || exit ${REFUSED}
if [ ! -e "$dir/status" ] && runs "$dir"; then exit ${REFUSED}; fi
mv "$dir" "$dir.forgotten-$$" 2>/dev/null || exit ${REFUSED}
if [ ! -e "$dir.forgotten-$$/status" ]; then ${PRUNE_LATER}; fi
rm -rf "$dir.forgotten-$$"
`;

export interface HostDownload {
    name: string;
    source: string;
    /* "running", "done", "failed", "refused" (the image changed under it),
     * "cancelled", or "lost": it stopped without saying how */
    state: "running" | "done" | "failed" | "refused" | "cancelled" | "lost";
    /* The last lines that it printed */
    output: string[];
}

const decoded = (text: string) => {
    try {
        return fromBase64(text);
    } catch {
        return "";
    }
};

export function parseDownloads(text: string): HostDownload[] {
    return text.split("\n").flatMap(line => {
        const [name, status, source, last] = line.split(" ");
        if (!name || !validName(name) || !status)
            return [];
        const state = status == "running" || status == "cancelled" || status == "lost"
            ? status
            : status == "0" ? "done" : status == String(REFUSED) ? "refused" : "failed";
        return [{
            name,
            source: decoded(source ?? "").trim(),
            state,
            output: decoded(last ?? "").split("\n")
                    .filter(l => l.trim()),
        }];
    });
}

/* The downloads that run, wait for their turn, or ended without anybody
 * looking.  Without administrative access there are none to see.
 */
export async function readDownloads(): Promise<HostDownload[]> {
    try {
        return parseDownloads(await cockpit.spawn(["sh", "-ec", LIST_DOWNLOADS], { err: "message", superuser: "require" }));
    } catch (ex) {
        logDebug("cannot read the downloads", ex);
        return [];
    }
}

/* Download an image, an OCI image from a registry or a tar archive from a
 * URL, in the background: it goes on when this page is closed, and
 * readDownloads() tells how it is going.  "again" replaces the image of
 * that name, which must still be the one from that source.
 *
 * ponytail: this runs the helper of systemd-importd directly, as the SELinux
 * policy of Fedora 45 does not let importd itself unpack into
 * /var/lib/machines; use "importctl pull-oci" and "pull-tar" when it does.
 */
export async function startDownload(source: string, name: string, verify: ImageVerification, again: boolean): Promise<void> {
    if (!validName(name) || !source || source.startsWith("-") || /\s/.test(source) || CONTROL.test(source))
        throw new Error(_("An image cannot be downloaded from this address"));
    const url = isUrl(source);
    const pull = [PULL, "--class=machine", "--keep-download=no",
        ...(again ? ["--force"] : []),
        // The server of an archive may have a settings file next to it.
        // Nothing here needs it, and nothing shall depend on what it says.
        ...(url ? ["--settings=no"] : []),
        "--verify=" + (url ? verify : "no"), url ? "tar" : "oci", "--", url ? addressToVerify(source, verify) : source, name];
    const unit = `cockpit-machined-download-${name}-${Date.now()}.scope`;
    try {
        await cockpit.spawn(["sh", "-ec", START_DOWNLOAD, "sh", name, source, unit,
            "sh", "-c", RUN_DOWNLOAD, "sh", `${DOWNLOADS}/${name}`, again ? "yes" : "no", source, verify, name, ...pull], root);
    } catch (ex) {
        if ((ex as cockpit.ProcessError).exit_status === REFUSED)
            throw new Error(cockpit.format(_("$0 is already being downloaded"), name));
        throw ex;
    }
}

export async function cancelDownload(name: string): Promise<void> {
    if (validName(name))
        await cockpit.spawn(["sh", "-ec", CANCEL_DOWNLOAD, "sh", name], root);
}

/* True when this session took the download that ended out of the list */
export async function forgetDownload(name: string): Promise<boolean> {
    if (!validName(name))
        return false;
    try {
        await cockpit.spawn(["sh", "-ec", FORGET_DOWNLOAD, "sh", name], root);
        return true;
    } catch (ex) {
        if ((ex as cockpit.ProcessError).exit_status !== REFUSED)
            logDebug("cannot forget the download of", name, ex);
        return false;
    }
}

/* Why a download that ended is no image, for the administrator */
export function downloadFailure(download: HostDownload): string | null {
    switch (download.state) {
    case "refused":
        return cockpit.format(_("$0 is no longer the image that was downloaded from $1"), download.name, download.source);
    case "failed":
        return download.output.join("\n") || _("The download failed");
    case "lost":
        return _("The download stopped without finishing");
    default:
        return null;
    }
}

/* Prints what it removed.  A tree that is not in ${IMAGES} is left to machined. */
const REMOVE_TREE = `
cd ${IMAGES}
case "$1" in */*|.*|"") exit 1;; esac
for t in "$1.mstack" "$1"; do
    [ -d "$t" ] && [ ! -L "$t" ] || continue
    chattr -i "$t" 2>/dev/null || true
    rm -rf --one-file-system -- "$t"
    echo "$t"
done
`;

const exists = (what: "show" | "show-image", name: string) =>
    cockpit.spawn(["machinectl", what, "--", name], { err: "ignore", superuser: "try" }).then(() => true, () => false);

/* ponytail: machined removes images itself, but the SELinux policy of Fedora
 * 45 does not let it unlink the sockets that a booted container leaves in
 * its tree, and it stops half way.  Remove the rest directly.
 */
async function removeTree(name: string): Promise<void> {
    // machined only knows for some kinds of image whether they are in use,
    // and takes a moment to notice that a machine has stopped
    for (let tries = 0; await exists("show", name); tries++) {
        if (tries == 10)
            throw new Error(cockpit.format(_("$0 is running"), name));
        await new Promise(resolve => window.setTimeout(resolve, 300));
    }
    let failure: unknown = null;
    try {
        await call(machined("system"), MANAGER_PATH, MANAGER, "RemoveImage", "s", [name]);
    } catch (ex) {
        // somebody uses it after all
        if (errorName(ex).endsWith("EBUSY"))
            throw ex;
        logDebug("machined could not remove", name, ex);
        failure = ex;
    }
    await cockpit.spawn(["sh", "-ec", REMOVE_TREE, "sh", name], root);
    // not removed at all: a tree somewhere else, or a link to one
    if (await exists("show-image", name))
        throw failure ?? new Error(cockpit.format(_("$0 still exists"), name));
}

/* Exits with REFUSED unless image $1 was downloaded here and no settings
 * of a container say that it was made from it.
 */
const CHECK_UNUSED = `
[ -f "${SOURCES}/$1" ] || exit ${REFUSED}
[ -d ${SETTINGS} ] || exit 0
for f in ${SETTINGS}/*.nspawn; do
    [ -f "$f" ] || continue
    # the first mark, up to white space, as parseSettings() reads it
    m=$(sed -n 's/^# cockpit-machined-image=//p' "$f" | head -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]].*//')
    [ "$m" != "$1" ] || exit ${REFUSED}
done
`;

/* "unused": only when the host says that it is, right before it goes */
export async function imageDelete(machine: Machine, unused = false): Promise<void> {
    if (machine.connectionName != "system") {
        await call(machined(machine.connectionName), MANAGER_PATH, MANAGER, "RemoveImage", "s", [machine.name]);
        return;
    }
    if (unused) {
        try {
            await cockpit.spawn(["sh", "-ec", CHECK_UNUSED, "sh", machine.name], root);
        } catch (ex) {
            if ((ex as cockpit.ProcessError).exit_status === REFUSED)
                throw new Error(cockpit.format(_("$0 is in use, or was not downloaded here"), machine.name));
            throw ex;
        }
    }
    await removeTree(machine.name);
    // what the download left next to it
    await cockpit.spawn(["rm", "-f", `${IMAGES}/${machine.name}.nspawn`, `${IMAGES}/${machine.name}.oci-config`,
        `${SOURCES}/${machine.name}`], root);
    await pruneLayers();
}

/*
 * Published ports
 */

export interface Listener { protocol: "tcp" | "udp", port: number, who: string }

/* What "ss -Hlnp" prints for one protocol: the ports that the host itself
 * listens on.  systemd-nspawn publishes a port by rewriting what arrives
 * for the addresses of the host, so a program that only listens on the
 * loopback addresses keeps its port.
 */
export function parseListeners(protocol: "tcp" | "udp", output: string): Listener[] {
    const listeners: Listener[] = [];
    for (const line of output.split("\n")) {
        // the first field with a port is the local address
        const local = line.trim().split(/\s+/)
                .map(field => field.match(/^(.*):(\d+)$/))
                .find(Boolean);
        if (!local)
            continue;
        // without the interface that an address is for, and without brackets
        const address = local[1].replace(/%[^\]]*/, "").replace(/^\[|\]$/g, "");
        if (/^(::ffff:)?127\./.test(address) || address == "::1")
            continue;
        listeners.push({ protocol, port: Number(local[2]), who: line.match(/users:\(\("([^"]*)"/)?.[1] ?? "" });
    }
    return listeners;
}

/* Why a port of the host cannot be published, for each of the ports; null
 * for those that can.  A published port takes the place of whatever has it
 * on the host, without a word from anybody.
 */
export function portProblems(
    ports: PublishedPort[],
    listeners: Listener[],
    containers: Record<string, ContainerSettings>,
): (string | null)[] {
    return ports.map((port, index) => {
        const same = (other: PublishedPort) => other.protocol == port.protocol && Number(other.hostPort) == Number(port.hostPort);
        const label = `${Number(port.hostPort)}/${port.protocol}`;

        const listener = listeners.find(l => l.protocol == port.protocol && l.port == Number(port.hostPort));
        if (listener) {
            return listener.who
                ? cockpit.format(_("Port $0 is in use on the host, by $1"), label, listener.who)
                : cockpit.format(_("Port $0 is in use on the host"), label);
        }
        for (const name in containers) {
            if (containers[name].network != "host" && containers[name].ports.some(same))
                return cockpit.format(_("Port $0 is published by container $1 already"), label, name);
        }
        if (ports.slice(0, index).some(same))
            return cockpit.format(_("Port $0 is listed twice"), label);
        return null;
    });
}

export async function checkPorts(
    ports: PublishedPort[],
    containers: Record<string, ContainerSettings>,
): Promise<(string | null)[]> {
    if (ports.length == 0)
        return [];
    const ss = (flags: string) => cockpit.spawn(["ss", flags], { err: "message", superuser: "try" });
    const [tcp, udp] = await Promise.all([ss("-Htlnp"), ss("-Hulnp")]);
    return portProblems(ports, [...parseListeners("tcp", tcp), ...parseListeners("udp", udp)], containers);
}

/*
 * Containers
 */

/* Holds the lock of a name, $0, from when it prints "held" until its
 * standard input ends, or it is killed.  Whoever makes a container holds it
 * from before the settings are written until the container is complete or
 * cleaned up, and only then may remove what has that name.  A creation that
 * was cut short lets go with its process.
 */
const HOLD_NAME = `
mkdir -p "\${0%/*}"
for try in 1 2 3; do
    exec 9>>"$0"
    flock -n 9 || exit ${REFUSED}
    # one that was done removed the file that it held, while it held it
    if [ /proc/self/fd/9 -ef "$0" ]; then
        echo held
        read -r _ || true
        rm -f "$0"
        exit 0
    fi
done
exit ${REFUSED}
`;

/* Resolves to what lets go of the name, once it is ours */
async function holdName(name: string): Promise<() => Promise<void>> {
    const proc = cockpit.spawn(["sh", "-ec", HOLD_NAME, `${CREATING}/${name}.lock`], root);
    try {
        await new Promise<void>((resolve, reject) => {
            proc.stream(data => { if (data.includes("held")) resolve(); });
            proc.then(() => reject(new Error(cockpit.format(_("$0 is already being created"), name))), reject);
        });
    } catch (ex) {
        if ((ex as cockpit.ProcessError).exit_status === REFUSED)
            throw new Error(cockpit.format(_("$0 is already being created"), name));
        throw ex;
    }
    return async () => {
        proc.input(null);
        await proc.catch(ex => logDebug("cannot let go of", name, ex));
    };
}

/* Runs one of the scripts below, and says in words what its exit status says */
async function runScript(script: string, args: string[], messages: Record<number, string>, input?: string): Promise<void> {
    try {
        const proc = cockpit.spawn(["sh", "-ec", script, "sh", ...args], root);
        await (input === undefined ? proc : proc.input(input));
    } catch (ex) {
        const message = messages[(ex as cockpit.ProcessError).exit_status ?? -1];
        throw message ? new Error(message) : ex;
    }
}

const nameTaken = (name: string) => cockpit.format(_("$0 already exists"), name);

/* Writes the settings into a file that was not there, which makes the name
 * of the container taken.  $1 is the name, the settings come on standard
 * input.  The file is only for root: it has the environment of the container.
 * Whoever runs this holds the lock of the name.
 */
const RESERVE = `
cd ${IMAGES}
f="${SETTINGS}/$1.nspawn"
if [ -e "$1" ] || [ -e "$1.mstack" ] || [ -e "$1.raw" ]; then
    exit ${TAKEN}
fi
# machined copies into .#NAME and 16 hex digits, and renames that once it
# is done, also after the page gave up waiting for it
h='[0-9a-f]'
for t in ".#$1"$h$h$h$h$h$h$h$h$h$h$h$h$h$h$h$h; do
    if [ -e "$t" ]; then
        exit ${COPYING}
    fi
done
if [ -e "$f" ]; then
    # settings of ours without a tree, and nobody else holding the name, are
    # what is left of a container that was never complete; those of
    # somebody else are not ours to replace
    if [ "$(head -n 1 "$f")" != "# Written by cockpit-machined" ]; then
        exit ${SETTINGS_TAKEN}
    fi
    rm -f "$f"
fi
mkdir -p ${SETTINGS}
umask 077
set -C
cat > "$f"
`;

const CREATE_LAYERED = `
cd ${IMAGES}
if [ -e "$2" ] || [ -e "$2.mstack" ] || [ -e "$2.raw" ]; then
    exit ${TAKEN}
fi
mkdir "$2.mstack"
# nothing that is half made stays behind
trap 'rm -rf -- "$2.mstack"' EXIT
trap 'exit 1' HUP INT TERM
for l in "$1.mstack"/*; do
    [ "\${l##*/}" = rw ] || cp -a "$l" "$2.mstack/"
done
mkdir "$2.mstack/rw"
trap - EXIT
`;

/* ponytail: machined copies images itself, but the SELinux policy of Fedora
 * 45 does not let it take the lock that it copies under.  Copy directly then.
 */
const COPY_TREE = `
cd ${IMAGES}
if [ -e "$2" ] || [ -e "$2.mstack" ] || [ -e "$2.raw" ]; then
    exit ${TAKEN}
fi
if [ ! -d "$1" ] || [ -L "$1" ]; then
    exit ${NOT_DIRECTORY}
fi
mkdir "$2"
# nothing that is half made stays behind
trap 'rm -rf --one-file-system -- "$2"' EXIT
trap 'exit 1' HUP INT TERM
cp -a --reflink=auto -- "$1/." "$2/"
trap - EXIT
`;

async function writeDropin(name: string, settings: ContainerSettings): Promise<void> {
    await cockpit.spawn(["mkdir", "-p", dropinDir(name)], root);
    // systemd wants everybody to be able to read the files of its units
    await cockpit.file(dropinDir(name) + DROPIN, { superuser: "require" }).replace(formatDropin(settings));
    await cockpit.spawn(["systemctl", "daemon-reload"], root);
}

const asMachine = (name: string): Machine =>
    ({ connectionName: "system", id: name, name, state: "shut off", running: null, image: null });

const REMOVE_SETTINGS = `
rm -f "${SETTINGS}/$1.nspawn" "$2${DROPIN}"
test ! -d "$2" || rmdir --ignore-fail-on-non-empty "$2"
systemctl daemon-reload
`;

const removeSettings = (name: string) =>
    cockpit.spawn(["sh", "-ec", REMOVE_SETTINGS, "sh", name, dropinDir(name)], root);

/* Make a container from an image of the system.  The settings are there
 * first: from then on the name is taken, and a tree of that name is a
 * container, also when nobody is left to wait for it to be complete.  All
 * of it happens while the name is held, so that what one attempt cleans up
 * cannot be what another one made.
 */
export async function containerCreate(image: Machine, name: string, settings: ContainerSettings): Promise<void> {
    const layered = image.image?.type == "mstack";
    const all = { ...settings, image: image.name };
    if (!validName(name))
        throw new Error(_("Name can only have letters, digits and dashes"));
    // this goes into the settings file as it is
    const text = formatSettings(all, layered);
    if (all.network != "host" && all.ports.length > 0) {
        const store = await readContainerStore();
        if (!store.readable)
            throw new Error(_("Cannot tell which ports other containers publish"));
        const problem = (await checkPorts(all.ports, store.containers)).find(Boolean);
        if (problem)
            throw new Error(problem);
    }

    const release = await holdName(name);
    try {
        await runScript(RESERVE, [name], {
            [TAKEN]: nameTaken(name),
            [COPYING]: cockpit.format(_("$0 is still being copied"), name),
            [SETTINGS_TAKEN]: nameTaken(`${SETTINGS}/${name}.nspawn`),
        }, text);
        await createReserved(image, name, all, layered);
    } finally {
        await release();
    }
}

/* The rest of it, once the settings have the name */
async function createReserved(image: Machine, name: string, all: ContainerSettings, layered: boolean): Promise<void> {
    let made = false;
    // The scripts leave nothing behind when they fail.  machined may leave
    // part of a copy, unless it found a tree of that name, which is not ours.
    let partial = false;
    try {
        await writeDropin(name, all);
        if (layered) {
            await runScript(CREATE_LAYERED, [image.name, name], { [TAKEN]: nameTaken(name) });
        } else {
            try {
                await call(machined("system"), MANAGER_PATH, MANAGER, "CloneImage", "ssb",
                           [image.name, name, false], CLONE_TIMEOUT);
            } catch (ex) {
                if (!errorName(ex).endsWith("AccessDenied")) {
                    partial = !errorName(ex).endsWith("FileExists");
                    throw ex;
                }
                logDebug("machined could not copy", image.name, ex);
                await runScript(COPY_TREE, [image.name, name], {
                    [TAKEN]: nameTaken(name),
                    [NOT_DIRECTORY]: cockpit.format(_("$0 is not a directory in $1"), image.name, IMAGES),
                });
            }
        }
        made = true;
        if (all.restart == "always")
            await setAutostart(asMachine(name), "nspawn", true);
    } catch (ex) {
        // machined carries on with a copy that nobody waits for anymore
        if (partial && /NoReply$|Timeout$|TimedOut$/.test(errorName(ex)))
            throw new Error(_("Copying the image takes longer than expected. The container is complete once that is done."));
        // leave no half a container behind
        if (made || partial)
            await containerDelete(asMachine(name)).catch(ex2 => logDebug("cleanup failed", ex2));
        else
            await removeSettings(name).catch(ex2 => logDebug("cleanup failed", ex2));
        throw ex;
    }
}

const systemctl = (...args: string[]) => cockpit.spawn(["systemctl", ...args], root);

/* The unit that starts and stops a container: ours, or that of somebody else */
export const unitOf = (machine: Machine) => machine.guest?.unit ?? containerUnit(machine.name);

export const containerStart = (machine: Machine): Promise<void> => machineStart(machine, "nspawn");

export const containerStop = (machine: Machine): Promise<void> => stopUnit(unitOf(machine));

export async function containerForceStop(machine: Machine): Promise<void> {
    if (hasUnit(machine) || machine.guest)
        await forceStopUnit(unitOf(machine), machine.name);
    else
        await machineTerminate(machine);
}

export async function containerRestart(machine: Machine, force: boolean): Promise<void> {
    if (force)
        await containerForceStop(machine);
    else
        await containerStop(machine);
    await containerStart(machine);
}

const removePrevious = (name: string) =>
    cockpit.spawn(["sh", "-ec", `rm -rf --one-file-system -- "${IMAGES}/${PREVIOUS}/$1.mstack"`, "sh", name], root);

/* Can this container get another version of its image? */
export const canUpdate = (container: Machine, store: ContainerStore): boolean =>
    container.connectionName == "system" && !container.guest && container.image?.type == "mstack" &&
    !!store.containers[container.name]?.image;

/* Make the container anew from what its image is now, with its settings and
 * volumes, and keep the version from before
 */
export async function containerUpdate(container: Machine, image: string): Promise<void> {
    await runContainerUpdate("update", container, image, IMAGES, LOCK);
    // the one from before that may have been the last to use some layers
    await pruneLayers();
}

/* Swap the container with the version from before */
export const containerGoBack = (container: Machine): Promise<void> =>
    runContainerUpdate("back", container, "", IMAGES, LOCK);

export async function containerForgetPrevious(container: Machine): Promise<void> {
    if (!validName(container.name))
        throw new Error("invalid name " + JSON.stringify(container.name));
    await removePrevious(container.name);
    await pruneLayers();
}

export async function containerDelete(machine: Machine): Promise<void> {
    if (machine.connectionName != "system") {
        if (machine.running)
            await containerForceStop(machine);
        await call(machined(machine.connectionName), MANAGER_PATH, MANAGER, "RemoveImage", "s", [machine.name]);
        return;
    }
    if (machine.running)
        await containerForceStop(machine);
    else
        // it may have been started since anybody last looked; stopping a
        // unit that does not run does nothing
        await containerStop(machine);
    await setAutostart(machine, "nspawn", false).catch(ex => logDebug("nothing to disable", ex));
    // The tree goes first: while some of it is left, this is still a
    // container, and can be deleted once more.
    await removeTree(machine.name);
    await removePrevious(machine.name);
    await removeSettings(machine.name);
    // a container that failed would stay on the Services page
    await systemctl("reset-failed", containerUnit(machine.name)).catch(() => null);
    await pruneLayers();
}

const RENAME = `
cd ${IMAGES}
if [ -e "$2" ] || [ -e "$2.mstack" ] || [ -e "$2.raw" ]; then
    exit ${TAKEN}
fi
# settings of that name are somebody's: of a container being made, or of
# the administrator
if [ -e "${SETTINGS}/$2.nspawn" ] || [ -L "${SETTINGS}/$2.nspawn" ] || [ -e "$4" ]; then
    exit ${SETTINGS_TAKEN}
fi
if [ -d "$1.mstack" ]; then mv "$1.mstack" "$2.mstack"; else mv "$1" "$2"; fi
rm -rf --one-file-system -- "${PREVIOUS}/$2.mstack"
if [ -d "${PREVIOUS}/$1.mstack" ]; then mv "${PREVIOUS}/$1.mstack" "${PREVIOUS}/$2.mstack"; fi
test ! -f "${SETTINGS}/$1.nspawn" || mv "${SETTINGS}/$1.nspawn" "${SETTINGS}/$2.nspawn"
if [ -d "$3" ]; then mv "$3" "$4"; fi
systemctl daemon-reload
`;

/* machined cannot rename layered images, and knows nothing of our files */
export async function containerRename(machine: Machine, newName: string): Promise<void> {
    if (!validName(newName))
        throw new Error(_("Name can only have letters, digits and dashes"));
    // the new name must not be one that is being made
    const release = await holdName(newName);
    const enabled = await systemctl("is-enabled", containerUnit(machine.name)).then(s => s.trim() == "enabled", () => false);
    try {
        if (enabled)
            await setAutostart(machine, "nspawn", false);
        await runScript(RENAME, [machine.name, newName, dropinDir(machine.name), dropinDir(newName)], {
            [TAKEN]: nameTaken(newName),
            [SETTINGS_TAKEN]: cockpit.format(_("Settings for $0 already exist"), newName),
        });
    } catch (ex) {
        // it keeps its name, and starts at boot as before
        if (enabled)
            await setAutostart(machine, "nspawn", true);
        throw ex;
    } finally {
        await release();
    }
    if (enabled)
        await setAutostart(asMachine(newName), "nspawn", true);
}

/* The settings of a container with another network.  Only [Network] changes:
 * its published ports stay for a private network and go with the network of
 * the host, which has none, and what this page has no field for stays.
 */
const NETWORK_KEYS = ["Private", "VirtualEthernet", "Bridge", "Port"];

export function withNetwork(text: string, network: ContainerNetwork, bridge: string | null): string {
    if (bridge !== null && (network != "veth" || !validBridge(bridge)))
        throw new Error(_("This is not a valid bridge name"));
    const lines = text.replace(/\n+$/, "").split("\n");
    const start = lines.findIndex(l => l.trim() == "[Network]");
    let end = start < 0 ? lines.length : lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
    if (end < 0)
        end = lines.length;
    const old = start < 0 ? [] : lines.slice(start + 1, end).filter(l => l.trim() != "");
    const keyOf = (line: string) => line.split("=")[0].trim();
    const ports = old.filter(l => keyOf(l) == "Port");
    const other = old.filter(l => !NETWORK_KEYS.includes(keyOf(l)));
    const section = ["[Network]",
        ...(network == "host"
            ? ["Private=no", "VirtualEthernet=no"]
            : [bridge ? "Bridge=" + bridge : "VirtualEthernet=yes", ...ports]),
        ...other];
    const before = start < 0 ? lines : lines.slice(0, start);
    const after = start < 0 ? [] : lines.slice(end);
    while (before.length > 0 && before[before.length - 1].trim() == "")
        before.pop();
    return [...before, "", ...section, ...(after.length > 0 ? ["", ...after] : [])].join("\n") + "\n";
}

/* Replaces the settings of a container that this page made, only for root */
const SET_SETTINGS = `
f="${SETTINGS}/$1.nspawn"
[ -f "$f" ] && [ "$(head -n 1 "$f")" = "# Written by cockpit-machined" ] || exit ${NOT_OURS}
umask 077
cat > "$f.new"
mv -f -- "$f.new" "$f"
`;

/* The network of a container, from the next time it starts */
export async function containerSetNetwork(machine: Machine, network: ContainerNetwork, bridge: string | null): Promise<void> {
    if (machine.connectionName != "system" || !validName(machine.name))
        throw new Error(_("Only containers of the system have settings here"));
    const file = `${SETTINGS}/${machine.name}.nspawn`;
    const text = await cockpit.file(file, { superuser: "require" }).read();
    if (text === null)
        throw new Error(cockpit.format(_("$0 has no settings from this page"), machine.name));
    await runScript(SET_SETTINGS, [machine.name], {
        [NOT_OURS]: cockpit.format(_("The settings of $0 were not written by this page"), machine.name),
    }, withNetwork(text, network, bridge));
}

/* What the container wrote to the journal of the host */
export function containerLogsChannel(machine: Machine): cockpit.Channel<string> {
    return cockpit.channel({
        payload: "stream",
        spawn: ["journalctl", "--follow", "--output=cat", "--all", "--lines=1000", "--unit=" + unitOf(machine)],
        pty: true,
        superuser: "try",
    });
}

/* A shell in the container of a leader, for root: "python3 -I -c SHELL PID UNIT WORDS".
 *
 * It ends up with what the leader has and no more: its namespaces, its
 * control group, with the limits and the device policy of the unit, its
 * capabilities, its "no new privileges" and its system call filters.  The
 * filters are read from the leader as root can, with ptrace, which stops it
 * for that moment, and the shell gets them right before it starts: they are
 * for the container's programs, and need not let this one do its part.  A
 * shell that may not have filters of its own without "no new privileges"
 * gets that as well, which is more than the leader has and not less.
 * Up to the point where the
 * namespaces are entered, nothing of the container is run, loaded or put
 * into the environment of this program, and from there on nothing can be
 * loaded: Python would look for its modules in the files of the container.
 * The capabilities are down to those of the leader before the first process
 * gets into the PID namespace, where the container can get at it.
 *
 * machined knows the leader before systemd-nspawn is done with it: it waits
 * for the leader to become the first program of the container.  A shell
 * that is asked for right at the start would have all that root has.
 *
 * The environment of the leader is only taken when the leader is root in the
 * container.  Another user could set up what a shell of root runs first.
 *
 * What it says when it refuses comes in the language of the user: WORDS are
 * the translations of its messages, see shellMessages().
 */
export const SHELL_PROGRAM = String.raw`
import ctypes
import json
import os
import re
import signal
import sys
import time

PATH = b"/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
PR_CAPBSET_DROP, PR_SET_NO_NEW_PRIVS, PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL = 24, 38, 47, 4
PR_SET_SECCOMP, SECCOMP_MODE_FILTER = 22, 2
PTRACE_DETACH, PTRACE_SEIZE, PTRACE_INTERRUPT, PTRACE_SECCOMP_GET_FILTER = 17, 0x4206, 0x4207, 0x420c
WALL = 0x40000000


class SockFilter(ctypes.Structure):
    _fields_ = [("code", ctypes.c_uint16), ("jt", ctypes.c_uint8), ("jf", ctypes.c_uint8), ("k", ctypes.c_uint32)]


class SockFprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_uint16), ("filter", ctypes.POINTER(SockFilter))]


try:
    MESSAGES = dict(json.loads(sys.argv[3]))
except (IndexError, TypeError, ValueError):
    MESSAGES = {}
PLACEHOLDER = re.compile(r"\$(\d)")


def say(text, *values):
    # in the words of the page, with $0, $1, ... as cockpit.format() has them
    text = MESSAGES.get(text) or text
    return PLACEHOLDER.sub(lambda m: str(values[int(m[1])]) if int(m[1]) < len(values) else m[0], text)


class Refusal(Exception):
    def __init__(self, text, *values):
        super().__init__(text)
        self.text = text
        self.values = values


def refuse(text):
    os.write(2, (say("No shell: $0", text) + "\r\n").encode())
    os._exit(1)


def enter(pid, unit):
    proc = "/proc/%d/" % pid
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int] + [ctypes.c_ulong] * 4
    header = (ctypes.c_uint32 * 2)(0x20080522, 0)
    caps = (ctypes.c_uint32 * 6)()

    def read(name):
        with open(proc + name, "rb") as f:
            return f.read(1 << 20)

    def field(text, name):
        for line in text.split(b"\n"):
            key, colon, value = line.partition(b":")
            if colon and key == name:
                return value.split()
        return []

    def identity(path):
        info = os.stat(path)
        return (info.st_dev, info.st_ino)

    def check(result):
        if result != 0:
            raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))

    def cgroup():
        for line in read("cgroup").split(b"\n"):
            if line.startswith(b"0::/"):
                return line[3:]
        raise Refusal("the container has no control group")

    def elsewhere(name):
        return identity(proc + "ns/" + name) != identity("/proc/self/ns/" + name)

    # The system call filters of the leader, the oldest first, as they are to
    # be put on again.  The leader stops while they are read, which no
    # program of the container sees, and goes on as before.
    def filters():
        status = read("status")
        mode = field(status, b"Seccomp")
        if mode == [b"0"]:
            return []
        if mode != [b"2"]:
            raise Refusal("the container runs in strict seccomp mode")
        count = int(field(status, b"Seccomp_filters")[0])
        libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
        libc.ptrace.restype = ctypes.c_long
        if libc.ptrace(PTRACE_SEIZE, pid, None, None) != 0:
            raise Refusal("cannot read the system call filters: $0", os.strerror(ctypes.get_errno()))
        programs = []
        # a signal that stopped it before the interrupt did goes on to it
        signal = 0
        try:
            check(libc.ptrace(PTRACE_INTERRUPT, pid, None, None))
            status = os.waitpid(pid, WALL)[1]
            if os.WIFSTOPPED(status) and status >> 16 == 0:
                signal = os.WSTOPSIG(status)
            for index in range(count):
                size = libc.ptrace(PTRACE_SECCOMP_GET_FILTER, pid, index, None)
                if size <= 0:
                    raise Refusal("cannot read the system call filters: $0", os.strerror(ctypes.get_errno()))
                program = (SockFilter * size)()
                if libc.ptrace(PTRACE_SECCOMP_GET_FILTER, pid, index, program) != size:
                    raise Refusal("the system call filters of the container changed")
                programs.append(program)
        finally:
            libc.ptrace(PTRACE_DETACH, pid, None, signal)
        if int(field(read("status"), b"Seccomp_filters")[0]) != count:
            raise Refusal("the system call filters of the container changed")
        # The oldest comes first, whatever ptrace(2) says: get_nth_filter()
        # of the kernel counts from the oldest.  That is the order to put
        # them on in, for the newest to decide first as it does in there.
        return programs

    # the same process until everything about it is read and opened
    leader = os.pidfd_open(pid)

    # a container, and not a process of the host
    if not elsewhere("mnt"):
        raise Refusal("process $0 is not in a container", pid)

    # The leader starts out as a copy of the program that runs the container.
    # It gives up what the container shall not have, and only then becomes
    # the first program of the container.  Until then it is not to be copied.
    for attempt in range(100):
        try:
            parent = int(field(read("status"), b"PPid")[0])
            if identity(proc + "exe") != identity("/proc/%d/exe" % parent):
                break
        except FileNotFoundError:
            break
        time.sleep(0.1)
        signal.pidfd_send_signal(leader, 0)
    else:
        raise Refusal("the container is still starting")

    namespaces = {}
    for name in ["user", "cgroup", "ipc", "uts", "net", "pid", "time", "mnt"]:
        try:
            if elsewhere(name):
                namespaces[name] = os.open(proc + "ns/" + name, os.O_RDONLY)
        except FileNotFoundError:
            pass

    # In a user namespace of its own the leader is nobody on the host, and
    # neither is this program once it is in there; without one it has to be
    # root's.
    if "mnt" not in namespaces:
        raise Refusal("process $0 is not in a container", pid)
    if "user" not in namespaces and os.stat(proc).st_uid != 0:
        raise Refusal("the container does not run as root")
    if unit and b"/" + os.fsencode(unit) + b"/" not in cgroup() + b"/":
        raise Refusal("process $0 is not in $1", pid, unit)

    # the environment, when it is that of root in the container
    status = read("status")
    uid = int(field(status, b"Uid")[1])
    inside = None
    for line in read("uid_map").split(b"\n"):
        ids = [int(n) for n in line.split()]
        if len(ids) == 3 and ids[1] <= uid < ids[1] + ids[2]:
            inside = uid - ids[1] + ids[0]
    env = {}
    if inside == 0:
        for entry in read("environ").split(b"\0"):
            name, equals, value = entry.partition(b"=")
            if equals and name.replace(b"_", b"a").isalnum() and not name[:1].isdigit():
                env[name] = value
    env.setdefault(b"PATH", PATH)
    env[b"TERM"] = b"xterm-256color"

    bounding = int(field(status, b"CapBnd")[0], 16)
    no_new_privs = field(status, b"NoNewPrivs") == [b"1"]
    seccomp = filters()
    with open("/proc/sys/kernel/cap_last_cap", "rb") as f:
        last_cap = int(f.read())

    # into its control group, wherever the leader has moved meanwhile
    for attempt in range(5):
        group = cgroup()
        if b".." in group.split(b"/"):
            raise Refusal("the control group of the container is not accessible")
        with open(b"/sys/fs/cgroup" + group + b"/cgroup.procs", "wb") as f:
            f.write(b"%d" % os.getpid())
        if cgroup() == group:
            break
    else:
        raise Refusal("the control group of the container keeps changing")

    signal.pidfd_send_signal(leader, 0)

    # from here on files are those of the container
    sys.meta_path.clear()
    sys.path.clear()
    sys.path_hooks.clear()
    sys.path_importer_cache.clear()

    # the user namespace first, the mount namespace last
    if "user" in namespaces:
        check(libc.setns(namespaces.pop("user"), 0))
    for cap in range(last_cap + 1):
        if not bounding >> cap & 1:
            check(libc.prctl(PR_CAPBSET_DROP, cap, 0, 0, 0))
    check(libc.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0))
    if no_new_privs:
        check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))
    for fd in namespaces.values():
        check(libc.setns(fd, 0))
    os.setgroups([])
    os.setgid(0)
    os.setuid(0)
    check(libc.capget(header, caps))
    for word in (0, 3):
        mask = bounding >> (word // 3 * 32) & 0xffffffff
        caps[word], caps[word + 1], caps[word + 2] = caps[word] & mask, caps[word + 1] & mask, 0
    check(libc.capset(header, caps))

    # the child is in the PID namespace
    child = os.fork()
    if child == 0:
        os.chdir("/")
        for sig in (signal.SIGPIPE, signal.SIGXFSZ):
            signal.signal(sig, signal.SIG_DFL)
        for program in seccomp:
            fprog = SockFprog(len(program), program)
            if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.addressof(fprog), 0, 0) != 0:
                if ctypes.get_errno() != 13:
                    refuse(say("cannot apply the system call filters: $0", os.strerror(ctypes.get_errno())))
                # EACCES: without CAP_SYS_ADMIN only with "no new privileges"
                check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))
                check(libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.addressof(fprog), 0, 0))
        for shell in (b"bash", b"sh"):
            for directory in env[b"PATH"].split(b":"):
                if directory.startswith(b"/"):
                    try:
                        os.execve(directory + b"/" + shell, [shell], env)
                    except OSError:
                        pass
        refuse(say("the container has no shell"))

    for sig in (signal.SIGINT, signal.SIGQUIT, signal.SIGTSTP, signal.SIGTTOU):
        signal.signal(sig, signal.SIG_IGN)
    status = os.waitpid(child, 0)[1]
    os._exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))


try:
    enter(int(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "")
except Refusal as ex:
    refuse(say(ex.text, *ex.values))
except BaseException as ex:
    refuse(str(ex) or type(ex).__name__)
`;

/* What SHELL_PROGRAM says, by its English text.  A function, as the
 * translations are loaded after the code of the page.
 */
export const shellMessages = (): Record<string, string> => ({
    "No shell: $0": _("No shell: $0"),
    "the container has no control group": _("the container has no control group"),
    "process $0 is not in a container": _("process $0 is not in a container"),
    "the container is still starting": _("the container is still starting"),
    "the container does not run as root": _("the container does not run as root"),
    "process $0 is not in $1": _("process $0 is not in $1"),
    "the container runs in strict seccomp mode": _("the container runs in strict seccomp mode"),
    "cannot read the system call filters: $0": _("cannot read the system call filters: $0"),
    "the system call filters of the container changed": _("the system call filters of the container changed"),
    "cannot apply the system call filters: $0": _("cannot apply the system call filters: $0"),
    "the control group of the container is not accessible": _("the control group of the container is not accessible"),
    "the control group of the container keeps changing": _("the control group of the container keeps changing"),
    "the container has no shell": _("the container has no shell"),
});

/* A shell in a running container, by walking into its namespaces, as
 * "nsenter" does.  "machinectl shell" would ask the systemd in the
 * container for one, which only some containers have, and only once they
 * are done booting.  A container of the user is beyond our reach, though.
 * See hasShell() for which containers this is for.
 */
export function containerShellChannel(machine: Machine): cockpit.Channel<string> {
    if (machine.connectionName != "system") {
        return cockpit.channel({
            payload: "stream",
            spawn: ["machinectl", "--user", "shell", machine.name],
            pty: true,
            environ: ["TERM=xterm-256color"],
        });
    }
    return cockpit.channel({
        payload: "stream",
        // -I: nothing of the environment and of the directory that this is
        // started in makes Python load anything
        spawn: ["python3", "-I", "-c", SHELL_PROGRAM, String(machine.running?.leader), machine.running?.unit ?? "",
            JSON.stringify(shellMessages())],
        pty: true,
        environ: ["TERM=xterm-256color"],
        superuser: "require",
    });
}

export function validateContainerName(name: string, machines: Machine[]): string | null {
    if (!name)
        return _("Name must not be empty");
    if (!validName(name))
        return _("Name can only have letters, digits and dashes");
    if (machines.some(m => m.connectionName == "system" && m.name == name))
        return _("Name already in use");
    return null;
}
