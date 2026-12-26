/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The firewall of this page on the host: one table of nftables with sets,
 * chains and rules.
 *
 * Nothing of this runs on the host: the firewall is written as a ruleset
 * here, the ruleset is a plain file for "nft -f", and a unit loads it at
 * boot.  The same firewall as data is the first line of that file, so that
 * there is nothing else to keep in sync.  Other tables are left alone.
 *
 * The line that this does not cross: what it knows about the host comes
 * from the kernel, through nft, ip and ss.  Who set up the network, be it
 * systemd-networkd, NetworkManager, netplan or a script, is of no concern
 * here, and nothing of the other pages in this source tree is used.
 */

import cockpit from 'cockpit';

import { type Persistence, withRollback } from '../shared/rollback';
import { errorMessage, logDebug } from '../shared/util';
import { type Firewall, formatZones, readZones } from './legacy-zones';
import { MODEL_MARK, TABLE } from './names';
import { type Count, type Ruleset, blocks, formatTable, fromZones, invalidRuleset, readRuleset, turnsAway } from './rules';

const _ = cockpit.gettext;

export const PERMANENT_FILE = "/etc/nftables/cockpit-nftables.nft";
const RUN_DIR = "/run/cockpit-nftables";
/* The name is from when there were zones, and the unit knows it */
export const TRANSIENT_FILE = RUN_DIR + "/zones.nft";
export const UNIT = "cockpit-nftables.service";
/* The unit comes with the package.  A copy of the page that was installed
 * without one writes the same unit to /etc itself.
 */
const PACKAGED_UNIT = "/usr/lib/systemd/system/" + UNIT;
const UNIT_FILE = "/etc/systemd/system/" + UNIT;
/* What the line with the firewall looks like: 1 had zones.  A file with a higher number
 * comes from a later version of the page and is left alone.
 */
export const MODEL_VERSION = 2;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };

/* The fields of a firewall, in the order that they are written in: the same
 * firewall is always the same text, wherever it came from. */
const KEYS = ["version", "sets", "chains", "name", "type", "elements", "policy", "rules", "iif", "oif", "from", "to", "services",
    "ct", "family", "fromHost", "action", "chain", "address", "port", "comment", "log"];

/* The whole file for nft */
export function formatFile(ruleset: Ruleset): string {
    return [
        MODEL_MARK + JSON.stringify({ version: MODEL_VERSION, ...ruleset }, KEYS),
        "# Written by cockpit-nftables from the line above; changes below are lost with the next change there.",
        "",
        // makes sure that there is something to delete, so that the table is replaced in one go
        `table inet ${TABLE}`,
        `delete table inet ${TABLE}`,
        "",
        formatTable(ruleset, TABLE),
    ].join("\n");
}

/* A firewall from a file, and the zones that it was made from, if it was */
export interface Model { ruleset: Ruleset, zones: Firewall | null }

/* The firewall in the text of a file: null when there is no file or nothing
 * in it, and "unreadable" when what is there is nothing that this version of
 * the page knows.  Such a file is shown as that and not changed.
 */
export function parseModel(text: string | null): Model | "unreadable" | null {
    if (!text?.trim())
        return null;
    const line = text.split("\n").find(l => l.startsWith(MODEL_MARK));
    if (!line)
        return "unreadable";
    let data;
    try {
        data = JSON.parse(line.slice(MODEL_MARK.length));
    } catch (ex) {
        logDebug("cannot read the firewall", ex);
        return "unreadable";
    }
    // the first files had no version
    const version = data?.version ?? 1;
    const zones = version === 1 ? readZones(data?.zones) : null;
    const ruleset = zones ? fromZones(zones) : version === MODEL_VERSION ? readRuleset(data) : null;
    return ruleset ? { ruleset, zones } : "unreadable";
}

export const isEmpty = ({ sets, chains }: Ruleset) => sets.length == 0 && chains.length == 0;

