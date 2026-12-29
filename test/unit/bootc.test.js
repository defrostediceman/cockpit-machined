/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The image of a bootc host: what bootc and the registry say, and the scripts
 * run for real with stand-ins for their commands.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
    CHECK, IMAGE_IDS, autoUpdateCommand, checkForUpdate, digestsOf, parseAutoUpdate, parseStatus, previousIsNewer, restartHost, restartsHost, updatedFrom,
} from '../../src/machinedApi/bootc.ts';

const stub = globalThis.cockpitStub;
const A = "sha256:" + "a".repeat(64);
const B = "sha256:" + "b".repeat(64);
const C = "sha256:" + "c".repeat(64);

/* As bootc 1.17 prints it on a host with composefs */
const entry = (digest, timestamp, more = {}) => ({
    cachedUpdate: null,
    composefs: { bootDigest: "f8", bootType: "Uki", bootloader: "systemd", missingVerityAllowed: true, verity: "65" },
    downloadOnly: false,
    image: {
        architecture: "amd64",
        image: { image: "registry.example.org/os:45", transport: "registry" },
        imageDigest: digest,
        timestamp,
        version: null,
    },
    ostree: null,
    pinned: false,
    ...more,
});
const status = (more = {}) => JSON.stringify({
    apiVersion: "org.containers.bootc/v1",
    kind: "BootcHost",
    status: { booted: entry(A, "2026-12-25T14:49:27.542806660Z"), rollback: null, staged: null, rollbackQueued: false, usrOverlay: null, ...more },
});

describe("the versions", () => {
    test("an overlay over /usr, and for how long", () => {
        const overlay = usrOverlay => parseStatus(status({ usrOverlay })).usrOverlay;
        assert.equal(overlay(null), null);
        assert.deepEqual(overlay({ accessMode: "readWrite", persistence: "transient" }), { writable: true, persistent: false });
        assert.deepEqual(overlay({ accessMode: "readWrite", persistence: "persistent" }), { writable: true, persistent: true });
        assert.deepEqual(overlay({ accessMode: "readOnly", persistence: "transient" }), { writable: false, persistent: false });
    });

    test("of a host with composefs", () => {
        const host = parseStatus(status({ rollback: entry(B, "2026-12-24T14:20:41.451526511Z") }));
        assert.deepEqual(host.booted, {
            image: "registry.example.org/os:45",
            transport: "registry",
            version: null,
            built: Date.UTC(2026, 11, 25, 14, 49, 27, 542),
            digest: A,
            architecture: "amd64",
            deployment: { kind: "composefs", verity: "65" },
            pinned: false,
            downloadOnly: false,
        });
        assert.equal(host.rollback.digest, B);
        assert.equal(host.staged, null);
        assert.equal(previousIsNewer(host), false);
    });

    test("of a host that was not installed from an image", () => {
        const host = parseStatus(status({ booted: { image: null, ostree: { checksum: "1" } } }));
        assert.equal(host.booted.image, null);
        assert.equal(host.booted.built, null);
        assert.equal(parseStatus('{"status":{"booted":null}}').booted, null);
    });

    test("a previous version that is newer did not start, or was rolled back", () => {
        const newer = entry(B, "2026-12-26T00:00:00Z");
        assert.equal(previousIsNewer(parseStatus(status({ rollback: newer }))), true);
        assert.equal(previousIsNewer(parseStatus(status({ rollback: newer, rollbackQueued: true }))), false);
        // another image says nothing about that
        newer.image.image.image = "registry.example.org/other:45";
        assert.equal(previousIsNewer(parseStatus(status({ rollback: newer }))), false);
    });
});

test("what the booted version is an update of", () => {
    const from = (more, built = "2026-12-24T00:00:00Z") => updatedFrom(parseStatus(status({ rollback: entry(B, built), ...more })));
    assert.equal(from().digest, B);
    // the host was rolled back, whether or not it is about to return
    assert.equal(from({}, "2026-12-26T00:00:00Z"), null);
    assert.equal(from({ rollbackQueued: true }, "2026-12-26T00:00:00Z"), null);
    assert.equal(from({}, null), null);
});

