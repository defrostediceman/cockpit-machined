/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Backups: what the page makes of the answers of the program, and the VM that it sets up from a backup */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, describe, test } from 'node:test';
import cockpit from 'cockpit';

import {
    DAYS, backupHealth, listBackups, newPassword, problemText, recoverySheet, restoreBackup, restoredConfig, saveSettings,
} from '../../src/machinedApi/backups';

const { cockpitStub } = globalThis;
const PROGRAM = fs.readFileSync(new URL("../../packaging/cockpit-machined-backup", import.meta.url), "utf8");

const SETTINGS = {
    repository: "/srv/it's here",
    host: "host1",
    exclude: [],
    schedule: null,
    keep: { last: 3, daily: 7, weekly: 4, monthly: 6 },
};
const NETWORK = bridge => `[Match]\nName=vt-web\n\n[Network]\nBridge=${bridge}\n\n[BridgeVLAN]\nPVID=10\nEgressUntagged=10\n`;
const DETAILS = {
    name: "web",
    argv: ["systemd-vmspawn", "--machine=web", "--cpus=2", "--ram=4096M", "--grow-image=20480M", "--network-tap", "--extra-drive=raw:scsi-cd:/srv/a.iso",
        "--extra-drive=raw:/var/lib/cockpit-machined/disks/web/disk1.raw", "--bind=/srv/files:/mnt", "--evil=/etc/shadow"],
    files: [{ file: "image/disk.raw", size: 1 }, { file: "disks/disk1.raw", size: 1 }],
    leftOut: ["/srv/a.iso"],
    config: {
        "50-cockpit.conf": "[Service]\nEnvironment=SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:aa:00:01\n" +
            "Environment=\"X= -device virtio-net-pci,netdev=cockpit-net2,mac=52:54:00:aa:00:02,bus=x\"\n",
        "50-cockpit-vm-web.network": NETWORK("br0"),
        "50-cockpit-vm-web@2.network": NETWORK("br1"),
    },
};

beforeEach(() => cockpitStub.reset());

/* What the unit of systemd runs */
cockpit.dbus = (_service, options) => ({
    options,
    call: async (_path, _iface, method) =>
        method == "LoadUnit" ? ["/unit"] : [{ v: [["systemd-vmspawn", ["systemd-vmspawn", "--network-tap"], false, 0, 0, 0, 0, 0, 0, 0]] }],
});

describe("backupHealth", () => {
    const status = more => ({ running: false, overdue: false, guests: ["vm-a"], config: { exclude: [] }, state: { ended: 1, guests: { "vm-a": { code: null, good: 1 } } }, ...more });

    test("says the most important thing", () => {
        const failed = { ended: 1, guests: { "vm-a": { code: null }, "vm-b": { code: "CHANGED" } } };
        assert.equal(backupHealth(status()), "good");
        assert.equal(backupHealth(status({ state: {} })), "never");
        assert.equal(backupHealth(status({ guests: ["vm-a", "vm-b"] })), "some");
        assert.equal(backupHealth(status({ guests: ["vm-a", "vm-b"], config: { exclude: ["vm-b"] } })), "good");
        assert.equal(backupHealth(status({ overdue: true })), "overdue");
        assert.equal(backupHealth(status({ overdue: true, state: failed })), "failed");
        assert.equal(backupHealth(status({ state: { ...failed, problem: { code: "MISSING", detail: "" } } })), "problem");
        assert.equal(backupHealth(status({ running: true, state: failed })), "running");
    });
});

