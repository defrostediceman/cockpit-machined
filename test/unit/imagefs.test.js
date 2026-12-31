/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* For how long the changes in a directory of an image-based host last */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { beforeEach, describe, test } from 'node:test';

import { LOOK, describeFileSystems, parseMounts, readFileSystems, takesExtensions, withUsrOverlay } from '../../src/machinedApi/imagefs.ts';

const stub = globalThis.cockpitStub;
beforeEach(() => stub.reset());

const mount = (target, type, source, options = "rw") => `33 1 0:40 / ${target} rw,relatime shared:1 - ${type} ${source} ${options}`;
const COMPOSEFS = [mount("/", "overlay", "composefs:08", "ro,lowerdir=/proc/self/fd/5::/proc/self/fd/6"), mount("/etc", "ext4", "/dev/vda3"), mount("/var", "ext4", "/dev/vda3")];
const states = (mounts, writable) => Object.fromEntries(describeFileSystems(mounts.join("\n"), writable).directories.map(d => [d.path, d.state + (d.extensions ? ", extensions" : "")]));

describe("the directories", () => {
    test("of a host with nothing special", () => {
        assert.deepEqual(states(COMPOSEFS, ["/etc", "/var"]), { "/": "read-only", "/usr": "read-only", "/etc": "persistent", "/var": "persistent" });
        const { etcMerged, etcTransient } = describeFileSystems(COMPOSEFS.join("\n"), ["/etc", "/var"]);
        assert.deepEqual([etcMerged, etcTransient], [true, false]);
    });

    test("with a transient root and /etc of bootc, and a volatile /var", () => {
        const mounts = [mount("/", "overlay", "transient:composefs=08"), mount("/etc", "overlay", "transient"), mount("/var", "tmpfs", "tmpfs")];
        assert.deepEqual(states(mounts, ["/", "/usr", "/etc", "/var"]), { "/": "transient", "/usr": "transient", "/etc": "transient", "/var": "transient" });
        const { etcMerged, etcTransient } = describeFileSystems(mounts.join("\n"), ["/etc"]);
        assert.deepEqual([etcMerged, etcTransient], [false, true]);
    });

    test("with a transient /etc of OSTree", () => {
        const mounts = [COMPOSEFS[0], mount("/etc", "overlay", "overlay", "rw,lowerdir=usr/etc,upperdir=/run/ostree/transient-etc/upper"), COMPOSEFS[2]];
        assert.equal(states(mounts, ["/etc", "/var"])["/etc"], "transient");
    });

    test("with an overlay for /etc that is kept", () => {
        const mounts = [COMPOSEFS[0], mount("/etc", "overlay", "overlay", "rw,upperdir=/proc/self/fd/9"), COMPOSEFS[2]];
        assert.equal(states(mounts, ["/etc", "/var"])["/etc"], "persistent");
        assert.equal(describeFileSystems(mounts.join("\n"), ["/etc"]).etcMerged, false);
    });

    test("with extensions", () => {
        const mounts = [...COMPOSEFS, mount("/usr", "overlay", "sysext", "ro"), mount("/etc", "overlay", "confext", "ro")];
        assert.deepEqual(states(mounts, ["/var"]), { "/": "read-only", "/usr": "read-only, extensions", "/etc": "read-only, extensions", "/var": "persistent" });
        assert.equal(describeFileSystems(mounts.join("\n"), ["/var"]).etcMerged, true);
    });

    test("where /var is a part of the root file system", () => {
        assert.equal(states([COMPOSEFS[0]], [])["/var"], "read-only");
    });

    test("escaped names", () => assert.equal(parseMounts(mount("/a\\040b", "ext4", "x"))[0].target, "/a b"));
});

// as systemd-sysext and systemd-confext did on such hosts, with bootc 1.17.1 and Linux 7.3.10
test("where extensions can be merged", () => {
    const takes = mounts => ["/usr", "/etc"].filter(d => takesExtensions(mounts.join("\n"), d));
    const [root, etc, variable] = COMPOSEFS;
    assert.deepEqual(takes(COMPOSEFS), ["/usr", "/etc"]);
    assert.deepEqual(takes([...COMPOSEFS, mount("/usr", "overlay", "sysext", "ro"), mount("/etc", "overlay", "confext", "ro")]), ["/usr", "/etc"]);
    assert.deepEqual(takes([mount("/", "overlay", "transient:composefs=08"), etc, variable]), ["/etc"]);
    assert.deepEqual(takes([root, mount("/etc", "overlay", "transient"), variable]), ["/usr"]);
    // after "bootc usr-overlay"
    assert.deepEqual(takes([...COMPOSEFS, mount("/usr", "overlay", "transient")]), ["/etc"]);
    // "ostree admin unlock" has the files of the checkout below its overlay, and not composefs
    assert.deepEqual(takes([...COMPOSEFS, mount("/usr", "overlay", "overlay", "rw,lowerdir=usr,upperdir=/proc/self/fd/12/upper")]), ["/usr", "/etc"]);
});

test("bootc says for how long /usr can be written to", () => {
    const directories = [{ path: "/usr", state: "persistent" }, { path: "/var", state: "persistent" }];
    assert.deepEqual(withUsrOverlay(directories, { writable: true, persistent: false }).map(d => d.state), ["transient", "persistent"]);
    assert.deepEqual(withUsrOverlay(directories, { writable: true, persistent: true }).map(d => d.state), ["persistent", "persistent"]);
    assert.deepEqual(withUsrOverlay([{ path: "/usr", state: "read-only" }], { writable: false, persistent: false }).map(d => d.state), ["read-only"]);
});

describe("what is read", () => {
    test("the script says what can be written to, and what is mounted", () => {
        const { stdout } = spawnSync("sh", ["-c", LOOK, "sh", "/dev/null", "/not/there"], { encoding: "utf8" });
        assert.match(stdout, /^\/dev\/null\n\n\d+ \d+ /);
    });

    test("also when nothing can be written to", async () => {
        stub.onSpawn(() => "\n" + COMPOSEFS.join("\n") + "\n");
        assert.ok((await readFileSystems()).directories.every(d => d.state == "read-only"));
        stub.onSpawn(() => "/etc\n/var\n\n" + COMPOSEFS.join("\n") + "\n");
        assert.deepEqual((await readFileSystems()).directories.map(d => d.state), ["read-only", "read-only", "persistent", "persistent"]);
    });
});
