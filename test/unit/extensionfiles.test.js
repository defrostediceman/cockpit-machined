/* The files of extensions: how /etc is put together, which file of an
 * extension is in use there, and going back to it, with the script run for
 * real in a temporary directory.  What the programs print is from systemd 262.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
    hiddenBy, hiddenCount, isRestorable, parseLayers, parseMtree, readImageFiles, readOrigins, readShipped, restoreShipped, shippedState,
} from '../../src/machinedApi/extensionfiles.ts';
import { applyChanges } from '../../src/machinedApi/network.ts';

const stub = globalThis.cockpitStub;
beforeEach(() => stub.reset());

const HOST = "48 51 253:3 /ostree/deploy/default/deploy/98.0/etc /etc rw,relatime shared:2 - xfs /dev/vda3 rw,seclabel\n";
const LOWER = "lowerdir=/run/systemd/sysext/meta/etc:/run/systemd/sysext/confexts/site/etc:/run/systemd/sysext/confexts/base/etc:/etc";
const overlay = (options, mode = "rw") =>
    HOST + `580 48 0:75 / /etc ${mode},nosuid shared:497 - overlay confext ${mode},seclabel,${options},redirect_dir=on\n` +
    `581 580 0:75 /.systemd-confext /etc/.systemd-confext ro shared:498 - overlay confext rw,${options}\n`;
const UPPER = "upperdir=/var/lib/extensions.mutable/etc,workdir=/var/lib/extensions.mutable/.systemd-etc-workdir";
const LOCAL = "/var/lib/extensions.mutable/etc";

const sum = c => c.repeat(64);
const MTREE = `./ type=dir mode=0755 uid=0 gid=0
./etc/ type=dir mode=0755 uid=0 gid=0
./etc/app/ type=dir mode=0755 uid=0 gid=0
./etc/app/a type=file mode=0644 uid=0 gid=0 size=10 sha256sum=${sum("a")}
./etc/app/link type=link uid=0 gid=0 link=a
./etc/app/sub/e\\x20\\xc3\\xa9 type=file mode=0644 uid=0 gid=0 size=2 sha256sum=${sum("e")}
./etc/extension-release.d/extension-release.site type=file mode=0644 uid=0 gid=0 size=8 sha256sum=${sum("0")}
./etc/systemd/network/30-wan.network type=file mode=0644 uid=0 gid=0 size=59 sha256sum=${sum("b")}
`;

const confext = (name, changes = {}) => ({
    class: "confext",
    name,
    path: `/var/lib/confexts/${name}.raw`,
    target: `/var/lib/confexts/${name}.raw`,
    type: "raw",
    size: 1,
    changed: Math.random(),
    masks: [],
    merged: true,
    release: {},
    ...changes,
});

describe("how /etc is put together", () => {
    test("nothing merged", () => {
        assert.equal(parseLayers(HOST), null);
        assert.equal(parseLayers(""), null);
        // an overlay of something else
        assert.equal(parseLayers("48 51 0:75 / /etc rw - overlay overlay rw,lowerdir=/a:/b,upperdir=/c\n"), null);
    });

    test("read-only, with a layer for changes, and in the other modes", () => {
        assert.deepEqual(parseLayers(overlay(LOWER, "ro")), { order: ["site", "base"], local: null, writable: false, kept: false });
        assert.deepEqual(parseLayers(overlay(`${LOWER},${UPPER}`)), { order: ["site", "base"], local: LOCAL, writable: true, kept: true });
        // merged in the initrd
        assert.equal(parseLayers(overlay(`${LOWER},${UPPER.replace("=/var", "=/sysroot/var")}`)).local, LOCAL);
        assert.equal(parseLayers(overlay(`${LOWER},${UPPER.replace("=/var", "=/sysroot/var")}`)).kept, true);
        // import: the changes of before are read, and there are no new ones
        assert.deepEqual(parseLayers(overlay(LOWER.replace("meta/etc:", `meta/etc:${LOCAL}:`), "ro")),
                         { order: ["site", "base"], local: LOCAL, writable: false, kept: false });
        assert.deepEqual(parseLayers(overlay(`${LOWER},upperdir=/run/systemd/sysext/mh_workspace/etc/etc`)),
                         { order: ["site", "base"], local: null, writable: true, kept: false });
    });

    test("only the last mount on /etc counts", () => {
        assert.equal(parseLayers(overlay(LOWER) + HOST), null);
    });
});

test("the files of an image", () => {
    assert.deepEqual(parseMtree(MTREE), [
        { path: "etc/app/a", sum: sum("a") },
        { path: "etc/app/link", sum: null },
        { path: "etc/app/sub/e é", sum: sum("e") },
        { path: "etc/systemd/network/30-wan.network", sum: sum("b") },
    ]);
});

test("an image is looked into once, and again after a failure", async () => {
    let calls = 0;
    stub.onSpawn(argv => argv[0] == "systemd-dissect" ? (++calls == 1 ? stub.fail({ exit_status: 1, message: "busy" }) : MTREE) : undefined);
    const site = confext("site");
    await assert.rejects(readImageFiles(site), /busy/);
    assert.equal((await readImageFiles(site)).length, 4);
    await readImageFiles({ ...site });
    assert.equal(calls, 2);
    await readImageFiles({ ...site, changed: site.changed + 1 });
    assert.equal(calls, 3);
    // the sums of a system extension are not needed, and its directories are left out
    stub.onSpawn(argv => argv[1] == "--list" ? "usr/\nusr/bin/\nusr/bin/a tool\nusr/lib/extension-release.d/extension-release.t\n" : undefined);
    assert.deepEqual(await readImageFiles(confext("t", { class: "sysext" })), [{ path: "usr/bin/a tool", sum: null }]);
});

test("which file is in use", () => {
    const state = (file, local, { present = [file], covering = null, sums = {} } = {}) => {
        const found = shippedState({ path: "etc/" + file, sum: sum("a") }, covering, new Map(Object.entries(local)), new Set(present), new Map(Object.entries(sums)));
        return found.by ? [found.state, found.by] : found.state;
    };
    assert.equal(state("app/a", { app: "d" }), "used");
    assert.equal(state("app/a", { app: "d", "app/a": "f" }, { sums: { "app/a": sum("b") } }), "changed");
    assert.equal(state("app/a", { app: "d", "app/a": "f" }, { sums: { "app/a": sum("a") } }), "same");
    assert.equal(state("app/a", { app: "d", "app/a": "l" }), "changed");
    assert.equal(state("app/a", { app: "d", "app/a": "c" }, { present: [] }), "deleted");
    assert.deepEqual(state("app/sub/a", { app: "d", "app/sub": "c" }, { present: [] }), ["deleted", "etc/app/sub"]);
    assert.deepEqual(state("app/sub/a", { app: "f" }, { present: ["app"] }), ["replaced", "etc/app"]);
    assert.equal(state("app/a", { app: "d", "app/a": "d" }), "replaced");
    // the directory was deleted and made again
    assert.equal(state("app/a", { app: "d" }, { present: ["app"] }), "replaced");
    assert.deepEqual(state("app/a", {}, { covering: "site" }), ["covered", "site"]);

    const file = (state, by = null) => ({ path: "etc/app/a", state, by });
    assert.deepEqual(["used", "changed", "same", "deleted", "replaced", "covered"].filter(s => isRestorable(file(s))), ["changed", "same", "deleted"]);
    assert.equal(hiddenCount([file("used"), file("covered", "x"), file("changed"), file("replaced")]), 2);
    assert.equal(hiddenCount(null), 0);
    assert.equal(hiddenBy(file("deleted", "etc/app")), "etc/app");
    assert.equal(hiddenBy(file("deleted")), "etc/app/a");
});

test("all extensions together, and the first one counts", async () => {
    const layers = parseLayers(overlay(`${LOWER},${UPPER}`));
    stub.onSpawn(argv => {
        if (argv[0] == "systemd-dissect")
            return argv.at(-1).includes("site") ? `./etc/app/a type=file mode=0644 sha256sum=${sum("a")}\n` : MTREE;
        if (argv[2].includes("sha256sum")) {
            assert.deepEqual(argv.slice(4), [LOCAL, "./systemd/network/30-wan.network"]);
            return sum("9") + "\x1e";
        }
        assert.equal(argv[4], LOCAL);
        return "dsystemd\x1edsystemd/network\x1efsystemd/network/30-wan.network\x1efhostname\x1e\x1dapp\x1eapp/a\x1eapp/link\x1eapp/sub/e é\x1esystemd/network/30-wan.network\x1e";
    });
    const shipped = await readShipped(layers, [confext("site"), confext("base")]);
    assert.deepEqual(shipped.get("site").map(f => f.state), ["used"]);
    assert.deepEqual(shipped.get("base").map(f => [f.state, f.by]), [["covered", "site"], ["used", null], ["used", null], ["changed", null]]);
    // one that is not there any more hides nothing from the others
    const without = await readShipped(layers, [confext("base")]);
    assert.equal(without.get("site"), null);
    assert.equal(without.get("base")[0].state, "used");
});

describe("where files are from", () => {
    const answer = mountinfo => stub.onSpawn(argv => {
        if (argv[0] == "cat")
            return mountinfo;
        if (argv[0] == "systemd-dissect")
            return MTREE;
        if (argv[0] == "sh" && argv[2].includes("os-release")) {
            const merged = JSON.stringify([{ hierarchy: "/etc", extensions: ["base"], since: 1e9 }]);
            return ["x86_64", "ID=fedora", "[]", merged, "", "", "confext", "/var/lib/confexts/base.raw", "/var/lib/confexts/base.raw", "raw", "1", "77"].join("\x1e") + "\x1e";
        }
        if (argv[0] == "sh" && argv[2].includes("find /etc"))
            return "dapp\x1efapp/a\x1e\x1dapp/a\x1eapp/link\x1eapp/sub/e é\x1esystemd/network/30-wan.network\x1e";
        return argv[0] == "sh" && argv[2].includes("sha256sum") ? sum("9") + "\x1e" : undefined;
    });

    test("a host without configuration extensions is asked for nothing else", async () => {
        answer(HOST);
        assert.equal((await readOrigins()).size, 0);
        assert.equal(stub.spawns.length, 1);
    });

    test("by their path", async () => {
        answer(overlay(`${LOWER.replace("/run/systemd/sysext/confexts/site/etc:", "")},${UPPER}`));
        const origins = await readOrigins();
        assert.deepEqual(origins.get("/etc/systemd/network/30-wan.network"), { extension: "base", state: "used" });
        assert.deepEqual(origins.get("/etc/app/a"), { extension: "base", state: "changed" });
        assert.equal(origins.get("/etc/systemd/network/other.network"), undefined);
    });

    test("the network pages leave the file of an extension as it is", async () => {
        answer(overlay(`${LOWER.replace("/run/systemd/sysext/confexts/site/etc:", "")},${UPPER}`));
        for (const content of ["[Match]\n", null]) {
            await assert.rejects(applyChanges([{ path: "/etc/systemd/network/30-wan.network", content }]),
                                 /comes from the extension base.*Add a drop-in/);
        }
        assert.ok(!stub.spawns.some(s => s.argv.includes("networkctl")));
        assert.deepEqual(stub.replaced, {});
    });
});

describe("going back to the file of the extension", () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-files-"));
        for (const d of ["bin", "run", "var/lib/extensions.mutable/etc/app", "etc/app"])
            fs.mkdirSync(path.join(dir, d), { recursive: true });
        fs.writeFileSync(at("var/lib/extensions.mutable/etc/app/a"), "local");
        systemd('[ -e "$ROOT/var/lib/extensions.mutable/etc/app/a" ] || echo shipped > "$ROOT/etc/app/a"');
        stub.onSpawn((argv, options) => {
            assert.equal(options.superuser, "require");
            const local = argv.map(arg => arg.replace(/(^|[\s"'>=])\/(etc|run|var)\//g, (_m, before, top) => `${before}${dir}/${top}/`));
            const { status, stderr, stdout } = spawnSync(local[0], local.slice(1), { encoding: "utf8", env: { PATH: `${dir}/bin:${process.env.PATH}` } });
            return status == 0 ? stdout : stub.fail({ exit_status: status, message: stderr.trim() });
        });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const at = file => path.join(dir, file);
    const log = () => fs.readFileSync(at("log"), "utf8").trim()
            .split("\n");
    const systemd = (body, help = "--always-refresh=BOOL") => {
        fs.writeFileSync(at("log"), "");
        fs.writeFileSync(at("bin/systemd-confext"),
                         `#!/bin/sh\nROOT=${dir}\n[ "$1" != --help ] || { echo "  ${help}"; exit; }\necho "$*" >> $ROOT/log\n${body}\n`, { mode: 0o755 });
    };
    const layers = { order: ["site"], local: LOCAL, writable: true, kept: true };
    const file = (changes = {}) => ({ path: "etc/app/a", state: "changed", by: null, ...changes });
    const left = () => fs.readdirSync(at("var/lib/extensions.mutable"));
    const local = () => fs.readFileSync(at("var/lib/extensions.mutable/etc/app/a"), "utf8");

    test("the file of this host goes, and all is merged again", async () => {
        await restoreShipped(layers, file());
        assert.equal(fs.existsSync(at("var/lib/extensions.mutable/etc/app/a")), false);
        assert.deepEqual(log(), ["refresh --always-refresh=yes"]);
        assert.deepEqual(left(), ["etc"]);
    });

    test("an older systemd always merges again, and does not know the option", async () => {
        systemd('echo shipped > "$ROOT/etc/app/a"', "--no-reload");
        await restoreShipped(layers, file());
        assert.deepEqual(log(), ["refresh"]);
    });

    test("it is put back when systemd fails, or when the file does not appear", async () => {
        systemd("echo no good >&2; exit 1");
        await assert.rejects(restoreShipped(layers, file()), /no good/);
        assert.equal(local(), "local");
        systemd("true");
        await assert.rejects(restoreShipped(layers, file()), /deleted and made again.*Nothing was changed/);
        assert.equal(local(), "local");
        assert.equal(log().length, 2);
        assert.deepEqual(left(), ["etc"]);
    });

    test("what is not what it was is left alone", async () => {
        await assert.rejects(restoreShipped(layers, file({ path: "etc/app/gone" })), /changed in the meantime/);
        await assert.rejects(restoreShipped(layers, file({ state: "deleted" })), /changed in the meantime/);
        await assert.rejects(restoreShipped(layers, file({ state: "deleted", by: "etc/app" })), /changed in the meantime/);
        assert.equal(local(), "local");
        for (const [l, f] of [[{ ...layers, kept: false }, file()], [{ ...layers, local: null }, file()], [layers, file({ state: "replaced" })], [layers, file({ state: "used" })]])
            await assert.rejects(restoreShipped(l, f), /cannot be brought back/);
    });
});
