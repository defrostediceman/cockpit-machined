/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Changes that can cut the connection to the host are undone by the host
 * itself, as the Networking page of Cockpit does with NetworkManager: a
 * timer puts the old state back, unless this page reaches the host again in
 * time to stop it.
 */

import cockpit from 'cockpit';

import { errorMessage, logDebug } from './util';

const _ = cockpit.gettext;

/* A change stays for good, or until the next boot */
export type Persistence = "permanent" | "transient";

/* How long a change may cut us off before it is undone, in seconds */
const ROLLBACK_AFTER = 30;
/* How long the probe of a change may take, in seconds */
const PROBE_TIMEOUT = 5;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };

export interface Rollback {
    /* The package that the change is for, and what kind of change: they name
     * the timer and where the old state is kept.  One change at a time for each.
     */
    owner: string;
    name: string;
    /* The files that the change may write or remove */
    files: string[];
    /* Shell that saves more than files; "$dir" is where to.  It may end with
     * a status of 80 or more to say why it could not, see saveErrors.
     */
    save?: string;
    /* What those statuses of `save` mean, in words for the page */
    saveErrors?: Record<number, string>;
    /* Shell that makes the old files take effect again, after they are back.
     * When it ends with a failure, what was saved is kept, also in
     * /run/OWNER/NAME-rollback.failed/ID, and the unit of the undo fails, for
     * the journal to show.  It is not run again for that change.
     */
    restore: string;
    /* A look at the host that the connection of this page cannot give, such
     * as whether a new connection still gets through.  It runs once the
     * change is made and the host still answers, before the undo is called
     * off.  When it fails, or takes more than a few seconds, the undo stays
     * armed and the change is reported as being undone, with its message.
     */
    probe?: () => Promise<void>;
}

const unit = (rollback: Rollback) => `${rollback.owner}-${rollback.name}-rollback`;
const dir = (rollback: Rollback, base: string) => `${base}/${rollback.owner}/${rollback.name}-rollback`;

/* How the scripts below end, apart from 0 and what a failure gives */
const BUSY = 75;
const UNDONE = 76;
const RESTORE_FAILED = 77;
const UNKNOWN = 78;

/* Each change has an id of its own, so that a page that comes late, or
 * another browser, cannot confirm or undo a change that is not its own.
 * The prepare script is given it as $ROLLBACK_ID, and makes one itself
 * without; the confirm script has it written in.  The last id made for a
 * change is what confirmScript() takes when it is not given one.
 */
const lastIds = new WeakMap<Rollback, string>();

export function newChangeId(rollback: Rollback): string {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    const id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    lastIds.set(rollback, id);
    return id;
}

function lastId(rollback: Rollback): string {
    const id = lastIds.get(rollback);
    if (!id)
        throw new Error("no change was prepared");
    return id;
}

/* Where the host keeps it all, below `base`:
 *   DIR                 the old state of the change that is being made, or
 *                       of the last one that could not be put back: its
 *                       "id", the "paths" that were saved, as 1, 2, ..., the
 *                       "restore" script, and "armed" once the timer is
 *   DIR.lock            taken by every script here, one at a time
 *   DIR.changes/ID      what became of the recent changes: undone (or begun
 *                       to be), failed, or confirmed
 *   DIR.failed/ID       the old state of a change that could not be put back,
 *                       until the next boot
 * The lock is not handed on to the hooks: what they start must not hold it.
 */
const lock = (rollback: Rollback, base: string) => `
dir=${dir(rollback, base)}
mkdir -p "\${dir%/*}"
exec 9>>"$dir.lock"
flock 9
`;

/* Puts the old state back.  This is what the timer runs, and the page when a
 * change failed, with "locked" as the argument as it holds the lock already.
 * "$dir.changes/ID" tells that it has begun, for a page that comes to
 * confirm the change after all.  Without the list of what was saved there is
 * nothing to do: the change was confirmed, or is undone already.  What could
 * not be put back is kept, and not tried again.  `base` is where the state
 * is kept, for tests.
 */
export const restoreScript = (rollback: Rollback, base = "/run") => `
dir=${dir(rollback, base)}
if [ "\${1-}" != locked ]; then
    mkdir -p "\${dir%/*}"
    exec 9>>"$dir.lock"
    flock 9
fi
[ -e "$dir/paths" ] || exit 0
id=$(cat "$dir/id")
[ "$(cat "$dir.changes/$id" 2>/dev/null)" != failed ] || exit 0
mkdir -p "$dir.changes"
echo undone > "$dir.changes/$id"
failed=
i=0
while IFS= read -r path; do
    i=$((i + 1))
    rm -f -- "$path" || failed=1
    if [ -e "$dir/$i" ] || [ -L "$dir/$i" ]; then
        { mkdir -p -- "\${path%/*}" && cp -a -- "$dir/$i" "$path"; } || failed=1
    fi
done < "$dir/paths"
( :
${rollback.restore}
) 9>&- || failed=1
if [ -n "$failed" ]; then
    mkdir -p -m 700 "$dir.failed"
    rm -rf "$dir.failed/$id"
    cp -a "$dir" "$dir.failed/$id" || rm -rf "$dir.failed/$id"
    echo failed > "$dir.changes/$id"
    # the page says so itself
    [ "\${1-}" = locked ] || echo "The old state could not be put back completely. What was saved is kept in $dir.failed/$id." >&2
    exit 1
fi
rm -rf "$dir"
`;

