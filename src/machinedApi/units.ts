/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The units of systemd that are not as the system came with them: added,
 * overridden, extended or masked by a file in /etc or /run, made by a
 * generator, or transient.
 *
 * Every one of them has a file in one of a few directories, so those are
 * where this looks first.  systemd is only asked about what is found there.
 * (systemd-delta also compares drop-ins, but takes those of different units
 * for the same when their files have the same name.)
 */

import cockpit from 'cockpit';

export type Manager = "system" | "user";
/* Where the files are that make a unit special */
export type Place = "etc" | "run" | "transient" | "generator" | "home";
/* What was done to it */
export type Change = "added" | "overridden" | "extended" | "masked" | "transient" | "generated";

export interface CustomUnit {
    manager: Manager;
    /* For a drop-in of a whole type, such as service.d, this is "*.service" */
    id: string;
    changes: Change[];
    places: Place[];
    description: string;
    /* The unit file, and then the drop-ins: the files in the order in which systemd reads them */
    files: string[];
    /* The file of the system that another one takes the place of */
    vendor: string | null;
    /* What a generator made it from, such as /etc/fstab */
    source: string | null;
    load: string;
    /* active, inactive, failed...; empty for a template and for a whole type */
    active: string;
    sub: string;
    /* enabled, disabled, static... */
    fileState: string;
    /* The instances of a template that systemd knows of */
    instances: { id: string, active: string }[];
}

interface Dirs { dir: string, place: Place }

const SYSTEM_DIRS: Dirs[] = [
    { dir: "/etc/systemd/system.control", place: "etc" },
    { dir: "/run/systemd/system.control", place: "run" },
    { dir: "/run/systemd/transient", place: "transient" },
    { dir: "/run/systemd/generator.early", place: "generator" },
    { dir: "/etc/systemd/system", place: "etc" },
    { dir: "/run/systemd/system", place: "run" },
    { dir: "/run/systemd/generator", place: "generator" },
    { dir: "/run/systemd/generator.late", place: "generator" },
];

/* The same for the units of the user who is logged in, and those for every user */
const userDirs = (home: string, runtime: string): Dirs[] => [
    { dir: `${home}/.config/systemd/user.control`, place: "home" },
    { dir: `${runtime}/systemd/user.control`, place: "run" },
    { dir: `${runtime}/systemd/transient`, place: "transient" },
    { dir: `${runtime}/systemd/generator.early`, place: "generator" },
    { dir: `${home}/.config/systemd/user`, place: "home" },
    { dir: "/etc/systemd/user", place: "etc" },
    { dir: `${runtime}/systemd/user`, place: "run" },
    { dir: "/run/systemd/user", place: "run" },
    { dir: `${runtime}/systemd/generator`, place: "generator" },
    { dir: `${home}/.local/share/systemd/user`, place: "home" },
    { dir: `${runtime}/systemd/generator.late`, place: "generator" },
];

const TYPES = "service|socket|device|mount|automount|swap|target|path|timer|slice|scope";
const UNIT = new RegExp(`^[^/]+\\.(${TYPES})$`);
const DROPIN_DIR = new RegExp(`^([^/]+\\.)?(${TYPES})\\.d$`);

interface FoundFile {
    place: Place;
    path: string;
    /* The unit that it belongs to; "*.service" for service.d */
    unit: string;
    dropin: boolean;
    masks: boolean;
}

/* Each line: the directory, the path below it, the type and where a symlink leads */
const FIND = `
for dir; do
    [ -d "$dir" ] || continue
    find "$dir" -mindepth 1 -maxdepth 2 ! -name '*.wants' ! -path '*.wants/*' ! -path '*.requires/*' ! -path '*.upholds/*' \\
        -printf '%H\\t%P\\t%y\\t%s\\t%l\\n' 2>/dev/null
done
true
`;

/* The files that say something about a unit.  A symlink to a unit of another
 * name is an alias, which enabling a unit makes, and says nothing new.
 */