describe("problems", () => {
    test("each code of the program has a sentence, or a detail", () => {
        const codes = new Set([...PROGRAM.matchAll(/Problem\("([A-Z_]+)"/g), ...PROGRAM.matchAll(/\d+: "([A-Z_]+)"/g)].map(match => match[1]));
        assert.ok(codes.size > 12);
        for (const code of codes) {
            if (!["RESTIC", "QEMU", "ERROR"].includes(code))
                assert.notEqual(problemText({ code, detail: "" }, "web"), "", code);
        }
        assert.equal(problemText({ code: "RESTIC", detail: "Fatal: x" }), "Fatal: x");
    });

    test("an answer of the program with a problem is an error with that sentence", async () => {
        cockpitStub.onSpawn(() => cockpitStub.fail({ exit_status: 1, output: '{"code": "MISSING", "detail": ""}' }));
        await assert.rejects(listBackups(), /There are no backups at this place/);
        cockpitStub.onSpawn(() => cockpitStub.fail({ exit_status: 127, message: "not found" }));
        await assert.rejects(listBackups(), /not found/);
    });
});

describe("set-up", () => {
    test("secrets are only on standard input", async () => {
        cockpitStub.onSpawn(() => "null");
        await saveSettings(SETTINGS, { password: "s3cret", env: ["KEY=t0ken"], create: true });
        const [{ argv, options, input }] = cockpitStub.spawns;
        assert.equal(options.superuser, "require");
        assert.doesNotMatch(argv.join(" "), /s3cret|t0ken/);
        assert.deepEqual(JSON.parse(input), { ...SETTINGS, password: "s3cret", env: ["KEY=t0ken"], create: true });
    });

    test("passwords are long, different and easy to read out", () => {
        assert.match(newPassword(), /^([a-z2-9]{8}-){3}[a-z2-9]{8}$/);
        assert.notEqual(newPassword(), newPassword());
    });

    test("the recovery sheet has commands that work", () => {
        const sheet = recoverySheet(SETTINGS, "s3cret");
        assert.match(sheet, /Password: s3cret/);
        assert.ok(sheet.includes("restic -r '/srv/it'\\''s here' snapshots"));
    });

    test("the days are those of the program", () => {
        assert.ok(PROGRAM.includes(`DAYS = [${DAYS.map(day => `"${day}"`).join(", ")}]`));
    });
});

describe("a restored VM", () => {
    test("has what this page can set up, under its new name", () => {
        const { config, disks, missing, leftOut } = restoredConfig("web2", DETAILS, { bridges: ["br0", "br1"], keepMac: false });
        assert.deepEqual([config.cpus, config.memory, config.diskSize, config.network, config.bridge, config.vlan, config.mac], [2, 4096, 20480, "tap", "br0", 10, undefined]);
        assert.deepEqual(disks, ["/var/lib/cockpit-machined/disks/web2/disk1.raw"]);
        assert.deepEqual([missing, leftOut], [[], ["/srv/a.iso", "/srv/files"]]);
        assert.equal(config.cards.length, 1);
        assert.notEqual(config.cards[0].mac, "52:54:00:aa:00:02");
        assert.doesNotMatch(JSON.stringify([config, disks]), /evil|\/web\/|a\.iso|srv/);
    });

    test("keeps its addresses when the original is gone", () => {
        const { config } = restoredConfig("web", DETAILS, { bridges: ["br0", "br1"], keepMac: true });
        assert.equal(config.mac, "52:54:00:aa:00:01");
        assert.equal(config.cards[0].mac, "52:54:00:aa:00:02");
    });

    test("has no network in the place of one that this host lacks", () => {
        const { config, missing } = restoredConfig("web", DETAILS, { bridges: [], keepMac: true });
        assert.deepEqual([config.network, config.mac, config.cards, missing], ["none", undefined, [], ["br0", "br1"]]);
    });

    test("its settings are there before its disks, and go when those cannot be restored", async () => {
        const order = [];
        cockpitStub.onSpawn(argv => {
            if (argv[0] == "networkctl" && argv[1] == "list")
                return '{"Interfaces":[]}';
            if (argv[0] == "systemd-run") {
                order.push("restore");
                assert.deepEqual(argv.slice(-3), ["restore", "abc12345", "web2"]);
                assert.match(cockpitStub.replaced["/etc/systemd/system/systemd-vmspawn@web2.service.d/50-cockpit.conf"] ?? "", /raw:\/var\/lib\/cockpit-machined\/disks\/web2\/disk1.raw/);
                return cockpitStub.fail({ exit_status: 1, output: '{"code": "RESTORE_SPACE", "detail": ""}' });
            }
            if (argv[0] == "sh" && argv.includes("/var/lib/machines"))
                return cockpitStub.fail({ exit_status: 1 });
            if (argv[0] == "sh" && /rm -f "\$1\$2"/.test(argv[2]))
                order.push("forget");
            return undefined;
        });
        await assert.rejects(restoreBackup({ id: "abc12345" }, DETAILS, "web2", false), /too little free space/);
        assert.deepEqual(order, ["forget", "restore", "forget"]);
        await assert.rejects(restoreBackup({ id: "abc12345" }, DETAILS, "../x", false), /not a valid name/);
    });
});