describe("checking for updates", () => {
    beforeEach(() => stub.reset());

    const index = JSON.stringify({
        manifests: [
            { digest: B, platform: { architecture: "amd64" } },
            { digest: C, platform: { architecture: "arm64" } },
        ]
    });

    test("an image for several architectures has more than one digest", () => {
        assert.deepEqual(digestsOf("a".repeat(64) + "\n" + index, "amd64"), [A, B]);
        assert.deepEqual(digestsOf("a".repeat(64) + '\n{"layers":[]}', "amd64"), [A]);
    });

    const check = async (output, more) => {
        stub.onSpawn(argv => argv[2] == CHECK ? output : undefined);
        return await checkForUpdate(parseStatus(status(more)));
    };
    const plain = digest => digest.slice(7) + '\n{"layers":[]}';

    test("tells which version the registry has", async () => {
        const rollback = entry(B, "2026-12-26T00:00:00Z");
        assert.equal(await check(plain(A)), "current");
        assert.equal(await check(plain(B)), "available");
        assert.equal(await check(plain(B), { rollback }), "previous");
        assert.equal(await check(plain(C), { rollback }), "available");
        assert.equal(await check(plain(C), { staged: entry(C, null) }), "staged");
        // the running version by the digest of its architecture
        assert.equal(await check("d".repeat(64) + "\n" + index, { booted: entry(B, null) }), "current");
        assert.equal(await check("d".repeat(64) + "\n" + index, { booted: entry(C, null) }), "available");
        assert.equal(stub.spawns[0].argv.at(-1), "docker://registry.example.org/os:45");
    });

    test("with OSTree, goes by the configuration of the image too", async () => {
        const ids = { c1: A, c2: B, c3: "" };
        const ostree = checksum => ({ composefs: null, ostree: { checksum, deploySerial: 0, stateroot: "default" } });
        const found = async (registry, more = {}) => {
            stub.onSpawn(argv => argv[2] == CHECK
                ? plain(C)
                : argv[2] == IMAGE_IDS
                    ? argv.slice(5).map(c => `${c} ${ids[c]}\n`)
                            .join("") + `registry ${registry}\n`
                    : undefined);
            return await checkForUpdate(parseStatus(status({ booted: entry(A, null, ostree("c1")), rollback: entry(B, null, ostree("c2")), ...more })));
        };
        assert.equal(await found(A), "current");
        assert.equal(await found(B), "previous");
        assert.equal(await found(C), "available");
        assert.equal(await found(B, { staged: entry(B, null, ostree("c2")), rollback: null }), "staged");
        assert.equal(await found("", { booted: entry(A, null, ostree("c3")), rollback: null }), "available");
    });

    test("follows the image that was switched to", async () => {
        const staged = entry(B, null);
        staged.image.image.image = "registry.example.org/other:1";
        await check(plain(B), { staged });
        assert.equal(stub.spawns[0].argv.at(-1), "docker://registry.example.org/other:1");
    });

    test("needs an image", async () => {
        await assert.rejects(check("", { booted: { image: null } }), /cannot be checked for updates/);
        assert.equal(stub.spawns.length, 0);
    });
});

describe("the scripts", () => {
    let dir;
    const file = name => path.join(dir, name);
    const tool = (name, script) => fs.writeFileSync(file("bin/" + name), "#!/bin/sh\n" + script, { mode: 0o755 });
    const run = (script, ...args) => spawnSync("/bin/sh", ["-c", script, "sh", ...args],
                                               { encoding: "utf8", env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir } });
    const calls = () => fs.readFileSync(file("calls"), "utf8").split("\n")
            .filter(Boolean);

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "bootc-"));
        fs.mkdirSync(file("bin"));
        fs.writeFileSync(file("calls"), "");
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    test("the check gives the digest of what the registry has, byte for byte", () => {
        const manifest = '{"layers":[],\n "x": "\\\\n"}';
        fs.writeFileSync(file("manifest"), manifest);
        tool("skopeo", 'echo "$*" >> "$DIR/calls"; cat "$DIR/manifest"');
        const { stdout, status } = run(CHECK, "docker://img");
        assert.equal(status, 0);
        assert.deepEqual(digestsOf(stdout, null), ["sha256:" + crypto.createHash("sha256").update(manifest)
                .digest("hex")]);
        assert.match(calls()[0], /^inspect --raw (--authfile \S+ )?docker:\/\/img$/);
    });

    test("the image IDs come from the commits and from the registry", () => {
        const config = '{"os":"linux"}';
        tool("skopeo", `echo "$*" >> "$DIR/calls"; printf %s '${config}'`);
        const manifest = `{"schemaVersion":2,"config":{"mediaType":"x","digest":"${B}","size":5},"layers":[{"digest":"${A}"}]}`;
        tool("ostree", `[ "$4" = c1 ] || exit 1; echo "'"'${manifest}'"'"`);
        const { stdout, status } = run(IMAGE_IDS, "docker://img", "c1", "c2");
        assert.equal(status, 0);
        const id = crypto.createHash("sha256").update(config)
                .digest("hex");
        assert.equal(stdout, `c1 ${B}\nc2 \nregistry sha256:${id}\n`);
        assert.match(calls()[0], /^inspect --raw --config (--authfile \S+ )?docker:\/\/img$/);
    });

    test("the check fails with what skopeo says", () => {
        tool("skopeo", "echo 'manifest unknown' >&2; exit 1");
        const { stdout, stderr, status } = run(CHECK, "docker://img");
        assert.notEqual(status, 0);
        assert.equal(stdout, "");
        assert.match(stderr, /manifest unknown/);
    });
});