export function parseFound(text: string, dirs: Dirs[]): FoundFile[] {
    const found: FoundFile[] = [];
    for (const line of text.split("\n")) {
        const [dir, name, type, size, link] = line.split("\t");
        const place = dirs.find(d => d.dir == dir)?.place;
        if (!place || !name)
            continue;
        const path = `${dir}/${name}`;
        const masks = link == "/dev/null" || (type == "f" && size == "0");
        const [first, second] = name.split("/");
        if (second !== undefined) {
            const match = first.match(DROPIN_DIR);
            if (match && second.endsWith(".conf") && type != "d")
                found.push({ place, path, unit: match[1] ? first.slice(0, -2) : `*.${match[2]}`, dropin: true, masks });
        } else if (UNIT.test(name) && type != "d") {
            if (type == "l" && !masks && link.replace(/^.*\//, "") != name)
                continue;
            found.push({ place, path, unit: name, dropin: false, masks });
        }
    }
    return found;
}

type Properties = Record<string, string>;

const PROPERTIES = ["Id", "Description", "FragmentPath", "DropInPaths", "SourcePath", "LoadState", "ActiveState", "SubState", "UnitFileState"];

/* What systemctl show prints: the properties of each unit, with an empty line between them */
export const parseShow = (text: string): Properties[] =>
    text.split(/\n\n+/).map(block => {
        const properties: Properties = {};
        for (const line of block.split("\n")) {
            const at = line.indexOf("=");
            if (at > 0)
                properties[line.slice(0, at)] = line.slice(at + 1);
        }
        return properties;
    })
            .filter(properties => properties.Id);

/* systemd writes a space in a path as \x20 in a list of paths */
const splitPaths = (value = ""): string[] =>
    value.split(" ").filter(Boolean)
            .map(path => path.replace(/\\x([0-9a-f]{2})/g, (_all, hex) => String.fromCharCode(parseInt(hex, 16))));

const isTemplate = (unit: string) => unit.includes("@.");

export function describeUnits(manager: Manager, found: FoundFile[], shown: Properties[], vendor: Record<string, string>): CustomUnit[] {
    const byId = new Map(shown.map(properties => [properties.Id, properties]));
    const units = new Map<string, FoundFile[]>();
    for (const file of found)
        units.set(file.unit, [...units.get(file.unit) ?? [], file]);

    return [...units].map(([id, files]): CustomUnit => {
        const whole = id.startsWith("*.");
        const properties = byId.get(id) ?? {};
        // the first one counts, in the order of the directories
        const fragment = files.find(f => !f.dropin);
        const original = vendor[id] ?? null;

        const changes = new Set<Change>();
        if (fragment?.masks)
            changes.add("masked");
        else if (fragment?.place == "transient")
            changes.add("transient");
        else if (fragment?.place == "generator")
            changes.add("generated");
        else if (fragment)
            changes.add(original ? "overridden" : "added");
        // systemd-run and systemctl set-property write drop-ins for a transient unit
        if (files.some(f => f.dropin && f.place == "generator") && changes.size == 0)
            changes.add("generated");
        if (files.some(f => f.dropin && f.place != "generator") && fragment?.place != "transient")
            changes.add("extended");

        const instances = isTemplate(id)
            ? shown.filter(p => p.Id != id && p.Id.startsWith(id.slice(0, id.indexOf("@") + 1)) && p.Id.endsWith(id.slice(id.lastIndexOf("."))))
                    .map(p => ({ id: p.Id, active: p.ActiveState ?? "" }))
            : [];
        // systemd says which files it has read; nothing is loaded of a template
        const main = properties.FragmentPath || fragment?.path || original;
        const dropins = properties.Id ? splitPaths(properties.DropInPaths) : files.filter(f => f.dropin).map(f => f.path);

        return {
            manager,
            id,
            changes: [...changes],
            places: [...new Set(files.map(f => f.place))],
            description: properties.Description && properties.Description != id ? properties.Description : "",
            files: [...(main && !whole ? [main] : []), ...dropins],
            vendor: fragment && original != main ? original : null,
            source: properties.SourcePath || null,
            load: fragment?.masks ? "masked" : properties.LoadState ?? "",
            active: whole || isTemplate(id) ? "" : properties.ActiveState ?? "",
            sub: properties.SubState ?? "",
            fileState: properties.UnitFileState ?? "",
            instances,
        };
    }).sort((a, b) => a.id.localeCompare(b.id));
}

const options = (manager: Manager): cockpit.SpawnOptions & { binary?: false } =>
    manager == "system" ? { err: "message", superuser: "try" } : { err: "message" };

const systemctl = (manager: Manager, ...args: string[]) =>
    cockpit.spawn(["systemctl", ...manager == "user" ? ["--user"] : [], "--no-pager", ...args], options(manager));

/* The files that the system came with, for units that have another one */
const FIND_VENDOR = `
scope=$1; shift
for unit; do
    for dir in /usr/local/lib/systemd /usr/lib/systemd; do
        if [ -e "$dir/$scope/$unit" ]; then printf '%s\\t%s\\n' "$unit" "$dir/$scope/$unit"; break; fi
    done
done
`;

/* A pattern that is for loaded units only would leave out those that are
 * not: ask for the names as they are, and for templates by their instances
 */
async function readManager(manager: Manager, dirs: Dirs[]): Promise<CustomUnit[]> {
    const found = parseFound(await cockpit.spawn(["sh", "-c", FIND, "sh", ...dirs.map(d => d.dir)], options(manager)), dirs);
    const names = [...new Set(found.map(f => f.unit))].filter(unit => !unit.startsWith("*."));
    const plain = names.filter(unit => !isTemplate(unit));
    const patterns = names.filter(isTemplate).map(unit => unit.replace("@.", "@?*."));
    const properties = `--property=${PROPERTIES.join(",")}`;
    const [units, instances, vendor] = await Promise.all([
        plain.length ? systemctl(manager, "show", properties, "--", ...plain) : "",
        patterns.length ? systemctl(manager, "show", "--all", properties, "--", ...patterns) : "",
        names.length ? cockpit.spawn(["sh", "-c", FIND_VENDOR, "sh", manager, ...names], options(manager)) : "",
    ]);
    return describeUnits(manager, found, [...parseShow(units), ...parseShow(instances)],
                         Object.fromEntries(vendor.split("\n").filter(Boolean)
                                 .map(line => line.split("\t"))));
}

export async function readUnits(): Promise<CustomUnit[]> {
    const system = readManager("system", SYSTEM_DIRS);
    const user = cockpit.user().then(({ id, home }) => readManager("user", userDirs(home, `/run/user/${id}`)))
            // no manager runs for a user who has no session of systemd
            .catch(() => []);
    return [...await system, ...await user];
}

/* The files of a unit one after the other, as systemd puts them together */
export async function readUnitFiles(unit: CustomUnit): Promise<{ path: string, text: string }[]> {
    return Promise.all(unit.files.map(async path => ({
        path,
        text: await cockpit.spawn(["cat", "--", path], options(unit.manager)).catch(ex => `# ${ex.message}`),
    })));
}

/*
 * Which to show
 */

export type PlaceFilter = "custom" | "etc" | "run" | "user" | "transient" | "generator" | "all";
export type StateFilter = "all" | "failed" | "active" | "inactive" | "masked";

/* What somebody writes for a generator to make a unit from: containers of
 * Podman, and init scripts.  The mounts of /etc/fstab and of the kernel
 * command line are on every host.
 */
const WRITTEN = /\/containers\/systemd\/|^\/etc\/(rc\.d\/)?init\.d\//;

/* Somebody wrote a file for it */
const isByHand = (unit: CustomUnit): boolean =>
    unit.places.some(place => place == "etc" || place == "run" || place == "home") ||
    (unit.places.includes("generator") && WRITTEN.test(unit.source ?? ""));

export function matches(unit: CustomUnit, { text, place, state }: { text: string, place: PlaceFilter, state: StateFilter }): boolean {
    const words = text.toLowerCase().trim();
    if (words && ![unit.id, unit.description, ...unit.files].some(value => value.toLowerCase().includes(words)))
        return false;
    if (place == "custom" ? !isByHand(unit) : place == "user" ? unit.manager != "user" : place != "all" && !unit.places.includes(place))
        return false;
    if (state == "all")
        return true;
    if (state == "masked" || unit.load == "masked")
        return state == unit.load;
    const states = unit.instances.length > 0 ? unit.instances.map(i => i.active) : [unit.active];
    // what is about to run, or to stop, is there as well
    return states.some(active => state == "active" ? !["", "inactive", "failed"].includes(active) : active == state);
}