/* The file that a firewall came from, as the version that wrote it did */
const formatModel = ({ ruleset, zones }: Model) => zones ? formatZones(zones) : formatFile(ruleset);

/* Why nft could not be asked, if that is why */
type Problem = "no-nft" | "no-access";

function problemOf(ex: unknown): Problem | null {
    const problem = ex && typeof ex == "object" && "problem" in ex ? ex.problem : null;
    return problem == "not-found" ? "no-nft" : problem == "access-denied" ? "no-access" : null;
}

const NO_NFT = () => _("nftables is not installed");

export interface FirewallState {
    ruleset: Ruleset;
    /* The zones that it was made from just now: the file has them still.
     * They are to be turned into chains for good before anything else. */
    zones: Firewall | null;
    /* Where the firewall in effect comes from; null when there are none */
    persistence: Persistence | null;
    /* Is the table loaded?  null when nft could not be asked: `problem` says why */
    active: boolean | null;
    problem: Problem | null;
    /* The file with a firewall that this version of the page cannot read, or
     * that could not be read at all.  The firewall is not changed then. */
    unreadable: string | null;
    /* Why that file could not be read at all; null when it was read */
    readError: string | null;
    /* The rules in the file of the firewall in effect are not what this version
     * of the page makes of them: an earlier one wrote them, or someone
     * changed them.  The next change writes them anew. */
    outdated: boolean;
    /* What the unit that loads the permanent rules said when it failed, which
     * may be nothing; null when it has not failed */
    failure: string | null;
    /* firewalld is active, and filters as well */
    firewalld: boolean;
}

/* The file as earlier versions wrote it, whose rules do the same but do not count */
const uncounted = (text: string) => text.replace(/^\t\tcounter\n/gm, "").replace(/^(\t\t.*?)counter /gm, "$1");

type Files = Pick<FirewallState, "ruleset" | "zones" | "persistence" | "unreadable" | "readError" | "outdated">;

/* A file that is not there is no firewall.  One that could not be read may
 * have some, so it counts as one that this version cannot read.
 */
async function readFiles(): Promise<Files> {
    const read = (path: string) => cockpit.file(path, { superuser: "try" }).read()
            .then(text => ({ path, text, model: parseModel(text), error: null }),
                  (ex: unknown) => ({ path, text: null, model: "unreadable" as const, error: errorMessage(ex) }));
    const [transient, permanent] = await Promise.all([read(TRANSIENT_FILE), read(PERMANENT_FILE)]);
    const inEffect = transient.model ? transient : permanent;
    const model = inEffect.model && inEffect.model != "unreadable" ? inEffect.model : null;
    const bad = [transient, permanent].find(f => f.error !== null) ?? [transient, permanent].find(f => f.model == "unreadable");
    return {
        ruleset: model?.ruleset ?? { sets: [], chains: [] },
        zones: model?.zones ?? null,
        persistence: transient.model ? "transient" : permanent.model ? "permanent" : null,
        unreadable: bad?.path ?? null,
        readError: bad?.error ?? null,
        outdated: !!model && ![formatModel(model), uncounted(formatModel(model))].includes(inEffect.text ?? ""),
    };
}

/* The state of the unit and of firewalld in two lines, and then what the
 * unit said the last time it ran, when that failed.
 */
const UNIT_STATE = `
state=$(systemctl show ${UNIT} --property=ActiveState --value 2>/dev/null)
echo "unit=$state"
echo "firewalld=$(systemctl is-active firewalld.service 2>/dev/null)"
if [ "$state" = failed ]; then
    id=$(systemctl show ${UNIT} --property=InvocationID --value 2>/dev/null)
    [ -z "$id" ] || journalctl -o cat --no-pager -n 6 _SYSTEMD_UNIT=${UNIT} _SYSTEMD_INVOCATION_ID="$id" 2>/dev/null
fi
true
`;

function parseUnitState(output: string): Pick<FirewallState, "failure" | "firewalld"> {
    const [unit, firewalld, ...said] = output.split("\n");
    return {
        failure: unit == "unit=failed" ? said.join("\n").trim() : null,
        firewalld: firewalld == "firewalld=active",
    };
}

