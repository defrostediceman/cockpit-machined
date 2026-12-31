/* The script that shuts a virtual machine down on the host.  It runs here for
 * real, with a process in the place of QEMU, and with stand-ins for systemctl
 * and varlinkctl that write down how they are called.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { GONE, NO_REACTION, SCRIPT, cancelVmPower, runVmPower } from '../../src/machinedApi/vmpower.ts';

const stub = globalThis.cockpitStub;

describe("the script", () => {
    let dir;
    let qemu;

    const program = (name, content) => fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n" + content, { mode: 0o755 });
    const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n")
            .filter(Boolean);
    // a busy machine may press more often than twice
    const afterPresses = () => {
        const presses = calls().lastIndexOf("press") + 1;
        assert.ok(presses >= 2);
        return calls().slice(presses);
    };
    const run = (then, limit = "20", delays = ["1"]) => new Promise(resolve => {
        spawn("/bin/sh", ["-c", SCRIPT, "sh", then, String(qemu.pid), "unix:/control", "web.service", "--system", limit, ...delays],
              { env: { ...process.env, PATH: dir + ":" + process.env.PATH, DIR: dir, QEMU: String(qemu.pid) }, stdio: "ignore" })
                .on("exit", resolve);
    });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmpower-"));
        fs.writeFileSync(path.join(dir, "calls"), "");
        fs.writeFileSync(path.join(dir, "run"), "MainPID=1");
        qemu = spawn("sleep", ["60"], { stdio: "ignore" });
        program("systemctl", `
            if [ "$2" = show ]; then
                [ ! -e "$DIR/broken" ] || exit 1
                cat "$DIR/run"
                exit 0
            fi
            alive=off; kill -0 "$QEMU" 2>/dev/null && alive=on
            echo "$2 $alive $(cat "$DIR/run")" >> "$DIR/calls"`);
        // the guest hears the second press, and the unit ends a little later; the script reads the file at any time, so it is never empty
        program("varlinkctl", `
            echo press >> "$DIR/calls"
            [ "$(grep -c press "$DIR/calls")" -eq 2 ] || exit 0
            (sleep 0.5; kill "$QEMU"; sleep 0.7; echo MainPID=0 > "$DIR/ended"; mv "$DIR/ended" "$DIR/run") >/dev/null 2>&1 &`);
    });

    afterEach(() => {
        qemu.kill("SIGKILL");
        fs.rmSync(dir, { recursive: true });
    });

    test("a reboot starts the unit once its run has ended", async () => {
        assert.equal(await run("reboot"), 0);
        assert.deepEqual(afterPresses(), ["reset-failed off MainPID=0", "start off MainPID=0"]);
    });

    test("a shutdown stops the unit once its run has ended", async () => {
        assert.equal(await run("off"), 0);
        assert.deepEqual(afterPresses(), ["stop off MainPID=0", "reset-failed off MainPID=0"]);
    });

    test("a unit that cannot be queried is not taken for one that has ended", async () => {
        program("varlinkctl", `
            echo press >> "$DIR/calls"
            touch "$DIR/broken"
            (sleep 1; kill "$QEMU"; sleep 0.5; echo MainPID=0 > "$DIR/ended"; mv "$DIR/ended" "$DIR/run"; rm "$DIR/broken") >/dev/null 2>&1 &`);
        assert.equal(await run("off", "20", ["10"]), 0);
        assert.deepEqual(calls(), ["press", "stop off MainPID=0", "reset-failed off MainPID=0"]);
    });

    test("the unit is left alone while the guest runs", async () => {
        program("varlinkctl", 'echo press >> "$DIR/calls"');
        // not even when the unit seems to have ended
        fs.writeFileSync(path.join(dir, "run"), "MainPID=0");
        assert.equal(await run("reboot", "3"), NO_REACTION);
        assert.ok(calls().length >= 2);
        assert.ok(calls().every(call => call == "press"));
    });

    test("nothing is done for a virtual machine that is gone, or that does not take the request", async () => {
        program("varlinkctl", 'exit 1');
        assert.equal(await run("reboot"), 1);
        qemu.kill("SIGKILL");
        await new Promise(resolve => qemu.on("exit", resolve));
        assert.equal(await run("reboot"), GONE);
        assert.deepEqual(calls(), []);
    });
});

describe("the unit that runs it", () => {
    beforeEach(() => stub.reset());

    test("a later request takes the place of an earlier one", async () => {
        await runVmPower("reboot", "system", "web", 9, "unix:/control", "web.service");
        const [cancel, start] = stub.spawns.map(s => s.argv);
        assert.deepEqual(cancel, ["systemctl", "--system", "stop", "cockpit-machined-power-web.service"]);
        assert.deepEqual(start.slice(0, 2), ["systemd-run", "--system"]);
        assert.ok(start.includes("--unit=cockpit-machined-power-web.service"));
        // systemd-run would put its own variables into the script
        assert.ok(start.includes("--expand-environment=no"));
        assert.deepEqual(start.slice(start.indexOf(SCRIPT) + 1, start.indexOf(SCRIPT) + 7), ["sh", "reboot", "9", "unix:/control", "web.service", "--system"]);
    });

    test("nothing to cancel is no error, and the session has units of its own", async () => {
        stub.onSpawn(() => stub.fail({ exit_status: 5, message: "not loaded" }));
        await cancelVmPower("session", "web");
        assert.deepEqual(stub.spawns.map(s => s.argv), [["systemctl", "--user", "stop", "cockpit-machined-power-web.service"]]);
    });
});
