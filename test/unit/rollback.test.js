/* The undo of changes that can cut the connection: the scripts that save and
 * put back the old state, run for real in a temporary directory with stand-ins
 * for systemctl and systemd-run, and the confirmation of a change by the page,
 * with the stub for cockpit and a clock that the test moves.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import { RestoreError, confirmScript, newChangeId, prepareScript, restoreScript, withRollback } from '../../src/shared/rollback.ts';

const stub = globalThis.cockpitStub;

/*
 * The scripts
 */

/* systemctl knows of a timer and a service that are active when the files
 * "timer" and "service" are there, and systemd-run arms the timer.  Both
 * write down how they were called.
 */
const SYSTEMCTL = `#!/bin/sh
echo "systemctl $*" >> "$STUB/log"
case "$*" in
*is-active*)
    case "$*" in *.timer*) [ ! -e "$STUB/timer" ] || exit 0;; esac
    case "$*" in *.service*) [ ! -e "$STUB/service" ] || exit 0;; esac
    exit 3
    ;;
stop*)
    [ -e "$STUB/timer" ] || { echo "Unit not loaded." >&2; exit 5; }
    rm "$STUB/timer"
    ;;
esac
`;

const SYSTEMD_RUN = `#!/bin/sh
echo "systemd-run $*" >> "$STUB/log"
: > "$STUB/timer"
`;

let tmp;
let rollback;

function sh(script, ...args) {
    return shWith({}, script, ...args);
}

function shWith(env, script, ...args) {
    const result = spawnSync("sh", ["-ec", script, "sh", ...args], {
        encoding: "utf8",
        env: { PATH: `${tmp}/bin:${process.env.PATH}`, STUB: `${tmp}/stub`, ...env },
    });
    return { status: result.status, stderr: result.stderr };
}

const state = () => `${tmp}/run/cmtest/change-rollback`;
const log = () => fs.existsSync(`${tmp}/stub/log`)
    ? fs.readFileSync(`${tmp}/stub/log`, "utf8").trim()
            .split("\n")
    : [];
const hookRuns = () => fs.existsSync(`${tmp}/hook`) ? fs.readFileSync(`${tmp}/hook`, "utf8").length : 0;
/* as the page does it: confirmScript() is for this change from now on */
const prepare = (...files) => shWith({ ROLLBACK_ID: newChangeId(rollback) },
                                     prepareScript(rollback, `${tmp}/run`), restoreScript(rollback, `${tmp}/run`), ...files);
const restore = () => sh(`sh "${state()}/restore"`);
const confirm = step => sh(confirmScript(rollback, `${tmp}/run`), step);
const mode = file => (fs.lstatSync(file).mode & 0o777).toString(8);
/* The id of the change that is being made, and what became of one */
const currentId = () => fs.readFileSync(`${state()}/id`, "utf8");
const outcome = id => fs.existsSync(`${state()}.changes/${id}`) ? fs.readFileSync(`${state()}.changes/${id}`, "utf8").trim() : null;
const kept = id => `${state()}.failed/${id}`;

