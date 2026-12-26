/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The versions that systemd-sysupdate keeps of the system, as version 262 tells about them */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { UPDATE, hasSystemDefinitions, readSystem, startSystemUpdate } from '../../src/machinedApi/sysupdate.ts';

const stub = globalThis.cockpitStub;
const json = value => JSON.stringify(value);

/* A host with these versions, from the newest to the oldest */
function host(versions, { booted = "1", service = "inactive" } = {}) {
    stub.files["/etc/os-release"] = `ID=particleos\n${booted ? `IMAGE_VERSION="${booted}"\n` : ""}`;
    stub.onSpawn(argv => {
        if (argv[0] == "systemctl")
            return service + "\n";
        if (argv[0] == "systemd-analyze")
            return Number(argv[3]) > Number(argv[5]) ? "" : stub.fail({ exit_status: 1 });
        if (argv[1] != "list")
            return undefined;
        assert.equal(argv.includes("--offline"), true);
        if (argv[2] == "--offline")
            return json({ current: Object.keys(versions).at(-1) ?? null, all: Object.keys(versions).reverse() });
        return json({ partial: false, pending: false, incomplete: false, protected: false, contents: [{ "tries-left": null }], ...versions[argv[2]] });
    });
}
const states = system => Object.fromEntries(system.versions.map(v => [v.version, v.state]));

beforeEach(() => stub.reset());

describe("whether there are definitions for the system", () => {
    const answer = async reply => { stub.onSpawn(() => reply); return await hasSystemDefinitions() };

    test("components alone are not the system", async () => {
        assert.equal(await answer(json({ default: false, components: ["extensions"] })), false);
        assert.equal(await answer(json({ default: true, components: [] })), true);
    });

    test("without systemd-sysupdate there are none, and broken ones are not hidden", async () => {
        assert.equal(await answer(stub.fail({ problem: "not-found" })), false);
        assert.equal(await answer(stub.fail({ exit_status: 1, message: "Failed to parse" })), true);
    });
});

describe("the versions", () => {
    test("a newer one that is installed waits for the restart", async () => {
        host({ 1: {}, 2: {} });
        const system = await readSystem();
        assert.deepEqual(states(system), { 2: "installed", 1: "booted" });
        assert.equal(system.next, "2");
        assert.equal(system.automatic, false);
    });

    test("one that is not there as a whole does not", async () => {
        for (const [flags, state] of [[{ partial: true }, "incomplete"], [{ incomplete: true }, "incomplete"], [{ pending: true }, "downloaded"]]) {
            host({ 1: {}, 2: flags });
            const system = await readSystem();
            assert.equal(states(system)[2], state);
            assert.equal(system.next, null);
        }
    });

    test("one that the boot loader has given up on does not, but the one before does", async () => {
        const failed = { contents: [{ "tries-left": null }, { "tries-left": 0, "tries-done": 3 }] };
        host({ 1: {}, 2: failed });
        assert.equal((await readSystem()).next, null);
        host({ 1: {}, 2: {}, 3: failed });
        const system = await readSystem();
        assert.equal(states(system)[3], "failed");
        assert.equal(system.next, "2");
    });

    test("an older one does not, and nothing is claimed without the version that runs", async () => {
        host({ 1: {}, 2: {} }, { booted: "2" });
        assert.equal((await readSystem()).next, null);
        host({ 1: {}, 2: {} }, { booted: null });
        const system = await readSystem();
        assert.equal(system.booted, null);
        assert.equal(system.next, null);
    });

    test("none at all", async () => {
        host({});
        assert.deepEqual((await readSystem()).versions, []);
    });
});

describe("an update", () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysupdate-")) });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    test("does not run beside an automatic one", async () => {
        host({ 1: {} }, { service: "active" });
        await assert.rejects(startSystemUpdate(), /automatic update/);
        assert.equal(stub.spawns.some(s => s.argv[0] == "systemd-run"), false);
    });

    test("does not delete the version that runs", async () => {
        const refused = async versions => {
            host(versions);
            return await startSystemUpdate().then(() => false, ex => /could delete/.test(ex.message));
        };
        const failed = { contents: [{ "tries-left": 0 }] };
        for (const newer of [{}, { incomplete: true }, failed])
            assert.equal(await refused({ 1: {}, 2: newer }), true);
        assert.equal(await refused({ 1: { protected: true }, 2: {} }), false);
        for (const newer of [{ partial: true }, { pending: true }])
            assert.equal(await refused({ 1: {}, 2: newer }), false);
        assert.equal(await refused({ 0: {}, 1: {} }), false);
    });

    test("removes what an interrupted one left, and only then", async () => {
        const last = async () => { await startSystemUpdate(); return stub.spawns.at(-1).argv };
        host({ 1: {} });
        assert.equal((await last()).at(-1), "");
        host({ 1: {}, 2: { partial: true } });
        const argv = await last();
        assert.equal(argv.at(-1), "partial");
        assert.equal(argv.includes("--unit=cockpit-machined-system-update.service"), true);
        assert.deepEqual(argv.slice(argv.indexOf("--") + 1, argv.indexOf("-c")), ["/usr/bin/env", "sh"]);
    });

    test("keeps what was printed and how it ended", () => {
        const tool = path.join(dir, "tool");
        fs.writeFileSync(tool, `#!/bin/sh\necho "$1"; echo "$1" >> ${dir}/calls; [ ! -e ${dir}/$1-fails ]`, { mode: 0o755 });
        const run = partial => {
            fs.writeFileSync(path.join(dir, "calls"), "");
            const { status } = spawnSync("sh", ["-c", UPDATE.replaceAll("/usr/lib/systemd/systemd-sysupdate", tool), "sh", path.join(dir, "job"), partial]);
            assert.equal(fs.readFileSync(path.join(dir, "job/status"), "utf8"), `${status}\n`);
            assert.equal(fs.readFileSync(path.join(dir, "job/log"), "utf8"), fs.readFileSync(path.join(dir, "calls"), "utf8"));
            return [status, fs.readFileSync(path.join(dir, "calls"), "utf8")];
        };
        assert.deepEqual(run(""), [0, "update\n"]);
        assert.deepEqual(run("partial"), [0, "vacuum\nupdate\n"]);
        fs.writeFileSync(path.join(dir, "update-fails"), "");
        assert.deepEqual(run(""), [1, "update\n"]);
        fs.writeFileSync(path.join(dir, "vacuum-fails"), "");
        assert.deepEqual(run("partial"), [1, "vacuum\n"]);
    });
});
