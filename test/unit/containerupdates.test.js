/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The script that updates a container, run for real on a temporary directory
 * with stand-ins for systemctl and sleep.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { MISSING, NOT_STARTED, SCRIPT, runContainerUpdate } from '../../src/machinedApi/containerupdates.ts';

const stub = globalThis.cockpitStub;

describe("the update script", () => {
    let dir;
    const file = name => path.join(dir, name);
    const read = name => fs.readFileSync(file(name), "utf8");
    const tree = (name, layer, data) => {
        fs.mkdirSync(file(`images/${name}/rw/data`), { recursive: true });
        fs.symlinkSync(`../.oci-sha256:${layer}`, file(`images/${name}/layer@0`));
        if (data !== undefined)
            fs.writeFileSync(file(`images/${name}/rw/data/file`), data);
    };
    const layer = name => fs.readlinkSync(file(`images/${name}/layer@0`)).split(":")[1];
    const data = name => read(`images/${name}/rw/data/file`);
    const has = name => fs.existsSync(file("images/" + name));
    const run = action => {
        const { status, stderr } = spawnSync("/bin/sh", ["-c", SCRIPT, "sh", action, "web", "img", file("images"), file("lock")],
                                             { encoding: "utf8", env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir } });
        assert.ok(status !== null && status !== 2, stderr);
        return status;
    };
    const calls = () => read("calls").split("\n")
            .filter(Boolean);
    const kept = () => fs.readdirSync(file("images/.cockpit-previous"));

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctupdate-"));
        fs.mkdirSync(file("bin"));
        fs.writeFileSync(file("calls"), "");
        fs.writeFileSync(file("state"), "active");
        fs.writeFileSync(file("bin/sleep"), "#!/bin/sh\n", { mode: 0o755 });
        // with "bad" there, a container of that layer fails right after its start
        fs.writeFileSync(file("bin/systemctl"), `#!/bin/sh
            case "$1 $3" in
            "show NRestarts") echo 0 ;;
            "show ActiveState") cat "$DIR/state" ;;
            "stop "*) echo stop >> "$DIR/calls"; echo inactive > "$DIR/state" ;;
            "start "*)
                l=$(readlink "$DIR/images/web.mstack/layer@0"); echo "start \${l##*:}" >> "$DIR/calls"
                if [ "\${l##*:}" = "$(cat "$DIR/bad" 2>/dev/null)" ]; then echo failed; else echo active; fi > "$DIR/state" ;;
            esac`.replace('"$1 $3"', '"$1 $([ "$1" = show ] && echo "$3")"'), { mode: 0o755 });
        tree("img.mstack", "2");
        tree("web.mstack", "1", "from 1");
        fs.rmSync(file("images/img.mstack/rw"), { recursive: true });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true }));

    test("an update has the new layers and none of the data, and is undone with the data", () => {
        assert.equal(run("update"), 0);
        assert.equal(layer("web.mstack"), "2");
        assert.deepEqual(fs.readdirSync(file("images/web.mstack/rw")), []);
        assert.deepEqual(kept(), ["web.mstack"]);
        assert.equal(data(".cockpit-previous/web.mstack"), "from 1");
        assert.deepEqual(calls(), ["stop", "start 2"]);

        assert.equal(run("back"), 0);
        assert.equal(layer("web.mstack"), "1");
        assert.equal(data("web.mstack"), "from 1");
        assert.equal(layer(".cockpit-previous/web.mstack"), "2");
        assert.deepEqual(kept(), ["web.mstack"]);
        assert.deepEqual(calls(), ["stop", "start 2", "stop", "start 1"]);
    });

    test("a container that is stopped stays so", () => {
        fs.writeFileSync(file("state"), "inactive");
        assert.equal(run("update"), 0);
        assert.equal(layer("web.mstack"), "2");
        assert.deepEqual(calls(), []);
    });

    test("an update that does not keep running is undone, and an earlier version stays", () => {
        tree(".cockpit-previous/web.mstack", "0", "from 0");
        fs.writeFileSync(file("bad"), "2");
        assert.equal(run("update"), NOT_STARTED);
        assert.equal(layer("web.mstack"), "1");
        assert.equal(data("web.mstack"), "from 1");
        assert.equal(data(".cockpit-previous/web.mstack"), "from 0");
        assert.deepEqual(kept(), ["web.mstack"]);
        assert.deepEqual(calls(), ["stop", "start 2", "stop", "start 1"]);
    });

    test("going back to what does not keep running is undone as well", () => {
        tree(".cockpit-previous/web.mstack", "0", "from 0");
        fs.writeFileSync(file("bad"), "0");
        assert.equal(run("back"), NOT_STARTED);
        assert.equal(data("web.mstack"), "from 1");
        assert.equal(data(".cockpit-previous/web.mstack"), "from 0");
        assert.deepEqual(kept(), ["web.mstack"]);
    });

    test("only one earlier version is kept", () => {
        tree(".cockpit-previous/web.mstack", "0", "from 0");
        assert.equal(run("update"), 0);
        assert.equal(data(".cockpit-previous/web.mstack"), "from 1");
        assert.deepEqual(kept(), ["web.mstack"]);
    });

    test("nothing is stopped when something is missing", () => {
        assert.equal(run("back"), MISSING);
        fs.rmSync(file("images/img.mstack"), { recursive: true });
        assert.equal(run("update"), MISSING);
        fs.rmSync(file("images/web.mstack"), { recursive: true });
        assert.equal(run("update"), MISSING);
        assert.deepEqual(calls(), []);
        assert.ok(!has("web.mstack"));
    });
});

test("names that are paths are refused", async () => {
    stub.reset();
    const web = { connectionName: "system", name: "web" };
    await assert.rejects(runContainerUpdate("update", { ...web, name: "../x" }, "img", "/i", "/l"));
    await assert.rejects(runContainerUpdate("update", web, "../x", "/i", "/l"));
    assert.equal(stub.spawns.length, 0);
});

describe("a second update that comes too early", () => {
    test("says that the first one has not finished", async () => {
        stub.reset();
        stub.onSpawn(() => stub.fail({
            exit_status: 1,
            message: "Failed to start transient service unit: Unit cockpit-machined-update-web.service was already loaded or has a fragment file.",
        }));
        await assert.rejects(runContainerUpdate("back", { name: "web" }, "img", "/images", "/lock"), /has not finished yet/);
    });
});