describe("the scripts of the undo", () => {
    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-rollback-"));
        for (const d of ["bin", "stub", "run", "etc"])
            fs.mkdirSync(`${tmp}/${d}`);
        fs.writeFileSync(`${tmp}/bin/systemctl`, SYSTEMCTL, { mode: 0o755 });
        fs.writeFileSync(`${tmp}/bin/systemd-run`, SYSTEMD_RUN, { mode: 0o755 });
        rollback = { owner: "cmtest", name: "change", files: [], restore: `printf x >> "${tmp}/hook"` };
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    test("put back what the change wrote, removed and made", () => {
        const etc = `${tmp}/etc`;
        const changed = `${etc}/changed.conf`;
        const removed = `${etc}/with a space/removed.conf`;
        const made = `${etc}/made.d/made.conf`;
        const untouched = `${etc}/untouched.conf`;
        const masked = `${etc}/masked.conf`;
        const dangling = `${etc}/dangling.conf`;
        const unmasked = `${etc}/unmasked.conf`;
        fs.writeFileSync(changed, "old\n", { mode: 0o640 });
        fs.chmodSync(changed, 0o640);
        fs.mkdirSync(`${etc}/with a space`);
        fs.writeFileSync(removed, "kept\n");
        fs.writeFileSync(untouched, "same\n");
        fs.symlinkSync("/dev/null", masked);
        fs.symlinkSync("/nonexistent/cmtest", dangling);
        fs.writeFileSync(unmasked, "a file\n");

        assert.deepEqual(prepare(changed, removed, made, untouched, masked, dangling, unmasked), { status: 0, stderr: "" });
        assert.equal(mode(state()), "700");
        assert.equal(fs.readFileSync(`${state()}/paths`, "utf8"), [changed, removed, made, untouched, masked, dangling, unmasked].join("\n") + "\n");
        const id = currentId();
        assert.match(id, /^[0-9a-f]{32}$/);
        assert.match(log().at(-1), /^systemd-run --quiet --unit=cmtest-change-rollback --on-active=30 --timer-property=AccuracySec=1s sh .*\/change-rollback\/restore$/);

        // the change
        fs.writeFileSync(changed, "new\n");
        fs.chmodSync(changed, 0o600);
        fs.rmSync(`${etc}/with a space`, { recursive: true });
        fs.mkdirSync(`${etc}/made.d`);
        fs.writeFileSync(made, "new\n");
        fs.rmSync(masked);
        fs.writeFileSync(masked, "not masked anymore\n");
        fs.rmSync(dangling);
        fs.rmSync(unmasked);
        fs.symlinkSync("/dev/null", unmasked);

        assert.deepEqual(restore(), { status: 0, stderr: "" });
        assert.equal(fs.readFileSync(changed, "utf8"), "old\n");
        assert.equal(mode(changed), "640");
        assert.equal(fs.readFileSync(removed, "utf8"), "kept\n");
        assert.equal(fs.existsSync(made), false);
        assert.equal(fs.readFileSync(untouched, "utf8"), "same\n");
        assert.equal(fs.readlinkSync(masked), "/dev/null");
        assert.equal(fs.readlinkSync(dangling), "/nonexistent/cmtest");
        assert.equal(fs.lstatSync(unmasked).isSymbolicLink(), false);
        assert.equal(fs.readFileSync(unmasked, "utf8"), "a file\n");
        assert.equal(hookRuns(), 1);
        assert.equal(fs.existsSync(state()), false);
        assert.equal(outcome(id), "undone");
        // a directory that the change made stays, empty
        assert.deepEqual(fs.readdirSync(`${etc}/made.d`), []);

        // without the list of what was saved, there is nothing left to do
        assert.deepEqual(sh(restoreScript(rollback, `${tmp}/run`)), { status: 0, stderr: "" });
        assert.equal(hookRuns(), 1);
    });

    test("save more than files, and put it back with the hook", () => {
        rollback.save = `echo saved > "$dir/more"`;
        rollback.restore = `cp "$dir/more" "${tmp}/more"`;
        assert.equal(prepare().status, 0);
        assert.equal(restore().status, 0);
        assert.equal(fs.readFileSync(`${tmp}/more`, "utf8"), "saved\n");
    });

    test("a save that fails ends the prepare with its status", () => {
        rollback.save = `exit 80`;
        assert.equal(prepare().status, 80);
    });

    test("a restore that fails keeps what was saved and says so", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        rollback.restore = `printf x >> "${tmp}/hook"\nfalse`;
        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "new\n");

        const id = currentId();

        // the timer runs out
        fs.rmSync(`${tmp}/stub/timer`);
        const result = restore();
        assert.equal(result.status, 1);
        assert.equal(result.stderr, `The old state could not be put back completely. What was saved is kept in ${kept(id)}.\n`);
        // the files are back all the same
        assert.equal(fs.readFileSync(file, "utf8"), "old\n");
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");
        assert.equal(mode(`${state()}.failed`), "700");
        assert.equal(outcome(id), "failed");
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "old\n");
        // and it is not tried again
        assert.deepEqual(sh(restoreScript(rollback, `${tmp}/run`)), { status: 0, stderr: "" });
        assert.equal(hookRuns(), 1);

        // the next change starts afresh, and what was kept stays
        rollback.restore = "true";
        fs.writeFileSync(file, "next\n");
        assert.equal(prepare(file).status, 0);
        assert.notEqual(currentId(), id);
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "next\n");
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");
    });

    test("a file that cannot be put back fails the restore", () => {
        const file = `${tmp}/etc/dir/file.conf`;
        fs.mkdirSync(`${tmp}/etc/dir`);
        fs.writeFileSync(file, "old\n");
        assert.equal(prepare(file).status, 0);
        // a file where the directory was
        fs.rmSync(`${tmp}/etc/dir`, { recursive: true });
        fs.writeFileSync(`${tmp}/etc/dir`, "in the way\n");

        const id = currentId();
        assert.equal(restore().status, 1);
        assert.equal(hookRuns(), 1);
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");
    });

    test("an earlier change that waits for its confirmation is left alone", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "first\n");
        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "second\n");

        const calls = log().length;
        assert.equal(prepare(file).status, 75);
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "first\n");
        assert.deepEqual(log().slice(calls), ["systemctl -q is-active cmtest-change-rollback.timer cmtest-change-rollback.service"]);

        // also while its undo runs
        fs.rmSync(`${tmp}/stub/timer`);
        fs.writeFileSync(`${tmp}/stub/service`, "");
        assert.equal(prepare(file).status, 75);
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "first\n");
    });

    test("confirm: the timer is stopped and the old state forgotten", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "new\n");

        assert.equal(confirm("check").status, 0);
        assert.equal(fs.existsSync(`${tmp}/stub/timer`), true);
        assert.equal(confirm("confirm").status, 0);
        assert.equal(fs.existsSync(`${tmp}/stub/timer`), false);
        assert.equal(fs.existsSync(state()), false);
        assert.equal(fs.readFileSync(file, "utf8"), "new\n");
        assert.equal(hookRuns(), 0);
        // once more, as when the first answer was lost: confirmed still
        assert.equal(confirm("confirm").status, 0);
    });

    test("confirm: too late when the undo has begun", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "new\n");

        // the timer runs out
        fs.rmSync(`${tmp}/stub/timer`);
        fs.writeFileSync(`${tmp}/stub/service`, "");
        assert.equal(confirm("check").status, 76);
        assert.equal(confirm("confirm").status, 76);
        assert.equal(fs.existsSync(state()), true);
        assert.equal(restore().status, 0);
        fs.rmSync(`${tmp}/stub/service`);

        assert.equal(confirm("check").status, 76);
        assert.equal(confirm("confirm").status, 76);
        assert.equal(fs.readFileSync(file, "utf8"), "old\n");
    });

    test("undo: by the page, unless the timer got there first", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "new\n");

        assert.equal(confirm("undo").status, 0);
        assert.equal(fs.existsSync(`${tmp}/stub/timer`), false);
        assert.equal(fs.readFileSync(file, "utf8"), "old\n");
        assert.equal(hookRuns(), 1);
        assert.equal(fs.existsSync(state()), false);

        assert.equal(confirm("undo").status, 76);
        assert.equal(hookRuns(), 1);
    });

    test("a late confirm must leave the next change in a different browser armed", () => {
        const file = tmp + "/etc/test.conf";
        fs.writeFileSync(file, "a");
        assert.equal(prepare(file).status, 0);
        const first = confirmScript(rollback, tmp + "/run");
        fs.writeFileSync(file, "b");
        // The first confirm succeeds but its reply gets lost.
        assert.equal(sh(first, "confirm").status, 0);
        // Another browser makes a new change before that confirm is retried.
        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "c");
        sh(first, "confirm");
        assert.ok(fs.existsSync(tmp + "/stub/timer"), "the second timer should stay armed");
        assert.equal(fs.readFileSync(state() + "/1", "utf8"), "b");
    });

    test("undo: a restore that fails is told apart, is not tried again, and what was saved is kept", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        rollback.restore = `printf x >> "${tmp}/hook"; echo "nft: no such table" >&2; false`;
        assert.equal(prepare(file).status, 0);
        const id = currentId();
        fs.writeFileSync(file, "new\n");

        // the page says itself where it is kept
        assert.deepEqual(confirm("undo"), { status: 77, stderr: "nft: no such table\n" });
        assert.equal(fs.existsSync(`${tmp}/stub/timer`), false);
        assert.equal(hookRuns(), 1);
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");

        // the answer was lost, and the page asks again
        assert.equal(confirm("undo").status, 77);
        // and a page that only checks or confirms learns it too
        assert.equal(confirm("check").status, 77);
        assert.equal(confirm("confirm").status, 77);
        assert.equal(confirm("outcome").status, 77);
        assert.equal(hookRuns(), 1);

        // a later change leaves it where it is
        rollback.restore = "true";
        assert.equal(prepare(file).status, 0);
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "old\n");
    });

    test("a timed undo whose restore fails is not told as undone", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        rollback.restore = "false";
        assert.equal(prepare(file).status, 0);
        const id = currentId();
        fs.writeFileSync(file, "new\n");

        // nothing final yet
        assert.equal(confirm("outcome").status, 0);
        // the timer runs out and the restore fails
        fs.rmSync(`${tmp}/stub/timer`);
        restore();
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");
        for (const step of ["check", "confirm", "outcome", "undo"])
            assert.equal(confirm(step).status, 77, step);
    });

    test("an undo that was cut short: what was saved is kept by the next change", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        assert.equal(prepare(file).status, 0);
        const id = currentId();
        // the timer ran out and its undo was killed half way
        fs.rmSync(`${tmp}/stub/timer`);
        fs.writeFileSync(file, "half\n");

        assert.equal(prepare(file).status, 0);
        assert.equal(fs.readFileSync(`${kept(id)}/1`, "utf8"), "old\n");
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "half\n");
    });

    test("the id of a change: made by the host when not given, and only of hex digits", () => {
        assert.equal(sh(prepareScript(rollback, `${tmp}/run`), restoreScript(rollback, `${tmp}/run`)).status, 0);
        assert.match(currentId(), /^[0-9a-f]{32}$/);
        fs.rmSync(`${tmp}/stub/timer`);
        assert.equal(restore().status, 0);

        const result = shWith({ ROLLBACK_ID: "../x" }, prepareScript(rollback, `${tmp}/run`), restoreScript(rollback, `${tmp}/run`));
        assert.equal(result.status, 1);
        assert.equal(fs.existsSync(state()), false);
    });

    test("a prepare that did not get as far as the timer is not kept", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        rollback.save = "false";
        assert.equal(prepare(file).status, 1);
        const id = currentId();
        rollback.save = "";
        assert.equal(prepare(file).status, 0);
        assert.equal(fs.existsSync(kept(id)), false);
    });

    test("a late confirm: the next change is still undone when its time runs out", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "a");
        assert.equal(prepare(file).status, 0);
        const first = confirmScript(rollback, `${tmp}/run`);
        fs.writeFileSync(file, "b");
        assert.equal(sh(first, "confirm").status, 0);

        assert.equal(prepare(file).status, 0);
        fs.writeFileSync(file, "c");
        const calls = log().length;
        assert.equal(sh(first, "confirm").status, 0);
        assert.equal(sh(first, "check").status, 0);
        // a late undo of the first is no undo of the second
        assert.equal(sh(first, "undo").status, 78);
        assert.deepEqual(log().slice(calls), []);
        assert.equal(hookRuns(), 0);

        fs.rmSync(`${tmp}/stub/timer`);
        assert.equal(restore().status, 0);
        assert.equal(fs.readFileSync(file, "utf8"), "b");
        assert.equal(hookRuns(), 1);
    });

    test("a late undo leaves the next change in a different browser alone", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "a");
        assert.equal(prepare(file).status, 0);
        const first = confirmScript(rollback, `${tmp}/run`);
        fs.writeFileSync(file, "b");
        // the undo works, but its answer is lost
        assert.equal(sh(first, "undo").status, 0);
        assert.equal(fs.readFileSync(file, "utf8"), "a");

        assert.equal(prepare(file).status, 0);
        const second = currentId();
        fs.writeFileSync(file, "c");
        assert.equal(sh(first, "undo").status, 76);
        assert.equal(sh(first, "confirm").status, 76);
        assert.equal(hookRuns(), 1);
        assert.ok(fs.existsSync(`${tmp}/stub/timer`));
        assert.equal(currentId(), second);
        assert.equal(fs.readFileSync(file, "utf8"), "c");
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "a");
    });

    test("a change that the host does not know is not touched", () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        assert.equal(prepare(file).status, 0);
        const other = sh(confirmScript(rollback, `${tmp}/run`, "0123456789abcdef0123456789abcdef"), "confirm");
        assert.equal(other.status, 78);
        assert.ok(fs.existsSync(`${tmp}/stub/timer`));
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "old\n");
    });

    test("two browsers that prepare at the same time: one of them waits for the other", async () => {
        const file = `${tmp}/etc/file.conf`;
        fs.writeFileSync(file, "old\n");
        // a slow systemd-run, so that both would have found no timer
        fs.writeFileSync(`${tmp}/bin/systemd-run`, SYSTEMD_RUN.replace("\n", "\nsleep 0.3\n"), { mode: 0o755 });
        const run = () => new Promise(resolve => {
            const child = spawn("sh", ["-ec", prepareScript(rollback, `${tmp}/run`), "sh", restoreScript(rollback, `${tmp}/run`), file], {
                env: { PATH: `${tmp}/bin:${process.env.PATH}`, STUB: `${tmp}/stub`, ROLLBACK_ID: newChangeId(rollback) },
            });
            child.on("close", resolve);
        });
        const statuses = await Promise.all([run(), run()]);
        assert.deepEqual(statuses.sort(), [0, 75]);
        assert.equal(log().filter(line => line.startsWith("systemd-run")).length, 1);
        assert.equal(fs.readFileSync(`${state()}/1`, "utf8"), "old\n");
    });
});

