/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Backups: what the page makes of the answers of the program, and the VM that it sets up from a backup */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, describe, test } from 'node:test';
import cockpit from 'cockpit';

import {
    DAYS, backupHealth, findContainers, guestName, listBackups, newPassword, problemText, readContainerBackup, readHost, recoverySheet, restoreBackup,
    restoreContainer, restoreProgress, restoredConfig, saveNotifications, saveSettings,
} from '../../src/machinedApi/backups';

const { cockpitStub } = globalThis;
const SOURCE = new URL("../../programs/cockpit-machined-helper/", import.meta.url);
const PROGRAM = fs.readdirSync(SOURCE).map(name => fs.readFileSync(new URL(name, SOURCE), "utf8"))
        .join("");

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
    machineId: "00112233445566778899aabbccddeeff",
    autostart: true,
    argv: ["systemd-vmspawn", "--quiet", "--register=yes", "--keep-unit", "--machine=web", "--cpus=2", "--ram=4096M", "--grow-image=20480M", "--network-tap", "--extra-drive=raw:scsi-cd:/srv/a.iso",
        "--extra-drive=raw:/var/lib/cockpit-machined/disks/web/disk1.raw", "--bind=/srv/files:/mnt", "--bind-ro=/srv/iso:/iso", "--evil=/etc/shadow"],
    files: [{ file: "image/disk.raw", size: 1 }, { file: "disks/disk1.raw", size: 1 }],
    leftOut: ["/srv/a.iso"],
    config: {
        "50-cockpit.conf": "[Unit]\nAfter=systemd-vmspawn@router.service\nAfter=systemd-vmspawn@db.service\n[Service]\n" +
            "ExecStartPost=-sh -c 'test -z \"$$(systemctl show -P Job machines.target)\" || waitpid -t 30 $$MAINPID'\nEnvironment=SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:aa:00:01\n" +
            "Environment=\"X= -device virtio-net-pci,netdev=cockpit-net2,mac=52:54:00:aa:00:02,bus=x -device usb-host,bus=cockpit-usb.0,vendorid=0x46f4,productid=0x0001\"\n",
        "cockpit-authorized-keys": "ssh-ed25519 AAAA anna\n",
        "50-cockpit-vm-web.network": NETWORK("br0"),
        "50-cockpit-vm-web@2.network": NETWORK("br1"),
    },
};

const HOST = {
    machineId: DETAILS.machineId,
    hasOriginal: false,
    bridges: ["br0", "br1"],
    directories: new Map([["/srv/files", "/srv/files"], ["/srv/iso", "/srv/iso"]]),
    before: new Map([["router", new Set(["router"])], ["db", new Set(["db", "router"])]]),
    macs: [],
};
const without = file => ({ ...DETAILS, config: Object.fromEntries(Object.entries(DETAILS.config).filter(([name]) => name != file)) });

beforeEach(() => cockpitStub.reset());

/* The VMs that each VM of this host starts after */
let after = {};

/* What the unit of systemd runs, with the drop-in that the page has written */
const commandLine = unit => cockpitStub.replaced[`/etc/systemd/system${unit}.d/50-cockpit.conf`]?.match(/\nExecStart=(.+)/)[1].split(" ") ??
    ["systemd-vmspawn", "--network-tap"];
cockpit.dbus = (_service, options) => ({
    options,
    call: async (path, _iface, method, args) =>
        method == "LoadUnit"
            ? ["/" + args[0]]
            : args[1] == "After"
                ? [{ v: ["network.target", ...(after[/@(.+)\.service$/.exec(path)[1]] ?? []).map(name => `systemd-vmspawn@${name}.service`)] }]
                : [{ v: [["systemd-vmspawn", commandLine(path), false, 0, 0, 0, 0, 0, 0, 0]] }],
});