/* The firewall in effect: the one until the next boot when there is one, the
 * permanent one otherwise.
 */
export async function readFirewall(): Promise<FirewallState> {
    const [files, table, unit] = await Promise.all([
        readFiles(),
        cockpit.spawn(["nft", "list", "table", "inet", TABLE], { err: "ignore", superuser: "require" })
                .then(() => true, (ex: unknown) => problemOf(ex) ?? false),
        cockpit.spawn(["sh", "-c", UNIT_STATE], { err: "ignore", superuser: "try" })
                .then(parseUnitState, () => ({ failure: null, firewalld: false })),
    ]);
    return {
        ...files,
        active: typeof table == "boolean" ? table : null,
        problem: typeof table == "boolean" ? null : table,
        ...unit,
    };
}

/* The unit that loads the permanent rules at boot.  This is the unit of the
 * package, packaging/cockpit-nftables.service, after its first line.
 */
const OWN_UNIT_MARK = "# Written by cockpit-nftables";
export const UNIT_TEXT = `${OWN_UNIT_MARK}
[Unit]
Description=Firewall of cockpit-nftables
Documentation=https://github.com/defrostediceman/cockpit-machined
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target
ConditionPathExists=${PERMANENT_FILE}

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=-/usr/bin/rm -f ${TRANSIENT_FILE}
ExecStart=/usr/sbin/nft -f ${PERMANENT_FILE}
ExecReload=-/usr/bin/rm -f ${TRANSIENT_FILE}
ExecReload=/usr/sbin/nft -f ${PERMANENT_FILE}
ExecStop=-/usr/sbin/nft delete table inet ${TABLE}

[Install]
WantedBy=sysinit.target
`;

/* Are the rules in effect those of the ruleset, and nothing more?  nft
 * prints the ruleset as it would be loaded in a network namespace of its own,
 * to compare with what is loaded here.  Counters do not count. */
const TABLE_MATCHES = `
counters='s/counter packets [0-9]* bytes [0-9]*/counter/g'
live=$(nft list table inet ${TABLE}) || exit 1
want=$(unshare --net sh -ec 'nft -f - && nft list table inet ${TABLE}') || exit 1
[ "$(printf '%s' "$live" | sed "$counters")" = "$(printf '%s' "$want" | sed "$counters")" ]
`;

export const tableMatches = (ruleset: string) =>
    cockpit.spawn(["sh", "-ec", TABLE_MATCHES], { err: "ignore", superuser: "require" }).input(ruleset)
            .then(() => true, ex => { logDebug("the rules in effect are not those of the file", ex); return false });

const exists = (path: string) => cockpit.spawn(["test", "-e", path], root).then(() => true, () => false);

/* Have the unit load the permanent rules at boot.  The unit of the package
 * is only enabled.  Without the package the unit is written here, and a
 * unit that an earlier version of the page wrote gives way to the one of
 * the package.  That one is wanted by another target, so it is enabled anew.
 * A unit in /etc that the page did not write is someone's own, and stays.
 */
async function enableUnit(): Promise<void> {
    const file = cockpit.file(UNIT_FILE, { superuser: "require" });
    // a unit that cannot be read is not taken for none, and not written over
    const [packaged, text] = await Promise.all([exists(PACKAGED_UNIT), file.read()]);
    const own = text?.startsWith(OWN_UNIT_MARK + "\n");
    let changed = false;
    if (packaged && own) {
        await cockpit.spawn(["rm", "-f", UNIT_FILE], root);
        changed = true;
    } else if (!packaged && (text === null || own) && text !== UNIT_TEXT) {
        await file.replace(UNIT_TEXT);
        changed = true;
    }
    if (changed)
        await cockpit.spawn(["systemctl", "daemon-reload"], root);
    await cockpit.spawn(["systemctl", changed ? "reenable" : "enable", UNIT], root);
}