/* Saves the old state and arms the undo.  Arguments: the restore script, and
 * the files.  An earlier change that is still waiting for its confirmation,
 * or being undone, is left alone: taking its timer away would leave it
 * without an undo.  The old state of an earlier change that was armed but
 * neither confirmed nor put back is kept, as when its undo was cut short.
 */
export const prepareScript = (rollback: Rollback, base = "/run") => `
id=\${ROLLBACK_ID:-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')}
case "$id" in ""|*[!0-9a-f]*) echo "Not the id of a change: $id" >&2; exit 1;; esac
${lock(rollback, base)}
unit=${unit(rollback)}
if systemctl -q is-active "$unit.timer" "$unit.service"; then exit ${BUSY}; fi
systemctl reset-failed "$unit.timer" "$unit.service" 2>/dev/null || true
if [ -e "$dir/armed" ] && [ -s "$dir/id" ]; then
    old=$(cat "$dir/id")
    if [ ! -e "$dir.failed/$old" ]; then
        mkdir -p -m 700 "$dir.failed"
        mv "$dir" "$dir.failed/$old"
    fi
fi
rm -rf "$dir"
mkdir -p -m 700 "$dir" "$dir.changes"
find "$dir.changes" -type f -mmin +60 -delete 2>/dev/null || true
printf '%s' "$id" > "$dir/id"
printf '%s' "$1" > "$dir/restore"
shift
i=0
: > "$dir/paths"
for path; do
    i=$((i + 1))
    printf '%s\\n' "$path" >> "$dir/paths"
    if [ -e "$path" ] || [ -L "$path" ]; then cp -a -- "$path" "$dir/$i"; fi
done
( :
${rollback.save ?? ""}
) 9>&-
systemd-run --quiet --unit="$unit" --on-active=${ROLLBACK_AFTER} --timer-property=AccuracySec=1s sh "$dir/restore"
: > "$dir/armed"
`;

/* What the page does once the change is made, each in one go so that half
 * of it cannot be taken for the whole, and only for its own change.
 * Argument:
 *   check    has the undo begun?
 *   outcome  has the undo ended, and how?
 *   confirm  call the undo off and forget the old state; when the change was
 *            confirmed already, an earlier try got through and only its
 *            answer was lost
 *   undo     put the old state back now, unless the timer got there first;
 *            a restore that failed before is not tried again
 * A change that the host does not know, or knows only as confirmed when it
 * is to be undone, ends with ${UNKNOWN}, and nothing is touched.
 */
export const confirmScript = (rollback: Rollback, base = "/run", id = lastId(rollback)) => `
id=${id}
${lock(rollback, base)}
unit=${unit(rollback)}
outcome=$(cat "$dir.changes/$id" 2>/dev/null) || outcome=
ours() { [ "$(cat "$dir/id" 2>/dev/null)" = "$id" ]; }
case "$outcome" in
undone)
    exit ${UNDONE}
    ;;
failed)
    exit ${RESTORE_FAILED}
    ;;
confirmed)
    if [ "$1" = undo ]; then exit ${UNKNOWN}; fi
    exit 0
    ;;
esac
ours || exit ${UNKNOWN}
case "$1" in
check)
    if systemctl -q is-active "$unit.service"; then exit ${UNDONE}; fi
    ;;
outcome)
    # not undone yet, nor confirmed: the record above says it once it is
    ;;
confirm)
    systemctl stop "$unit.timer" 2>/dev/null || true
    if systemctl -q is-active "$unit.service"; then exit ${UNDONE}; fi
    echo confirmed > "$dir.changes/$id"
    rm -rf "$dir"
    ;;
undo)
    # this has to finish, also when the page goes away
    trap '' HUP TERM
    systemctl stop "$unit.timer" 2>/dev/null || true
    if systemctl -q is-active "$unit.service"; then exit ${UNDONE}; fi
    sh "$dir/restore" locked || exit ${RESTORE_FAILED}
    ;;
esac
`;

/* A change that failed, and whose old state could not be put back either */
export class RestoreError extends Error {
    /* why the change failed */
    failure: unknown;
    /* why the old state could not be put back */
    restoreError: unknown;
    /* where on the host what was saved is kept */
    kept: string;

    constructor(failure: unknown, restoreError: unknown, kept: string) {
        const why = restoreError ? errorMessage(restoreError) : "";
        super([
            errorMessage(failure),
            why ? cockpit.format(_("Putting the old state back failed as well: $0"), why) : _("Putting the old state back failed as well."),
            cockpit.format(_("What was saved is kept on the host in $0."), kept),
            _("No undo is armed anymore, and it is not tried again by itself."),
        ].join(" "));
        this.name = "RestoreError";
        this.failure = failure;
        this.restoreError = restoreError;
        this.kept = kept;
    }
}