describe("backupHealth", () => {
    const status = more => ({ running: false, overdue: false, guests: ["vm-a"], config: { exclude: [] }, state: { ended: 1, guests: { "vm-a": { code: null, good: 1 } } }, ...more });

    test("says the most important thing", () => {
        const failed = { ended: 1, guests: { "vm-a": { code: null }, "vm-b": { code: "CHANGED" } } };
        assert.equal(backupHealth(status()), "good");
        assert.equal(backupHealth(status({ state: {} })), "never");
        assert.equal(backupHealth(status({ state: { started: 1, guests: { "vm-a": { code: null, good: 1 } } } })), "stopped");
        assert.equal(backupHealth(status({ guests: ["vm-a", "vm-b"] })), "some");
        assert.equal(backupHealth(status({ guests: ["vm-a", "vm-b"], config: { exclude: ["vm-b"] } })), "good");
        // a container that was added to the others
        assert.equal(backupHealth(status({ guests: ["vm-a", "podman-app@alice"] })), "some");
        assert.equal(backupHealth(status({ overdue: true })), "overdue");
        assert.equal(backupHealth(status({ overdue: true, state: failed })), "failed");
        assert.equal(backupHealth(status({ state: { ...failed, problem: { code: "MISSING", detail: "" } } })), "problem");
        assert.equal(backupHealth(status({ running: true, state: failed })), "running");
    });
});