/* No permanent rules are left: the unit has nothing to load.  A unit that
 * the page wrote goes with them, the one of the package stays.
 */
const DISABLE_UNIT = `
systemctl disable --now ${UNIT} 2>/dev/null
rm -f ${PERMANENT_FILE}
if [ "$(head -n 1 ${UNIT_FILE} 2>/dev/null)" = "${OWN_UNIT_MARK}" ]; then rm -f ${UNIT_FILE}; fi
systemctl daemon-reload
`;

/* What the undo keeps apart from the files: the rules as one file that puts
 * them back in one go, also when there were none, and how the unit was.
 * `at` is in front of the paths of the host, for tests.  A table that is not
 * complete ends it with SAVE_INCOMPLETE.
 */
export const SAVE_INCOMPLETE = 80;
export const saveState = (at = "") => `
tables=$(nft list tables inet) || exit 1
{ echo "table inet ${TABLE}"; echo "delete table inet ${TABLE}"; } > "$dir/table"
# Only a table that is not there is deleted again.  One that is there and
# cannot be saved as a whole stops the change, as its rules would be lost.
if printf '%s\\n' "$tables" | grep -Eq "^table inet ${TABLE}( |$)"; then
    nft list table inet ${TABLE} > "$dir/rules" || exit 1
    if [ "$(head -n 1 "$dir/rules")" != "table inet ${TABLE} {" ] || [ "$(tail -n 1 "$dir/rules")" != "}" ]; then
        exit ${SAVE_INCOMPLETE}
    fi
    cat "$dir/rules" >> "$dir/table"
    rm -f "$dir/rules"
fi
systemctl is-enabled ${UNIT} > "$dir/enabled" 2>/dev/null || true
systemctl is-active ${UNIT} > "$dir/active" 2>/dev/null || true
if [ -e ${at}${TRANSIENT_FILE} ]; then cp -a ${at}${TRANSIENT_FILE} "$dir/transient"; fi
`;

/* Puts that back, once the files are as they were.  The unit is enabled as
 * before, for the target that the unit which is there now names.  It is
 * also active as before; but starting it loads the permanent rules over
 * those until the next boot, and stopping it deletes the table.  So it is
 * started before the old files and rules come back, and it is only stopped
 * when there was no table: with one, there would be a moment without it, so
 * then it is stopped without deleting the table.
 * A unit that does not start shows on the page; what counts here are the
 * files and the rules.
 */
export const restoreState = (at = "") => `
failed=
systemctl daemon-reload || failed=1
if [ "$(cat "$dir/enabled" 2>/dev/null)" = enabled ]; then
    systemctl reenable ${UNIT} || failed=1
else
    systemctl disable ${UNIT} 2>/dev/null || true
fi
if [ "$(cat "$dir/active" 2>/dev/null)" = active ]; then
    systemctl start ${UNIT} 2>/dev/null || true
    if [ -e "$dir/transient" ]; then cp -a "$dir/transient" ${at}${TRANSIENT_FILE} || failed=1; fi
elif ! grep -q "^table inet ${TABLE} {" "$dir/table"; then
    systemctl stop ${UNIT} 2>/dev/null || true
elif systemctl -q is-active ${UNIT}; then
    # rules until the next boot only: the unit goes, the table stays
    keep=${at}/run/systemd/system/${UNIT}.d/zz-cockpit-nftables-keep.conf
    mkdir -p "\${keep%/*}"
    printf '[Service]\nExecStop=\n' > "$keep"
    systemctl daemon-reload || failed=1
    systemctl stop ${UNIT} 2>/dev/null || failed=1
    rm -f "$keep"
    rmdir "\${keep%/*}" 2>/dev/null || true
    systemctl daemon-reload || failed=1
fi
# Through a pipe: with SELinux, nft that a unit starts may not open a file
# below /run, and when it is given one as its input it reads nothing.
[ -r "$dir/table" ] && cat "$dir/table" | nft -f - || failed=1
[ -z "$failed" ]
`;