const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

const exitStatus = (ex: unknown) => ex && typeof ex == "object" && "exit_status" in ex ? ex.exit_status : null;

/* The changes that this page is making now */
const inFlight = new Set<string>();

/* Make a change with the undo armed.  When the change itself fails, the old
 * state is put back right away and the failure is passed on.
 */
export async function withRollback(rollback: Rollback, change: () => Promise<void>): Promise<void> {
    if (inFlight.has(unit(rollback)))
        throw new Error(_("Another change is being made. Wait until it is done."));
    inFlight.add(unit(rollback));
    try {
        await changeWithRollback(rollback, change);
    } finally {
        inFlight.delete(unit(rollback));
    }
}

async function changeWithRollback(rollback: Rollback, change: () => Promise<void>): Promise<void> {
    const id = newChangeId(rollback);
    try {
        await cockpit.spawn(["sh", "-ec", prepareScript(rollback), "sh", restoreScript(rollback), ...rollback.files],
                            { ...root, environ: [`ROLLBACK_ID=${id}`] });
    } catch (ex) {
        if (exitStatus(ex) === BUSY)
            throw new Error(_("An earlier change is still waiting to be confirmed or undone. Try again in half a minute."));
        const status = exitStatus(ex);
        const saveError = typeof status == "number" && status >= 80 ? rollback.saveErrors?.[status] : undefined;
        throw saveError ? new Error(saveError) : ex;
    }

    let failure: unknown = null;
    try {
        await change();
    } catch (ex) {
        failure = ex;
    }

    const confirm = (step: string) => cockpit.spawn(["sh", "-c", confirmScript(rollback, "/run", id), "sh", step], root);
    const cut = () => new Error(_("The change cut the connection to the host and was undone."));
    const restoreFailed = (ex: unknown) =>
        // only the undo of the page says why; the timer's says it in the journal
        new RestoreError(failure ?? new Error(_("The change cut the connection to the host.")), failure ? ex : null,
                         `${dir(rollback, "/run")}.failed/${id}`);

    // Are we still there?  Give the change a moment to take effect first.
    await sleep(2000);
    const deadline = Date.now() + (ROLLBACK_AFTER - 5) * 1000;
    let probed = failure !== null || !rollback.probe;
    for (;;) {
        try {
            if (!probed) {
                await confirm("check");
                probed = true;
                await probe(rollback);
            }
            await confirm(failure ? "undo" : "confirm");
            break;
        } catch (ex) {
            if (ex instanceof ProbeError)
                throw await undoOutcome(confirm, ex, restoreFailed);
            if (exitStatus(ex) === UNDONE)
                throw cut();
            if (exitStatus(ex) === RESTORE_FAILED)
                throw restoreFailed(ex);
            if (exitStatus(ex) === UNKNOWN)
                throw new Error(_("The host does not know of this change anymore. Check that the settings are as they should be."));
            logDebug("host not reached", ex);
            if (Date.now() > deadline)
                throw cut();
            await sleep(2000);
        }
    }
    if (failure)
        throw failure;
}

/* The probe found the host unreachable over a new connection, so the timer
 * is left to undo the change.  This one may still get through: wait for the
 * timer and say how the undo went, as far as it can be known. */
async function undoOutcome(confirm: (step: string) => Promise<string>, probeError: ProbeError,
    restoreFailed: (ex: unknown) => Error): Promise<Error> {
    const deadline = Date.now() + (ROLLBACK_AFTER + 30) * 1000;
    while (Date.now() < deadline) {
        await sleep(3000);
        try {
            await confirm("check");
        } catch (ex) {
            if (exitStatus(ex) === RESTORE_FAILED)
                return restoreFailed(ex);
            if (exitStatus(ex) === UNDONE) {
                // UNDONE also while the undo still runs; only the record is final
                try {
                    await confirm("outcome");
                } catch (ex2) {
                    if (exitStatus(ex2) === RESTORE_FAILED)
                        return restoreFailed(ex2);
                    if (exitStatus(ex2) === UNDONE)
                        return new Error(cockpit.format(_("The change was undone. $0"), probeError.message));
                }
                continue;
            }
            if (exitStatus(ex) === UNKNOWN)
                break;
            logDebug("host not reached", ex);
        }
    }
    return new Error(cockpit.format(_("The change is being undone. $0"), probeError.message));
}

class ProbeError extends Error {}

async function probe(rollback: Rollback): Promise<void> {
    let timer = 0;
    try {
        await Promise.race([
            rollback.probe?.(),
            new Promise((_resolve, reject) => {
                timer = window.setTimeout(() => reject(new Error(_("The host took too long to answer."))), PROBE_TIMEOUT * 1000);
            }),
        ]);
    } catch (ex) {
        throw new ProbeError(errorMessage(ex));
    } finally {
        window.clearTimeout(timer);
    }
}