describe("restarting", () => {
    beforeEach(() => stub.reset());
    const ran = () => stub.spawns.map(s => s.argv.join(" ")).filter(c => !c.includes("status"));

    test("an update that was only downloaded is made the next one first", async () => {
        await restartHost(parseStatus(status({ staged: entry(B, null) })));
        assert.deepEqual(ran(), ["systemctl reboot"]);
        await restartHost(parseStatus(status({ staged: entry(B, null, { downloadOnly: true }) })));
        assert.deepEqual(ran().slice(1), ["bootc upgrade --from-downloaded", "systemctl reboot"]);
    });
});

describe("automatic updates", () => {
    const exec = argv => `{ path=/usr/bin/bootc ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; pid=0 }`;

    test("whether they restart the host", () => {
        assert.equal(restartsHost(exec("/usr/bin/bootc upgrade --apply --quiet")), true);
        assert.equal(restartsHost(exec("/usr/bin/bootc upgrade --quiet")), false);
        assert.equal(restartsHost(exec("/usr/bin/bootc upgrade --quiet") + " ; " + exec("/usr/bin/systemctl reboot")), true);
        assert.equal(restartsHost(exec("/usr/local/bin/update")), null);
        assert.equal(restartsHost(""), null);
        assert.equal(restartsHost(exec("/bin/sh -c 'bootc upgrade; reboot'")), null);
        assert.equal(restartsHost(exec("/usr/bin/bootc switch other")), null);
    });

    test("the state of the timer", () => {
        const service = "ActiveState=inactive\nExecStart=" + exec("/usr/bin/bootc upgrade --apply --quiet") + "\n";
        const on = parseAutoUpdate("LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n", service, '[{"next":1798160400000000,"last":0}]');
        assert.deepEqual(on, { exists: true, enabled: true, active: true, running: false, restarts: true, next: 1798160400000, maskable: false });
        // turned on, but its conditions are not met
        const skipped = parseAutoUpdate("LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n", service, "[]");
        assert.deepEqual([skipped.enabled, skipped.active, skipped.next], [true, false, null]);
        const masked = parseAutoUpdate("LoadState=masked\nActiveState=inactive\nUnitFileState=masked\n", service, "");
        assert.deepEqual([masked.exists, masked.enabled], [true, false]);
        assert.equal(parseAutoUpdate("LoadState=not-found\nActiveState=inactive\nUnitFileState=\n", "", "[]").exists, false);
    });

    test("a timer of the image is turned off with a mask, and one in /etc cannot be masked", () => {
        const timer = "bootc-fetch-apply-updates.timer";
        const command = (state, dir) => autoUpdateCommand(
            parseAutoUpdate(`LoadState=loaded\nActiveState=inactive\nUnitFileState=${state}\nFragmentPath=${dir}/${timer}\n`, "", "[]"));
        assert.equal(command("enabled", "/usr/lib/systemd/system"), `sudo systemctl stop ${timer} && sudo systemctl mask ${timer}`);
        assert.equal(command("enabled", "/etc/systemd/system"), `sudo systemctl disable --now ${timer}`);
        assert.equal(command("masked", "/etc/systemd/system"), `sudo systemctl unmask ${timer} && sudo systemctl enable --now ${timer}`);
    });
});