export interface Interface {
    name: string;
    addresses: string[];
    /* What this is a port of, such as a bridge or a bond.  Traffic arrives
     * there for the rules, never on the port. */
    master?: string;
}

/* The interfaces of the host and their addresses, from the kernel */
export async function listInterfaces(): Promise<Interface[]> {
    const output = await cockpit.spawn(["ip", "-j", "addr"], { err: "message" });
    const links: { ifname: string, master?: string, addr_info?: { local?: string }[] }[] = JSON.parse(output);
    return links.map(l => ({
        name: l.ifname,
        addresses: (l.addr_info ?? []).map(a => a.local ?? "").filter(Boolean),
        ...(l.master ? { master: l.master } : {}),
    }));
}

/* Does the host pass traffic on for others, such as guests? */
export function readForwarding(): Promise<boolean> {
    return cockpit.file("/proc/sys/net/ipv4/ip_forward").read()
            .then(content => content?.trim() == "1", () => false);
}

interface Endpoint { address: string, port: number, peer: string, link?: string }

/* What the browser shows is no good for this: behind a forwarded port or a
 * proxy, the page thinks that it is somewhere else.  The host knows better.
 * This prints both ends of the connections that Cockpit has now, and of the
 * SSH connection that this session came through, if any.  Without ss it
 * ends with NO_SS.
 */
export const NO_SS = 76;
const ENDPOINTS = `
command -v ss >/dev/null || exit ${NO_SS}
for port in $(systemctl show cockpit.socket --property=Listen --value | grep -o ':[0-9]*' | tr -d : | sort -u); do
    ss -Htn state established "sport = :$port" | awk '{ print $3, $4 }'
done
set -- $SSH_CONNECTION
[ $# -lt 4 ] || echo "[$3]:$4 [$1]:$2"
`;

/* Where connections that this page depends on arrive at the host */
async function sessionEndpoints(): Promise<Endpoint[]> {
    const output = await cockpit.spawn(["sh", "-c", ENDPOINTS], { err: "message" }).catch(ex => {
        if ((ex as cockpit.ProcessError).exit_status === NO_SS)
            throw new Error(_("The ss command of iproute is needed to see how this page is reached."));
        throw ex;
    });
    const endpoints: Endpoint[] = [];
    // IPv4 addresses come as IPv6 ones when the socket is for both
    // and an address that only counts on one interface has that after a "%"
    const split = (end: string) => end.slice(0, end.lastIndexOf(":")).replace(/^\[|\]$/g, "")
            .replace(/^::ffff:/, "")
            .split("%");
    for (const line of new Set(output.split("\n").filter(Boolean))) {
        const [local, peer = ""] = line.split(" ");
        const [address, link] = split(local);
        endpoints.push({ address, port: Number(local.slice(local.lastIndexOf(":") + 1)), peer: split(peer)[0], ...(link ? { link } : {}) });
    }
    return endpoints;
}

/* The interface that a connection arrives on.  Which interface has the
 * address that was called says nothing: the kernel takes a packet for any
 * of its addresses on any interface.  It is the one that the way back to
 * the other end leaves through, or the one that a link-local address names.
 * The way back is asked for from the address that was called, as rules for
 * routing may go by that, and without it when the kernel has no answer.
 */
async function arrivesOn({ address, peer, link }: Endpoint): Promise<string | null> {
    if (link)
        return link;
    for (const from of [["from", address], []]) {
        try {
            const [route] = JSON.parse(await cockpit.spawn(["ip", "-j", "route", "get", peer, ...from], { err: "ignore" }));
            if (typeof route?.dev == "string")
                return route.dev;
        } catch (ex) {
            logDebug("no route back to", peer, from, ex);
        }
    }
    return null;
}

/* What the check below has against a firewall.  The change can be made anyway. */
export class LockoutError extends Error {}