describe("problems", () => {
    test("each code of the program has a sentence, or a detail", () => {
        const codes = new Set([...PROGRAM.matchAll(/problem\{"([A-Z_]+)"/g), ...PROGRAM.matchAll(/\d+: +"([A-Z_]+)"/g)].map(match => match[1]));
        assert.ok(codes.size > 12);
        for (const code of codes) {
            // the last two are for vmstorage.ts
            if (!["RESTIC", "QEMU", "PODMAN", "DELIVERY", "ERROR", "NOT_ATTACHED", "NOT_LARGER"].includes(code))
                assert.notEqual(problemText({ code, detail: "" }, "web"), "", code);
        }
        assert.equal(problemText({ code: "RESTIC", detail: "Fatal: x" }), "Fatal: x");
        assert.equal(problemText({ code: "THERE", detail: "/srv/app.restored-abc12345" }), "/srv/app.restored-abc12345 already exists. Move or rename it first.");
        // as the problem of a whole run it has no name but the one in its detail
        assert.match(problemText({ code: "PAUSED", detail: "podman-app@alice" }), /^app@alice is still paused/);
        assert.match(problemText({ code: "CLOCK", detail: "ct-web" }), /^Old backups of web were not deleted/);
    });

    test("an answer of the program with a problem is an error with that sentence", async () => {
        cockpitStub.onSpawn(() => cockpitStub.fail({ exit_status: 1, output: '{"code": "MISSING", "detail": ""}' }));
        await assert.rejects(listBackups(), /No backup repository was found/);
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

        await saveNotifications({ address: "https://ntfy.example.com/s3cret", token: "t0ken", good: "" });
        assert.deepEqual(cockpitStub.spawns[1].argv.slice(-3), ["cockpit-machined-helper", "notify", "setup"]);
        assert.doesNotMatch(cockpitStub.spawns[1].argv.join(" "), /s3cret|t0ken/);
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
        assert.ok(new RegExp(`days += \\[\\]string{${DAYS.map(day => `"${day}"`).join(", ")}}`).test(PROGRAM));
    });
});

describe("containers", () => {
    test("have the names of their services", () => {
        assert.deepEqual(["vm-ct-a", "ct-web", "podman-app@alice", "podman-vm-b"].map(guestName), ["ct-a", "web", "app@alice", "vm-b"]);
    });

    test("are looked for, shown and restored by the program, under no other name", async () => {
        cockpitStub.onSpawn(argv => argv.at(-1) == "look" ? '{"containers": {"ct-web": {"name": "web"}}, "problem": {"code": "PODMAN", "detail": "podman of root: no"}}' : argv.at(-2) == "show" ? '{"leftOut": ["/srv/a"]}' : "null");
        assert.deepEqual(await findContainers(), { containers: { "ct-web": { name: "web" } }, problem: "podman of root: no" });
        assert.deepEqual((await readContainerBackup("abc12345")).leftOut, ["/srv/a"]);
        await restoreContainer("abc12345");
        const { argv } = cockpitStub.spawns.at(-1);
        assert.deepEqual([argv[0], argv.slice(-4)], ["systemd-run", ["cockpit-machined-helper", "backup", "restore", "abc12345"]]);
        assert.ok(argv.includes("--unit=cockpit-machined-restore-abc12345"));
        assert.equal(restoreProgress("abc12345"), "/run/cockpit-machined/backup/restore-abc12345.json");

        cockpitStub.onSpawn(() => cockpitStub.fail({ exit_status: 1, output: '{"code": "USER", "detail": "alice"}' }));
        await assert.rejects(restoreContainer("abc12345"), /The user alice does not exist/);
    });
});

describe("a restored VM", () => {
    test("has what this page can set up, under its new name", () => {
        const { config, disks, shares, leftOut } = restoredConfig("web2", DETAILS, HOST, false);
        assert.deepEqual([config.cpus, config.memory, config.diskSize, config.network, config.bridge, config.vlan], [2, 4096, 20480, "tap", "br0", 10]);
        assert.deepEqual(config.order, { after: ["router", "db"], delay: 30 });
        assert.equal(config.sshKeys, "ssh-ed25519 AAAA anna");
        assert.deepEqual(disks, ["/var/lib/cockpit-machined/disks/web2/disk1.raw"]);
        assert.deepEqual(shares.map(({ source, target, readOnly }) => [source, target, readOnly]), [["/srv/files", "/mnt", false], ["/srv/iso", "/iso", true]]);
        assert.deepEqual(leftOut, [
            "Not in this backup: /srv/a.iso",
            "MAC addresses, replaced with new ones: 52:54:00:aa:00:01, 52:54:00:aa:00:02",
            "USB devices, to be added again on the page of the VM: 46f4:0001",
            "systemd-vmspawn options not set by Cockpit: --evil=/etc/shadow",
        ]);
        assert.equal(config.cards.length, 1);
        assert.doesNotMatch(JSON.stringify([config, disks]), /evil|\/web\/|a\.iso|srv|aa:00:0/);
    });

    test("keeps its addresses when the original is gone, also one that was never set", () => {
        const { config, leftOut } = restoredConfig("web", DETAILS, HOST, true);
        assert.equal(config.mac, "52:54:00:aa:00:01");
        assert.equal(config.cards[0].mac, "52:54:00:aa:00:02");
        assert.doesNotMatch(leftOut.join(), /MAC/);
        assert.equal(restoredConfig("web2", without("50-cockpit.conf"), HOST, true).config.mac, "d2:e7:bf:4d:31:04");
        for (const machineId of [undefined, "", "uninitialized", "../x"])
            assert.equal("mac" in restoredConfig("web", { ...without("50-cockpit.conf"), machineId }, HOST, true).config, false);
    });

    test("starts again after a crash if it did", () => {
        const dropin = DETAILS.config["50-cockpit.conf"] + "Restart=on-failure\nRestartSec=10\n";
        assert.equal(restoredConfig("web", { ...DETAILS, config: { ...DETAILS.config, "50-cockpit.conf": dropin } }, HOST, true).config.restart, true);
        assert.equal(restoredConfig("web", DETAILS, HOST, true).config.restart, false);
        assert.equal(restoredConfig("web", without("50-cockpit.conf"), HOST, true).config.restart, false);
    });

    test("keeps an address that a file of the user sets", () => {
        const set = (value, file = "10-mac.conf", base = without("50-cockpit.conf")) => restoredConfig(
            "web", { ...base, config: { ...base.config, [file]: `[Service]\nEnvironment=${value}\n#Environment=SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:aa:00:09\n` } }, HOST, true);
        assert.equal(set("SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:aa:00:07").config.mac, "52:54:00:aa:00:07");
        assert.equal(set('A=b "SYSTEMD_VMSPAWN_NETWORK_MAC=52-54-00-AA-00-07"').config.mac, "52:54:00:aa:00:07");
        // in the order of systemd
        assert.equal(set("SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:aa:00:07", "10-mac.conf", DETAILS).config.mac, "52:54:00:aa:00:01");
        assert.equal(set("SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:aa:00:07", "90-mac.conf", DETAILS).config.mac, "52:54:00:aa:00:07");
        const { config, leftOut } = set("SYSTEMD_VMSPAWN_NETWORK_MAC=5254.00aa.0007");
        assert.match(config.mac, /^52:54:00:.*:/);
        assert.ok(leftOut.includes("MAC addresses, replaced with new ones: 5254.00aa.0007"));
    });

    test("names the options that it gets in another form", () => {
        const known = ["-n", "--console=headless", "--notify-ready=no", "--ram=4G", "--firmware-features=secure-boot,enrolled-keys", "--extra-drive=/srv/a", "--extra-drive=qcow2:/srv/b",
            "--load-credential=ssh.authorized_keys.root:/etc/systemd/system/systemd-vmspawn@web.service.d/cockpit-authorized-keys"];
        const others = ["--ram=4G:16G", "--ram=1.5G", "--console=gui", "--extra-drive=raw:nvme:/var/lib/cockpit-machined/disks/web/d.raw", "--load-credential=ssh.authorized_keys.root:/root/k"];
        const { leftOut } = restoredConfig("web", { ...DETAILS, argv: ["systemd-vmspawn", ...known, ...others] }, HOST, true);
        assert.equal(leftOut.at(-1), "systemd-vmspawn options not set by Cockpit: " + others.join(", "));
    });

    test("gets another address than one that a VM of this host has", () => {
        const macs = [{ name: "web-restored", mac: "52:54:00:aa:00:01" }, { name: "web", mac: "52:54:00:aa:00:02" }];
        const { config, leftOut } = restoredConfig("web", DETAILS, { ...HOST, macs }, true);
        assert.match(config.mac, /^52:54:00:/);
        assert.notEqual(config.mac, "52:54:00:aa:00:01");
        // that is what an earlier one of its name has left, which goes
        assert.equal(config.cards[0].mac, "52:54:00:aa:00:02");
        assert.ok(leftOut.includes("MAC addresses, replaced with new ones: 52:54:00:aa:00:01"));
    });

    test("does without what this host lacks, which is named", () => {
        const before = new Map([["db", new Set(["db", "web"])]]);
        const { config, shares, leftOut } = restoredConfig("web", { ...DETAILS, config: { ...DETAILS.config, "override.conf": "" } },
                                                           { ...HOST, bridges: [], directories: new Map(), before }, true);
        assert.deepEqual([config.network, config.mac, config.cards, config.order, shares], ["none", undefined, [], { after: [], delay: 30 }, []]);
        assert.deepEqual(leftOut.slice(1, -1), [
            "Network interfaces on bridges that VMs cannot use on the host: br0, br1",
            "Shared directories that are missing or cannot be shared: /srv/files, /srv/iso",
            "USB devices, to be added again on the page of the VM: 46f4:0001",
            "Start order after VMs that are not on the host: router",
            "Start order after VMs that already start after this one: db",
            "Unit settings not created by Cockpit: override.conf",
        ]);
    });

    test("cannot get directories that would break the VM, or an order that is no name", () => {
        const argv = ["systemd-vmspawn", "--bind=/", "--bind=srv:/x", "--bind=/srv/files:../x", "--bind-ro=/var"];
        const config = { "50-cockpit.conf": "After=systemd-vmspawn@constructor.service\nAfter=systemd-vmspawn@../x.service\n" };
        const plan = restoredConfig("web", { ...DETAILS, argv, config }, { ...HOST, directories: new Map([["/srv/files", "/srv/files"], ["/var", "/var"]]) }, true);
        assert.deepEqual([plan.shares, plan.config.order], [[], { after: [], delay: 0 }]);
        assert.ok(plan.leftOut.includes("Start order after VMs that are not on the host: constructor, ../x"));
    });

    test("cannot get two directories in one place, or one directory with two kinds of access", () => {
        const argv = ["systemd-vmspawn", "--bind=/srv/files:/x", "--bind-ro=/srv/link:/y", "--bind=/srv/iso:/x", "--bind=/srv/link:/z"];
        const directories = new Map([...HOST.directories, ["/srv/link", "/srv/files"]]);
        const { shares, leftOut } = restoredConfig("web", { ...DETAILS, argv }, { ...HOST, directories }, true);
        assert.deepEqual(shares, [{ source: "/srv/files", target: "/x", readOnly: false }, { source: "/srv/files", target: "/z", readOnly: false }]);
        assert.ok(leftOut.includes("Shared directories that are missing or cannot be shared: /srv/link, /srv/iso"));
    });

    test("this host is asked for what the backup needs", async () => {
        after = { db: ["router"], router: ["web"] };
        cockpitStub.files["/etc/machine-id"] = "ffeeddccbbaa99887766554433221100\n";
        cockpitStub.onSpawn(argv => {
            if (argv[0] == "networkctl")
                return '{"Interfaces":[{"Name":"br0","Kind":"bridge","NetDevFile":"/x"},{"Name":"virbr0","Kind":"bridge"}]}';
            if (argv[2]?.includes("realpath"))
                return argv.at(-1) == "/srv/iso" ? cockpitStub.fail({ exit_status: 1 }) : "/mnt/files\n";
            // the image of this one can be a link, which is not backed up
            if (argv.at(-1) == "/var/lib/machines" && argv.at(-2) != "db")
                return cockpitStub.fail({ exit_status: 1 });
            if (argv.at(-1) == "52:54:00:aa:00:01|52:54:00:aa:00:02")
                return "/etc/systemd/system/systemd-vmspawn@db.service.d/50-cockpit.conf:52:54:00:AA:00:02\n";
            return undefined;
        });
        assert.deepEqual(await readHost({ ...DETAILS, argv: [...DETAILS.argv, "--bind=/", "--bind=srv", "--bind=/srv/../etc"] }), {
            machineId: "ffeeddccbbaa99887766554433221100",
            hasOriginal: false,
            bridges: ["br0"],
            directories: new Map([["/srv/files", "/mnt/files"]]),
            before: new Map([["db", new Set(["db", "router", "web"])]]),
            macs: [{ name: "db", mac: "52:54:00:aa:00:02" }],
        });
        // without virtiofsd
        cockpitStub.onSpawn(argv => argv[2]?.includes("virtiofsd") ? cockpitStub.fail({ exit_status: 1 }) : undefined);
        assert.deepEqual((await readHost(DETAILS)).directories, new Map());
        after = {};
    });

    test("its settings are there before its disks, and go when those cannot be restored", async () => {
        const order = [];
        const plan = restoredConfig("web2", DETAILS, HOST, false);
        cockpitStub.onSpawn(argv => {
            if (argv[0] == "networkctl" && argv[1] == "list")
                return '{"Interfaces":[]}';
            if (argv[0] == "sh" && argv[2].includes("realpath"))
                return argv.at(-1) + "\n";
            if (argv[0] == "systemd-run") {
                order.push("restore");
                assert.deepEqual(argv.slice(-4), ["restore", "abc12345", "web2", "autostart"]);
                const dropin = cockpitStub.replaced["/etc/systemd/system/systemd-vmspawn@web2.service.d/50-cockpit.conf"] ?? "";
                assert.match(dropin, /raw:\/var\/lib\/cockpit-machined\/disks\/web2\/disk1.raw/);
                assert.match(dropin, /\nAfter=systemd-vmspawn@db.service\n/);
                assert.match(dropin, / -t 30 /);
                return cockpitStub.fail({ exit_status: 1, output: '{"code": "RESTORE_SPACE", "detail": ""}' });
            }
            if (argv[0] == "sh" && argv.includes("/var/lib/machines"))
                return cockpitStub.fail({ exit_status: 1 });
            if (argv[0] == "sh" && /rm -f "\$1\$2"/.test(argv[2]))
                order.push("forget");
            return undefined;
        });
        await assert.rejects(restoreBackup({ id: "abc12345" }, plan, "web2", true), /too little free space/);
        assert.deepEqual(order, ["forget", "restore", "forget"]);
        await assert.rejects(restoreBackup({ id: "abc12345" }, plan, "../x", false), /not a valid name/);
    });

    test("its directories are shared as those of any VM", async () => {
        cockpitStub.onSpawn(argv => argv[0] == "sh" && argv.includes("/var/lib/machines")
            ? cockpitStub.fail({ exit_status: 1 })
            : argv[2]?.includes("realpath") ? argv.at(-1) + "\n" : argv[0] == "systemd-run" ? "null" : undefined);
        await restoreBackup({ id: "abc12345" }, restoredConfig("web2", DETAILS, HOST, false), "web2", false);
        assert.deepEqual(cockpitStub.spawns.find(({ argv }) => argv[0] == "systemd-run").argv.slice(-3), ["restore", "abc12345", "web2"]);
        const dropin = cockpitStub.replaced["/etc/systemd/system/systemd-vmspawn@web2.service.d/50-cockpit.conf"];
        assert.match(dropin, /disk1\.raw .*--bind=\/srv\/files:\/mnt .*--bind-ro=\/srv\/iso:\/iso\n$/);
        assert.match(dropin, /\nRequiresMountsFor=\/srv\/files\n/);
    });
});