/*
 * The page
 */

const PROBLEM = "The change cut the connection to the host and was undone.";

/* Let a promise come to its end while the clock is moved on, one second at
 * a time; `elapsed` is how long it took.
 */
async function settle(promise) {
    let result = null;
    promise.then(value => { result = { value } }, error => { result = { error } });
    let elapsed = 0;
    for (;;) {
        // what is ready now, before time goes on
        for (let i = 0; i < 20; i++)
            await new Promise(resolve => setImmediate(resolve));
        if (result || elapsed > 120000)
            return { ...result, elapsed };
        mock.timers.tick(1000);
        elapsed += 1000;
    }
}

/* What the page asked of the host, in short: "prepare", and the steps of
 * the confirmation
 */
const asked = () => stub.spawns.map(({ argv }) => argv[1] == "-ec" ? "prepare" : argv.at(-1));

/* The id of the change that a spawn is for */
const changeId = ({ argv, options }) => argv[1] == "-ec"
    ? options.environ.find(e => e.startsWith("ROLLBACK_ID=")).slice(12)
    : argv[2].match(/^id=([0-9a-f]+)$/m)[1];

describe("withRollback", () => {
    const change = { owner: "cmtest", name: "change", files: ["/etc/cmtest/a", "/etc/cmtest/b"], restore: "true" };

    beforeEach(() => {
        stub.reset();
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
    });

    afterEach(() => mock.timers.reset());

    test("a change that works is confirmed", async () => {
        let changed = 0;
        const { error, elapsed } = await settle(withRollback(change, async () => { changed = stub.spawns.length }));
        assert.equal(error, undefined);
        // the undo was armed before the change, and the host was given a moment
        assert.equal(changed, 1);
        assert.equal(elapsed, 2000);
        assert.deepEqual(asked(), ["prepare", "confirm"]);

        const [prepare, confirm] = stub.spawns;
        const id = changeId(prepare);
        assert.match(id, /^[0-9a-f]{32}$/);
        assert.deepEqual(prepare.argv, ["sh", "-ec", prepareScript(change), "sh", restoreScript(change), "/etc/cmtest/a", "/etc/cmtest/b"]);
        assert.deepEqual(prepare.options.environ, [`ROLLBACK_ID=${id}`]);
        assert.deepEqual(confirm.argv, ["sh", "-c", confirmScript(change, "/run", id), "sh", "confirm"]);
        for (const { options } of stub.spawns)
            assert.equal(options.superuser, "require");
    });

    test("a change that fails is undone at once, and the failure passed on", async () => {
        const failure = new Error("nft does not like it");
        const { error, elapsed } = await settle(withRollback(change, async () => { throw failure }));
        assert.equal(error, failure);
        assert.equal(elapsed, 2000);
        assert.deepEqual(asked(), ["prepare", "undo"]);
    });

    test("a change that fails and whose restore fails too: both are told, and it is not undone again", async () => {
        const failure = new Error("nft does not like it");
        stub.onSpawn(argv => argv.at(-1) == "undo" ? stub.fail({ exit_status: 77, message: "nft: no such table" }) : undefined);
        const { error } = await settle(withRollback(change, async () => { throw failure }));
        assert.ok(error instanceof RestoreError);
        assert.equal(error.failure, failure);
        assert.equal(error.restoreError.message, "nft: no such table");
        const id = changeId(stub.spawns[0]);
        assert.equal(error.kept, `/run/cmtest/change-rollback.failed/${id}`);
        assert.equal(error.message, "nft does not like it " +
            "Restoring the previous state also failed: nft: no such table " +
            `What was saved is kept on the host in /run/cmtest/change-rollback.failed/${id}. ` +
            "The automatic undo is no longer active and will not be retried.");
        assert.deepEqual(asked(), ["prepare", "undo"]);
    });

    test("a host that does not answer anymore: given up before the undo runs", async () => {
        stub.onSpawn(argv => argv[1] == "-c" ? stub.fail({ problem: "disconnected" }) : undefined);
        const { error, elapsed } = await settle(withRollback(change, async () => {}));
        assert.equal(error.message, PROBLEM);
        assert.ok(elapsed >= 26000 && elapsed < 30000, `gave up after ${elapsed} ms`);
        assert.ok(asked().length > 10);
        assert.ok(asked().slice(1)
                .every(step => step == "confirm"));
    });

    test("a change that failed and a host that does not answer anymore", async () => {
        stub.onSpawn(argv => argv[1] == "-c" ? stub.fail({ problem: "disconnected" }) : undefined);
        const { error, elapsed } = await settle(withRollback(change, async () => { throw new Error("lost") }));
        assert.equal(error.message, PROBLEM);
        assert.ok(elapsed < 30000);
        assert.ok(asked().slice(1)
                .every(step => step == "undo"));
    });

    test("a confirmation that fails half way is tried again, and is no undo", async () => {
        let tries = 0;
        stub.onSpawn(argv => argv.at(-1) == "confirm" && ++tries == 1 ? stub.fail({ exit_status: 1, message: "rm: cannot remove" }) : undefined);
        const { error, elapsed } = await settle(withRollback(change, async () => {}));
        assert.equal(error, undefined);
        assert.equal(elapsed, 4000);
        assert.deepEqual(asked(), ["prepare", "confirm", "confirm"]);
    });

    test("the host answers again after it has undone the change", async () => {
        let tries = 0;
        stub.onSpawn(argv => argv.at(-1) != "confirm" ? undefined : stub.fail(++tries < 4 ? { problem: "timeout" } : { exit_status: 76 }));
        const { error, elapsed } = await settle(withRollback(change, async () => {}));
        assert.equal(error.message, PROBLEM);
        // no waiting for more once the host has said so
        assert.equal(elapsed, 8000);
    });

    test("a change that failed and was undone by the host first", async () => {
        stub.onSpawn(argv => argv.at(-1) == "undo" ? stub.fail({ exit_status: 76 }) : undefined);
        const { error } = await settle(withRollback(change, async () => { throw new Error("lost") }));
        assert.equal(error.message, PROBLEM);
        assert.deepEqual(asked(), ["prepare", "undo"]);
    });

    test("a change that the host does not know anymore is not taken as confirmed", async () => {
        stub.onSpawn(argv => argv.at(-1) == "confirm" ? stub.fail({ exit_status: 78 }) : undefined);
        const { error } = await settle(withRollback(change, async () => {}));
        assert.match(error.message, /no longer has a record of this change/);
        assert.deepEqual(asked(), ["prepare", "confirm"]);
    });

    test("each change has an id of its own", async () => {
        await settle(withRollback(change, async () => {}));
        await settle(withRollback(change, async () => {}));
        const [first, confirmed, second] = stub.spawns.map(changeId);
        assert.equal(first, confirmed);
        assert.notEqual(first, second);
    });

    test("an earlier change that still waits: refused, and nothing changed", async () => {
        stub.onSpawn(argv => argv[1] == "-ec" ? stub.fail({ exit_status: 75 }) : undefined);
        let changed = false;
        const { error, elapsed } = await settle(withRollback(change, async () => { changed = true }));
        assert.match(error.message, /earlier change is still waiting/);
        assert.equal(changed, false);
        assert.equal(elapsed, 0);
        assert.deepEqual(asked(), ["prepare"]);
    });

    test("a prepare that fails is passed on as it is", async () => {
        const failure = stub.fail({ exit_status: 1, message: "cp: no space left" });
        stub.onSpawn(argv => argv[1] == "-ec" ? failure : undefined);
        const { error } = await settle(withRollback(change, async () => { throw new Error("not reached") }));
        assert.equal(error, failure);
    });

    test("a save that fails says why in the words of the change", async () => {
        stub.onSpawn(argv => argv[1] == "-ec" ? stub.fail({ exit_status: 80, message: "" }) : undefined);
        const { error } = await settle(withRollback({ ...change, saveErrors: { 80: "Not saved" } }, async () => { throw new Error("not reached") }));
        assert.equal(error.message, "Not saved");
        assert.deepEqual(asked(), ["prepare"]);

        // a status that it does not name is passed on as it is
        stub.reset();
        const failure = stub.fail({ exit_status: 81, message: "cp: no space left" });
        stub.onSpawn(argv => argv[1] == "-ec" ? failure : undefined);
        assert.equal((await settle(withRollback({ ...change, saveErrors: { 80: "Not saved" } }, async () => {}))).error, failure);
    });

    test("one change at a time on a page", async () => {
        const first = withRollback(change, async () => {});
        const second = await settle(withRollback(change, async () => { throw new Error("not reached") }));
        assert.match(second.error.message, /Another change is in progress/);
        assert.equal(second.elapsed, 0);
        // of another kind, there may be one
        const other = withRollback({ ...change, name: "other" }, async () => {});
        assert.equal((await settle(first)).error, undefined);
        assert.equal((await settle(other)).error, undefined);
        assert.deepEqual(asked(), ["prepare", "prepare", "confirm", "confirm"]);

        // and when it is done, or has failed, the next one
        assert.equal((await settle(withRollback(change, async () => {}))).error, undefined);
        stub.onSpawn(argv => argv[1] == "-ec" ? stub.fail({ exit_status: 1 }) : undefined);
        assert.notEqual((await settle(withRollback(change, async () => {}))).error, undefined);
        stub.reset();
        assert.equal((await settle(withRollback(change, async () => {}))).error, undefined);
    });

    describe("with a probe", () => {
        test("the probe runs when the host answers, before the undo is called off", async () => {
            let probedAfter = null;
            const probe = async () => { probedAfter = asked() };
            const { error, elapsed } = await settle(withRollback({ ...change, probe }, async () => {}));
            assert.equal(error, undefined);
            assert.equal(elapsed, 2000);
            assert.deepEqual(probedAfter, ["prepare", "check"]);
            assert.deepEqual(asked(), ["prepare", "check", "confirm"]);
        });

        test("a probe that fails leaves the undo armed", async () => {
            const probe = async () => { throw new Error("A new connection to port 9090 was refused.") };
            const { error, elapsed } = await settle(withRollback({ ...change, probe }, async () => {}));
            assert.equal(error.message, "The change is being undone. A new connection to port 9090 was refused.");
            // waited for the undo, which never came
            assert.ok(elapsed > 60000 && elapsed < 70000, `gave up after ${elapsed} ms`);
            assert.ok(asked().slice(1)
                    .every(step => step == "check"));
        });

        test("after a probe that fails, how the undo went is told", async () => {
            const probe = async () => { throw new Error("A new connection to port 9090 was refused.") };
            let checks = 0;
            stub.onSpawn(argv => {
                if (argv.at(-1) == "check" && ++checks > 2)
                    return stub.fail({ exit_status: 76 });
                if (argv.at(-1) == "outcome")
                    return stub.fail({ exit_status: 76 });
                return undefined;
            });
            const { error } = await settle(withRollback({ ...change, probe }, async () => {}));
            assert.equal(error.message, "The change was undone. A new connection to port 9090 was refused.");
            assert.deepEqual(asked(), ["prepare", "check", "check", "check", "outcome"]);
        });

        test("after a probe that fails, a failed undo is told", async () => {
            const probe = async () => { throw new Error("refused") };
            stub.onSpawn(argv => argv.at(-1) == "check" && stub.spawns.length > 2 ? stub.fail({ exit_status: 77 }) : undefined);
            const { error } = await settle(withRollback({ ...change, probe }, async () => {}));
            assert.ok(error instanceof RestoreError);
            assert.match(error.message, /^The change cut the connection to the host\. Restoring the previous state also failed\./);
        });

        test("the host undoes a change by its timer and fails: that is told", async () => {
            stub.onSpawn(argv => argv.at(-1) == "check" ? stub.fail({ exit_status: 77 }) : undefined);
            const { error } = await settle(withRollback({ ...change, probe: async () => {} }, async () => {}));
            assert.ok(error instanceof RestoreError);
        });

        test("a probe that takes too long leaves the undo armed", async () => {
            const { error, elapsed } = await settle(withRollback({ ...change, probe: () => new Promise(() => {}) }, async () => {}));
            assert.equal(error.message, "The change is being undone. The host did not respond in time.");
            assert.ok(elapsed > 60000 && elapsed < 75000, `${elapsed}`);
            assert.ok(asked().slice(1)
                    .every(step => step == "check"));
        });

        test("no probe while the host does not answer", async () => {
            let tries = 0;
            let probes = 0;
            stub.onSpawn(argv => argv.at(-1) == "check" && ++tries < 3 ? stub.fail({ problem: "disconnected" }) : undefined);
            const { error } = await settle(withRollback({ ...change, probe: async () => { probes++ } }, async () => {}));
            assert.equal(error, undefined);
            assert.equal(probes, 1);
            assert.deepEqual(asked(), ["prepare", "check", "check", "check", "confirm"]);
        });

        test("no probe once the host has undone the change", async () => {
            let probes = 0;
            stub.onSpawn(argv => argv.at(-1) == "check" ? stub.fail({ exit_status: 76 }) : undefined);
            const { error } = await settle(withRollback({ ...change, probe: async () => { probes++ } }, async () => {}));
            assert.equal(error.message, PROBLEM);
            assert.equal(probes, 0);
        });

        test("no probe of a change that failed", async () => {
            let probes = 0;
            const failure = new Error("no");
            const { error } = await settle(withRollback({ ...change, probe: async () => { probes++ } }, async () => { throw failure }));
            assert.equal(error, failure);
            assert.equal(probes, 0);
            assert.deepEqual(asked(), ["prepare", "undo"]);
        });

        test("the probe is not asked again when the confirmation has to be tried again", async () => {
            let tries = 0;
            let probes = 0;
            stub.onSpawn(argv => argv.at(-1) == "confirm" && ++tries == 1 ? stub.fail({ problem: "disconnected" }) : undefined);
            const { error } = await settle(withRollback({ ...change, probe: async () => { probes++ } }, async () => {}));
            assert.equal(error, undefined);
            assert.equal(probes, 1);
            assert.deepEqual(asked(), ["prepare", "check", "confirm", "confirm"]);
        });
    });
});