/* The undo only sees a firewall that shuts this page out where it can try a
 * new connection: the one that the page has is let through as an old one.
 * So such a firewall is not made in the first place, unless it is asked for
 * twice.  The host cannot tell which of the connections to Cockpit is the
 * one of this page, so all of them count; and what the rules in effect shut
 * out already, `inEffect`, is not held against a change.  When nothing can
 * be found out, that is said.
 */
export async function checkLockout(ruleset: Ruleset, inEffect?: Ruleset): Promise<void> {
    // a firewall that turns nothing away shuts nobody out
    if (!turnsAway(ruleset))
        return;

    const unknown = _("It could not be determined how this page is reached, so it is not known whether the change would block access to this page.");
    let endpoints;
    try {
        endpoints = await sessionEndpoints();
    } catch (ex) {
        throw new LockoutError(unknown + " " + errorMessage(ex));
    }
    if (endpoints.length == 0)
        throw new LockoutError(unknown);

    const links = new Map<string, Promise<string | null>>();
    for (const endpoint of endpoints) {
        const { address, port, peer } = endpoint;
        const key = `${peer} ${address} ${endpoint.link ?? ""}`;
        const lookup = links.get(key) ?? arrivesOn(endpoint);
        links.set(key, lookup);
        const link = await lookup;
        if (!link) {
            throw new LockoutError(cockpit.format(
                _("The interface that the connection from $0 to port $1 arrives through could not be determined, so it is not known whether the change would block access to this page."),
                peer, port));
        }
        const fate = blocks(ruleset, { link, address, port, peer });
        if (!fate || (inEffect && blocks(inEffect, { link, address, port, peer })))
            continue;
        const where = fate.rule === null
            ? cockpit.format(_("the policy of chain $0"), fate.chain)
            : cockpit.format(_("rule $0 of chain $1"), fate.rule + 1, fate.chain);
        throw new LockoutError(cockpit.format(
            _("A connection from $0 to port $1 arrives through $2, and $3 would stop it. If the connection is the one of this page, the change would block access to this page. Allow it with a rule before that first."),
            peer, port, link, where));
    }
}

/* Where a new connection to the Cockpit of this page goes, as Cockpit works
 * it out for its own; null when a new connection says nothing about this
 * host.  That is so when the page came through another host: logged in
 * there, with this host added to it or named at the login.
 */
export function probeUrl(): string | null {
    try {
        const url = cockpit.transport.uri("socket");
        if (cockpit.transport.host != "localhost" || /\/cockpit\+=[^/]*\/socket$/.test(url) || typeof WebSocket != "function")
            return null;
        return url;
    } catch (ex) {
        logDebug("no address for a new connection", ex);
        return null;
    }
}

/* How long a new connection may take, in seconds; less than the undo gives a probe */
const PROBE_TIMEOUT = 4;

/* Open a second connection to Cockpit and close it again.  A WebSocket is
 * always a connection of its own, where a request could use one that is
 * open already.
 */
export function probeConnection(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, "cockpit1");
        const done = (error?: Error) => {
            window.clearTimeout(timer);
            socket.onopen = socket.onerror = socket.onclose = null;
            socket.close();
            if (error)
                reject(error);
            else
                resolve();
        };
        const refused = () => done(new Error(_("A new connection to this host did not get through.")));
        const timer = window.setTimeout(refused, PROBE_TIMEOUT * 1000);
        socket.onopen = () => done();
        socket.onerror = socket.onclose = refused;
    });
}

/* nft has the last word on the rules.  Nothing has changed when this
 * fails, so there is nothing to undo.
 */
async function checkRuleset(ruleset: string): Promise<void> {
    const checked = RUN_DIR + "/zones.check";
    try {
        await cockpit.spawn(["mkdir", "-p", RUN_DIR], root);
        await cockpit.file(checked, { superuser: "require" }).replace(ruleset);
        await cockpit.spawn(["nft", "-c", "-f", checked], root);
    } catch (ex) {
        throw problemOf(ex) == "no-nft" ? new Error(NO_NFT()) : ex;
    } finally {
        await cockpit.spawn(["rm", "-f", checked], root).catch(() => null);
    }
}

