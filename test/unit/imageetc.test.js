/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What in /etc is not as in the image: the script runs for real on
 * directories, and what it prints is what the page goes by.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { parseStatus } from '../../src/machinedApi/bootc.ts';
import { DIFFERENCE, SCAN, canCompareEtc, compareEtc, readEtc, readEtcDifferences } from '../../src/machinedApi/imageetc.ts';

const stub = globalThis.cockpitStub;
let dir;
beforeEach(() => { stub.reset(); dir = fs.mkdtempSync(path.join(os.tmpdir(), "etc-")); fs.chmodSync(dir, 0o755) });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (tree, files) => {
    fs.mkdirSync(path.join(dir, tree), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(dir, tree, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (typeof content == "string") {
            fs.writeFileSync(file, content);
            fs.chmodSync(file, 0o644);
        } else {
            fs.symlinkSync(content.link, file);
        }
    }
};
const scan = trees => {
    const { stdout, stderr, status } = spawnSync("sh", ["-c", SCAN, "sh", "", "",
        ...trees.flatMap(tree => [tree, "dir", path.join(dir, tree)])], { encoding: "utf8" });
    assert.equal(stderr, "");
    assert.equal(status, 0);
    return stdout;
};
const compare = (trees, transient) => compareEtc(scan(trees), transient);
const states = etc => Object.fromEntries(etc.files.map(f => [f.path, [f.state,
    ...f.notApplied ? ["not applied"] : [], ...f.notAppliedNext ? ["not next"] : [], ...f.expected ? ["expected"] : []].join(", ")]));

describe("/etc and the booted image", () => {
    test("modified, added and removed", () => {
        write("booted", { same: "1", modified: "1", removed: "1", "sub/removed": "1", link: { link: "a" }, "with space": "1" });
        write("current", { same: "1", modified: "2", added: "1", "new/added": "1", link: { link: "b" }, "with space": "2" });
        const etc = compare(["booted", "current"]);
        assert.deepEqual(states(etc), {
            added: "added", link: "modified", modified: "modified", "new/added": "added", removed: "removed", "sub/removed": "removed", "with space": "modified",
        });
        assert.equal(etc.hasPrevious, false);
        assert.equal(etc.transient, false);
    });

    test("permissions, also of directories", () => {
        write("booted", { file: "1", "sub/file": "1" });
        write("current", { file: "1", "sub/file": "1" });
        fs.chmodSync(path.join(dir, "current/file"), 0o600);
        fs.chmodSync(path.join(dir, "current/sub"), 0o700);
        const etc = compare(["booted", "current"]);
        assert.deepEqual(states(etc), { file: "modified", sub: "modified" });
        assert.equal(etc.files[0].host.mode, "600");
    });

    test("a file in the place of a directory", () => {
        write("booted", { "sub/file": "1" });
        write("current", { sub: "1" });
        assert.deepEqual(states(compare(["booted", "current"])), { sub: "modified", "sub/file": "removed" });
    });

    test("nothing to compare with is an error", () => {
        write("current", { file: "1" });
        assert.throws(() => compare(["booted", "current"]), /not found/);
    });
});

describe("changes of the image that did not get to the host", () => {
    test("one that the host had modified before the update", () => {
        write("rollback", { dogfood: "1" });
        write("rollbackCurrent", { dogfood: "mine" });
        write("booted", { dogfood: "2" });
        write("current", { dogfood: "mine" });
        assert.deepEqual(states(compare(["booted", "current", "rollback", "rollbackCurrent"])), { dogfood: "modified, not applied" });
    });

    test("not one that was modified only after the update", () => {
        write("rollback", { dogfood: "1" });
        write("rollbackCurrent", { dogfood: "1" });
        write("booted", { dogfood: "2" });
        write("current", { dogfood: "mine" });
        assert.deepEqual(states(compare(["booted", "current", "rollback", "rollbackCurrent"])), { dogfood: "modified" });
    });

    test("not one that was edited since", () => {
        write("rollback", { dogfood: "1" });
        write("rollbackCurrent", { dogfood: "mine" });
        write("booted", { dogfood: "2" });
        write("current", { dogfood: "mine and 2" });
        assert.deepEqual(states(compare(["booted", "current", "rollback", "rollbackCurrent"])), { dogfood: "modified" });
    });

    test("not one that the image did not change", () => {
        write("rollback", { dogfood: "1" });
        write("rollbackCurrent", { dogfood: "mine" });
        write("booted", { dogfood: "1" });
        write("current", { dogfood: "mine" });
        assert.deepEqual(states(compare(["booted", "current", "rollback", "rollbackCurrent"])), { dogfood: "modified" });
    });

    test("one that the host had deleted, one that it had first, and one that the image dropped", () => {
        write("rollback", { deleted: "1", dropped: "1" });
        write("rollbackCurrent", { first: "mine", dropped: "mine" });
        write("booted", { deleted: "2", first: "1" });
        write("current", { first: "mine", dropped: "mine" });
        assert.deepEqual(states(compare(["booted", "current", "rollback", "rollbackCurrent"])), {
            deleted: "removed, not applied", dropped: "added, not applied", first: "modified, not applied",
        });
    });

    test("with the staged image", () => {
        write("booted", { dogfood: "1", kept: "1", matches: "1", other: "1" });
        write("current", { dogfood: "mine", kept: "mine", matches: "2", other: "1" });
        write("staged", { dogfood: "2", kept: "1", matches: "2", other: "2" });
        assert.deepEqual(states(compare(["booted", "current", "staged"])), { dogfood: "modified, not next", kept: "modified", matches: "modified" });
    });

    test("these come first", () => {
        write("booted", { a: "1", z: "1" });
        write("current", { a: "mine", z: "mine" });
        write("staged", { a: "1", z: "2" });
        assert.deepEqual(compare(["booted", "current", "staged"]).files.map(f => f.path), ["z", "a"]);
    });
});

describe("differences that every host has", () => {
    test("keys and accounts, but not when the image changed the accounts", () => {
        write("rollback", { "machine-id": "", passwd: "1", group: "1", "machine-info": "1" });
        write("rollbackCurrent", { "machine-id": "x", passwd: "mine", group: "mine", "machine-info": "1" });
        write("booted", { "machine-id": "y", passwd: "1", group: "2", "machine-info": "1" });
        write("current", { "machine-id": "x", passwd: "mine", group: "mine", "machine-info": "mine", "ssh/ssh_host_rsa_key": "1", "ssh/sshd_config.d/mine.conf": "1" });
        assert.deepEqual(states(compare(["booted", "current", "rollback", "rollbackCurrent"])), {
            group: "modified, not applied",
            "machine-id": "modified, not applied, expected",
            "machine-info": "modified",
            passwd: "modified, expected",
            "ssh/ssh_host_rsa_key": "added, expected",
            "ssh/sshd_config.d/mine.conf": "added",
        });
    });
});

test("nothing is held back in an /etc for one boot", () => {
    write("booted", { dogfood: "1" });
    write("current", { dogfood: "mine" });
    write("staged", { dogfood: "2" });
    const etc = compare(["booted", "current", "staged"], true);
    assert.equal(etc.transient, true);
    assert.deepEqual(states(etc), { dogfood: "modified" });
});

describe("what is asked of the host", () => {
    const entry = (more, built = "2026-12-02T10:00:00Z") => ({ image: { image: { image: "x", transport: "registry" }, timestamp: built }, ...more });
    const ostree = (checksum, built) => entry({ ostree: { checksum, deploySerial: 1, stateroot: "default" } }, built);
    const composefs = (verity, built) => entry({ composefs: { verity } }, built);
    const status = versions => parseStatus(JSON.stringify({ status: versions }));
    const PLAIN = "33 1 253:3 /ostree/deploy/x/etc /etc rw,relatime shared:1 - xfs /dev/vda3 rw\n";
    const OVERLAY = "33 1 0:40 / /etc rw,relatime shared:1 - overlay overlay rw,upperdir=/x/upper\n";
    const trees = async (host, mountinfo = PLAIN) => {
        stub.onSpawn(argv => argv[0] == "sh" ? "/etc\n\n" + mountinfo : argv[0] == "cat" ? mountinfo : "tree\x1ebooted\x1df\x1e644\x1e0\x1e0\x1e\x1ea\x1dtree\x1ecurrent\x1d");
        await readEtc(host);
        return stub.spawns.at(-1).argv.slice(8);
    };

    test("with OSTree", async () => {
        const d = "/ostree/deploy/default/deploy/";
        assert.deepEqual(await trees(status({ booted: ostree("b"), staged: ostree("s"), rollback: ostree("r", "2026-12-01T10:00:00Z") })), [
            "", "",
            "booted", "dir", d + "b.1/usr/etc", "current", "host", "/etc",
            "rollback", "dir", d + "r.1/usr/etc", "rollbackCurrent", "host", d + "r.1/etc",
            "staged", "dir", d + "s.1/usr/etc",
        ]);
        assert.deepEqual(stub.spawns.at(-1).argv.slice(0, 4), ["unshare", "--mount", "--propagation", "private"]);
    });

    test("with composefs, and after a rollback", async () => {
        assert.deepEqual(await trees(status({ booted: composefs("b"), rollback: composefs("r", "2026-12-03T10:00:00Z") })), [
            "", "",
            "booted", "image", "b", "current", "host", "/etc",
        ]);
    });

    test("where /etc is an overlay, no version has one of its own", async () => {
        assert.deepEqual(await trees(status({ booted: composefs("b"), rollback: composefs("r", "2026-12-01T10:00:00Z"), staged: composefs("s") }), OVERLAY), [
            "", "",
            "booted", "image", "b", "current", "host", "/etc", "staged", "image", "s",
        ]);
    });

    test("with configuration extensions, and changes made while they are merged", async () => {
        const confext = PLAIN + "40 33 0:50 / /etc rw,relatime shared:2 - overlay overlay rw," +
            "lowerdir=/run/systemd/confext/meta/etc:/run/systemd/confexts/site/etc:/etc,upperdir=/var/lib/extensions.mutable/etc\n";
        assert.deepEqual((await trees(status({ booted: composefs("b") }), confext)).slice(0, 2), ["yes", "/var/lib/extensions.mutable/etc"]);
    });

    test("nothing without a version that is on the host", () => {
        assert.equal(canCompareEtc(status({ booted: entry({}) })), false);
        assert.equal(canCompareEtc(status({ booted: null })), false);
    });

    test("both sides of a change that was not applied", async () => {
        stub.onSpawn(argv => argv.at(-1));
        const file = { path: "dogfood", notApplied: true, notAppliedNext: false };
        const result = await readEtcDifferences({ prefix: ["", ""], trees: { booted: ["dir", "/b"], current: ["dir", "/c"], rollback: ["dir", "/r"] } }, file);
        assert.deepEqual(result, [{ of: "host", text: "this host" }, { of: "update", text: "booted image" }]);
    });
});

describe("the difference of one file", () => {
    const run = name => spawnSync("sh", ["-c", DIFFERENCE, "sh", "", "", name, "dir", path.join(dir, "a"), "image", "dir", path.join(dir, "b"), "host"], { encoding: "utf8" });
    beforeEach(() => {
        write("a", { file: "one\n", link: { link: "file" }, "sub/file": "one\n" });
        write("b", { file: "two\n", added: "new\n", "elsewhere/file": "secret\n", sub: { link: "elsewhere" } });
    });

    test("shows what is on each side", () => assert.equal(run("file").stdout, "--- image\n+++ host\n@@ -1 +1 @@\n-one\n+two\n"));
    test("one that is only on the host", () => assert.match(run("added").stdout, /\+new/));
    test("links are not followed", () => assert.equal(run("link").stdout, ""));
    test("also not in the directories above", () => {
        assert.match(run("sub/file").stdout, /-one/);
        assert.doesNotMatch(run("sub/file").stdout, /secret/);
    });
    test("nothing of what others cannot read", () => {
        fs.chmodSync(path.join(dir, "b/file"), 0);
        const { stdout, status } = run("file");
        assert.equal(stdout, "");
        assert.equal(status, 77);
    });
});