/* The undo of a change of the firewall, and the units that it runs as */
const UNDO = { owner: "cockpit-nftables", name: "zones" };
const UNDO_UNITS = [".timer", ".service"].map(suffix => `${UNDO.owner}-${UNDO.name}-rollback${suffix}`);

export interface ApplyOptions {
    /* What the change was made from.  When the host has another firewall by now,
     * someone else has changed them and the change is refused. */
    from?: FirewallState;
    /* Make the change although it may shut this page out */
    force?: boolean;
}

/* Put a firewall into effect, permanently or until the next boot.  Like a change
 * to the network, this is undone when it cuts us off from the host; and
 * where the page can try, also when a new connection does not get through.
 */
export async function applyFirewall(ruleset: Ruleset, persistence: Persistence, { from, force = false }: ApplyOptions = {}): Promise<void> {
    const invalid = invalidRuleset(ruleset);
    if (invalid)
        throw new Error(invalid);

    const text = formatFile(ruleset);
    const empty = isEmpty(ruleset);

    await checkRuleset(text);

    // What the rules in effect shut out already is only known when their
    // rules are what this version makes of them, in the file and loaded.
    // Rules that someone changed may let in more than the file says.
    const inEffect = from?.active && !from.outdated && !from.unreadable && from.failure === null ? from : undefined;
    if (!force)
        await checkLockout(ruleset, inEffect && await tableMatches(formatModel(inEffect)) ? inEffect.ruleset : undefined);

    // Right before the change, so that a change of someone else is either
    // seen here or still waiting for its confirmation, which refuses this one
    if (from) {
        const now = await readFiles();
        if (now.readError !== null)
            throw new Error(cockpit.format(_("$0 could not be read, so the firewall is not changed: $1"), now.unreadable, now.readError));
        if (now.unreadable || formatModel(now) != formatModel(from) || (now.outdated && !from.outdated)) {
            // another firewall may also be a change that is about to be undone, such as the last try of the same dialog
            const undoing = await cockpit.spawn(["systemctl", "-q", "is-active", ...UNDO_UNITS], root).then(() => true, () => false);
            throw new Error(undoing
                ? _("An earlier change is still waiting to be confirmed or undone. Try again in 30 seconds.")
                : _("The firewall of this host has been changed in the meantime. Close this dialog to see them."));
        }
    }

    const url = probeUrl();

    await withRollback({
        ...UNDO,
        files: [PERMANENT_FILE, TRANSIENT_FILE, UNIT_FILE],
        save: saveState(),
        saveErrors: { [SAVE_INCOMPLETE]: cockpit.format(_("The rules of table inet $0 could not be saved completely"), TABLE) },
        restore: restoreState(),
        ...(url ? { probe: () => probeConnection(url) } : {}),
    }, async () => {
        await cockpit.spawn(["mkdir", "-p", RUN_DIR, "/etc/nftables"], root);

        if (persistence == "permanent") {
            await cockpit.spawn(["rm", "-f", TRANSIENT_FILE], root);
            if (empty) {
                await cockpit.spawn(["sh", "-c", DISABLE_UNIT], root);
            } else {
                await cockpit.file(PERMANENT_FILE, { superuser: "require" }).replace(text);
                await enableUnit();
                await cockpit.spawn(["systemctl", "reload-or-restart", UNIT], root);
                return;
            }
        } else {
            // No rules until the next boot only have to be written down when
            // there are permanent ones to stand in for
            const standsIn = !empty || await exists(PERMANENT_FILE);
            if (standsIn) {
                await cockpit.file(TRANSIENT_FILE, { superuser: "require" }).replace(text);
                await cockpit.spawn(["nft", "-f", TRANSIENT_FILE], root);
                return;
            }
            await cockpit.spawn(["rm", "-f", TRANSIENT_FILE], root);
        }

        await cockpit.spawn(["sh", "-c", `nft delete table inet ${TABLE} 2>/dev/null || true`], root);
    });
}

/*
 * Everything else that nftables has, to look at
 */

export interface FirewallChain { name: string, hook: string, type: string, policy: string, rules: number, counters: Count[] }
export interface FirewallTable { family: string, name: string, chains: FirewallChain[], rules: number, groups: number[] }

/* The tables of nftables; null without the access to read them */
export async function listTables(): Promise<FirewallTable[] | null> {
    let output;
    try {
        output = await cockpit.spawn(["nft", "-j", "list", "ruleset"], { err: "message", superuser: "require" });
    } catch (ex) {
        logDebug("cannot read the firewall", ex);
        const problem = problemOf(ex);
        if (problem == "no-access")
            return null;
        throw problem == "no-nft" ? new Error(NO_NFT()) : ex;
    }

    type Item = Record<string, { family: string, table?: string, name?: string, chain?: string, hook?: string, type?: string, policy?: string, expr?: { counter?: Count, log?: { group?: number } }[] }>;
    const items: Item[] = JSON.parse(output).nftables ?? [];
    const tables = new Map<string, FirewallTable>();
    const chains = new Map<string, FirewallChain>();

    for (const item of items) {
        if (item.table) {
            const t = item.table;
            tables.set(t.family + " " + t.name, { family: t.family, name: t.name ?? "", chains: [], rules: 0, groups: [] });
        } else if (item.chain) {
            const c = item.chain;
            const chain = { name: c.name ?? "", hook: c.hook ?? "", type: c.type ?? "", policy: c.policy ?? "", rules: 0, counters: [] };
            chains.set(`${c.family} ${c.table} ${c.name}`, chain);
            tables.get(c.family + " " + c.table)?.chains.push(chain);
        } else if (item.rule) {
            const r = item.rule;
            const table = tables.get(r.family + " " + r.table);
            const chain = chains.get(`${r.family} ${r.table} ${r.chain}`);
            if (table) {
                table.rules++;
                table.groups.push(...(r.expr ?? []).flatMap(e => e.log?.group ?? []));
            }
            if (chain) {
                chain.rules++;
                chain.counters.push(...(r.expr ?? []).flatMap(e => e.counter ?? []));
            }
        }
    }
    return [...tables.values()];
}

export function readTable(table: FirewallTable): Promise<string> {
    return cockpit.spawn(["nft", "list", "table", table.family, table.name], { err: "message", superuser: "require" });
}

/*
 * The firewall of builds before 0.6: table inet cockpit_machined, loaded at
 * boot by a unit of its own from a file of its own.  Nothing of the page
 * uses it any more.
 */

const LEGACY_FILES = ["/etc/nftables/cockpit-machined.nft", "/etc/systemd/system/cockpit-machined-firewall.service"];

/* Is anything of the old firewall left: its table, its file or its unit? */
export async function legacyFirewallLeft(tables: FirewallTable[] | null | undefined): Promise<boolean> {
    if (tables?.some(t => t.family == "inet" && t.name == "cockpit_machined"))
        return true;
    if (!tables)
        return false;
    try {
        const found = await cockpit.spawn(["sh", "-c", 'for f; do [ ! -e "$f" ] || echo "$f"; done', "sh", ...LEGACY_FILES],
                                          { err: "ignore", superuser: "try" });
        return found.trim() != "";
    } catch {
        return false;
    }
}

/* Stops and removes the old firewall.  What it let through or kept out is
 * then up to the rules of this page, or nobody. */
export async function removeLegacyFirewall(): Promise<void> {
    await cockpit.spawn(["sh", "-ec", `
systemctl disable --now cockpit-machined-firewall.service 2>/dev/null || true
rm -f -- "$@"
systemctl daemon-reload
rm -f /run/cockpit-machined/firewall.nft
if nft list table inet cockpit_machined >/dev/null 2>&1; then nft delete table inet cockpit_machined; fi
`, "sh", ...LEGACY_FILES], root);
}
