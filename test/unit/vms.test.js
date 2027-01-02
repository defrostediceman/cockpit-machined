/* The engine of the page for virtual machines: what it writes into the unit
 * of a VM, what it reads from there, which control sockets it talks to and
 * what it deletes.  The shell scripts that it generates run for real, on
 * a temporary directory in the place of /etc, /run and /var.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import cockpit from 'cockpit';

import {
    canConfigureVms, cloudUserData, downloadWarning, getSpawnahConsoles, getVmSettings, listVlanBridges, listVmBridges, parseVmBridge, parseVmVlan, vmNetworkFileContent, hashPassword, vmAddFirstLogin, vmConfigureAhead, findVmTap, getVmDiskFiles, getVmLinks, imageClone, imageRemove,
    imageSetReadOnly, initConnection, listMachines, machineStart, machineTerminate, ownsControlSocket,
    parseSystemdVersion, parseVmConfig, quoteArg, setAutostart, siphash24, startFailure, vmAddDisk,
    shareArg, validMountPoint, vmAddShare, vmCommandLine, vmAddUsb, vmConfigure, vmControlAddress, vmCreateDisk, vmDefaultMac, vmDropin, vmImageInstall, vmInsertCd, vmPause, vmRemoveDisk, vmRestartPending, vmTapName,
} from '../../src/machinedApi/engine.ts';
import { freeCardId, normalizeMac, parseCards, randomMac, validMac } from '../../src/machinedApi/vmcards.ts';

const stub = globalThis.cockpitStub;

/* What was given to a command on its standard input, by its argv */
const stdin = new Map();
const spawn = cockpit.spawn;
cockpit.spawn = (argv, options) => {
    const promise = spawn(argv, options);
    promise.input = data => { stdin.set(argv, data); return promise };
    return promise;
};

/* D-Bus is not in the stand-in for Cockpit.  Every call comes here: a test
 * says what the bus answers, and sees what was asked of it.
 */
let busCalls = [];
let onBusCall = () => undefined;
cockpit.dbus = (service, options) => ({
    options,
    call: async (objectPath, iface, method, args) => {
        const call = { bus: options.bus, objectPath, iface, method, args };
        busCalls.push(call);
        const reply = onBusCall(call);
        if (reply instanceof Error)
            throw reply;
        if (reply === undefined)
            throw new Error(`no answer for ${iface}.${method}`);
        return reply;
    },
    subscribe: () => ({ remove: () => {} }),
});

const UNIT = "systemd-vmspawn@web.service";
const DROPIN_DIR = `/etc/systemd/system/${UNIT}.d`;
const DROPIN = DROPIN_DIR + "/50-cockpit.conf";
const KEYS = DROPIN_DIR + "/cockpit-authorized-keys";
const DISKS = "/var/lib/cockpit-machined/disks/web";
const KEYS_OPTION = "--firmware-features=secure-boot,enrolled-keys";
/* What the unit of systemd runs */
const TEMPLATE = ["systemd-vmspawn", "--quiet", "--register=yes", "--keep-unit", "--network-tap", "--machine=web"];

const machine = (extra = {}) => ({
    connectionName: "system",
    id: "web",
    name: "web",
    state: "shut off",
    running: null,
    image: { objectPath: "/image/web", type: "raw", fsPath: "/var/lib/machines/web.raw", readOnly: false, created: 1, modified: 1, usage: 1, capacity: 1 },
    ...extra,
});

const running = (extra = {}) => ({
    objectPath: "/machine/web",
    class: "vm",
    service: "systemd-vmspawn",
    unit: UNIT,
    leader: 4242,
    uid: 0,
    rootDirectory: "",
    started: 1,
    addresses: [],
    osRelease: {},
    memoryCurrent: null,
    cpuUsage: null,
    vcpus: 1,
    memoryTotal: null,
    consoles: { vnc: "/run/cockpit-vm-web/vnc", serial: "/run/cockpit-vm-web/serial" },
    control: true,
    ...extra,
});

/* The unit of a VM, as systemd would answer about it */
let unitArgv = TEMPLATE;
const unitBus = call => {
    if (call.method == "LoadUnit")
        return ["/unit/" + call.args[0]];
    if (call.method == "Get" && call.args[1] == "ExecStart")
        return [{ v: [["systemd-vmspawn", unitArgv, false, 0, 0, 0, 0, 0, 0, 0]] }];
    if (call.method == "RemoveImage" || call.method == "CloneImage" || call.method == "MarkImageReadOnly")
        return [];
    return undefined;
};

let tmp;

/* Run the shell scripts of the engine, with the temporary directory in the
 * place of the root directory and a systemctl that does nothing.
 */
function runScripts() {
    stub.onSpawn(argv => {
        if (argv[0] != "sh")
            return undefined;
        const args = argv.slice(1).map((arg, index) => index > 2 && /^\/(etc|run|var)\//.test(arg) ? tmp + arg : arg);
        const result = spawnSync("sh", args, {
            encoding: "utf8", input: stdin.get(argv) ?? "", env: { PATH: `${tmp}/bin:${process.env.PATH}` }
        });
        if (result.status != 0)
            return stub.fail({ exit_status: result.status, message: result.stderr.trim() });
        return result.stdout.replaceAll(tmp, "");
    });
}

const write = (file, content = "") => {
    fs.mkdirSync(path.dirname(tmp + file), { recursive: true });
    fs.writeFileSync(tmp + file, content);
};
const exists = file => fs.existsSync(tmp + file);
const scripts = () => stub.spawns.filter(s => s.argv[0] == "sh");

beforeEach(() => {
    stub.reset();
    busCalls = [];
    onBusCall = unitBus;
    unitArgv = TEMPLATE;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-vms-"));
    fs.mkdirSync(`${tmp}/bin`);
    fs.writeFileSync(`${tmp}/bin/systemctl`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(`${tmp}/bin/networkctl`, `#!/bin/sh\necho "$@" >> ${tmp}/networkctl.log\n`, { mode: 0o755 });
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/*
 * What goes into the unit
 */

describe("the command line in the unit", () => {
    test("arguments are quoted as systemd reads them", () => {
        assert.equal(quoteArg("--machine=web"), "--machine=web");
        assert.equal(quoteArg("--extra-drive=raw:/srv/my disk.raw"), '"--extra-drive=raw:/srv/my disk.raw"');
        assert.equal(quoteArg('a"b\\c'), '"a\\"b\\\\c"');
        assert.equal(quoteArg("100%"), '"100%%"');
        assert.equal(quoteArg("$HOME/x"), '"$$HOME/x"');
        assert.equal(quoteArg(""), '""');
    });

    test("a line break or another control character cannot be written", () => {
        for (const arg of ["x\nExecStart=sh -c 'sh p'\n.iso", "a\rb", "a\tb", "a\0b", "a\x7fb"])
            assert.throws(() => quoteArg(arg), /control character/);
    });

    test("a change keeps what it does not know about", () => {
        const current = [...TEMPLATE, "--cpus=1", "--ram=2G", "--bind=/srv", "--console=gui"];
        assert.deepEqual(vmCommandLine(current, { cpus: 4, memory: 1536 }, KEYS),
                         ["systemd-vmspawn", "--quiet", "--register=yes", "--keep-unit", "--network-tap", "--machine=web",
                             "--bind=/srv", "--console=headless", "--notify-ready=no", "--cpus=4", "--ram=1536M"]);
    });

    test("disks are added with the format that they have, and removed by their option", () => {
        const added = vmCommandLine(TEMPLATE, { addDisk: { path: "/srv/images/data.img", format: "qcow2" } }, KEYS);
        assert.equal(added.at(-1), "--extra-drive=qcow2:/srv/images/data.img");
        const more = vmCommandLine(added, { addDisk: { path: "/dev/vg0/data", format: "raw" } }, KEYS);
        assert.deepEqual(more.filter(a => a.startsWith("--extra-drive=")),
                         ["--extra-drive=qcow2:/srv/images/data.img", "--extra-drive=raw:/dev/vg0/data"]);
        const removed = vmCommandLine(more, { removeArg: "--extra-drive=qcow2:/srv/images/data.img" }, KEYS);
        assert.deepEqual(removed.filter(a => a.startsWith("--extra-drive=")), ["--extra-drive=raw:/dev/vg0/data"]);
    });

    test("the CD, the size, the keys and the network", () => {
        const argv = vmCommandLine(TEMPLATE, { cdrom: "/srv/install.iso", diskSize: 20480, sshKeys: "ssh-ed25519 AAAA", network: "user" }, KEYS);
        assert.ok(argv.includes("--extra-drive=raw:scsi-cd:/srv/install.iso"));
        assert.ok(argv.includes("--grow-image=20480M"));
        assert.ok(argv.includes("--load-credential=ssh.authorized_keys.root:" + KEYS));
        assert.ok(argv.includes("--network-user-mode"));
        assert.ok(!argv.includes("--network-tap"));

        const ejected = vmCommandLine(argv, { cdrom: null, network: "none" }, KEYS);
        assert.ok(!ejected.some(a => a.includes("scsi-cd")));
        assert.ok(!ejected.includes("--network-user-mode") && !ejected.includes("--network-tap"));
        // what was not asked for stays as it is
        assert.ok(ejected.includes("--grow-image=20480M"));
        assert.ok(vmCommandLine(ejected, { network: "tap" }, KEYS).includes("--network-tap"));
        assert.ok(vmCommandLine(["systemd-vmspawn", "-n"], { network: "none" }, KEYS).every(a => a != "-n"));
    });

    test("the drop-in replaces the command line", () => {
        const text = vmDropin("web", [...TEMPLATE, "--extra-drive=raw:/srv/my disk.raw"]);
        const lines = text.split("\n");
        assert.equal(lines[0], "# Written by Cockpit");
        assert.equal(lines[1], "[Service]");
        assert.ok(lines.includes("RuntimeDirectory=cockpit-vm-web"));
        assert.deepEqual(lines.slice(-3), [
            "ExecStart=",
            'ExecStart=systemd-vmspawn --quiet --register=yes --keep-unit --network-tap --machine=web "--extra-drive=raw:/srv/my disk.raw"',
            "",
        ]);
        assert.deepEqual(lines.filter(l => l.startsWith("DeviceAllow=")), ["DeviceAllow=/dev/fuse rw"]);
        assert.ok(text.endsWith("\n"));
    });

    test("the unit is allowed to open the block devices among the disks", () => {
        const text = vmDropin("web", [...TEMPLATE,
            "--extra-drive=raw:/dev/vg0/data", "--extra-drive=raw:/srv/a.raw", "--extra-drive=raw:scsi-cd:/dev/sr0",
            "--extra-drive=raw:/dev/vg0/data", "--extra-drive=raw:/dev/mapper/a $b"]);
        assert.deepEqual(text.split("\n").filter(l => l.startsWith("DeviceAllow=")),
                         ["DeviceAllow=/dev/fuse rw", "DeviceAllow=/dev/sr0 rw", "DeviceAllow=/dev/vg0/data rw", 'DeviceAllow="/dev/mapper/a $b" rw']);
        // and it comes before the command line that needs it
        assert.ok(text.indexOf("DeviceAllow=") < text.indexOf("ExecStart="));
    });

    test("a line break in a path never reaches the drop-in", () => {
        assert.throws(() => vmDropin("web", [...TEMPLATE, "--extra-drive=raw:/srv/x\nExecStart=/bin/sh\n.raw"]), /control character/);
        assert.throws(() => vmDropin("web", [...TEMPLATE, "--extra-drive=raw:/dev/x\nDeviceAllow=block-* rw"]), /control character/);
    });

    test("the command line of a unit is read back", () => {
        const config = parseVmConfig([...TEMPLATE, "--cpus=4", "--ram=1536M", "--console=headless",
            "--extra-drive=raw:scsi-cd:/srv/install.iso", "--extra-drive=qcow2:/srv/a.img", "--extra-drive=/srv/b.raw",
            "--extra-drive=virtio-scsi:qcow2:/srv/c.qcow2"]);
        assert.equal(config.vcpus, 4);
        assert.equal(config.memoryTotal, 1536 * 1024 ** 2);
        assert.equal(config.consoles, true);
        assert.equal(config.cdrom, "/srv/install.iso");
        assert.deepEqual(config.disks.map(d => [d.path, d.format]),
                         [["/srv/a.img", "qcow2"], ["/srv/b.raw", "raw"], ["/srv/c.qcow2", "qcow2"]]);
        assert.equal(config.disks[0].arg, "--extra-drive=qcow2:/srv/a.img");
        assert.equal(config.network, "tap");

        // the defaults of systemd-vmspawn
        const plain = parseVmConfig(["systemd-vmspawn", "--machine=web"]);
        assert.deepEqual([plain.vcpus, plain.memoryTotal, plain.consoles, plain.cdrom, plain.disks, plain.network],
                         [1, 2 * 1024 ** 3, false, null, [], "none"]);
        assert.equal(parseVmConfig(["systemd-vmspawn", "-n"]).network, "tap");
        assert.equal(parseVmConfig(["systemd-vmspawn", "--network-user-mode"]).network, "user");
    });
});

describe("configuring a VM", () => {
    test("writes the drop-in for the unit and loads it", async () => {
        await vmConfigure("web", { cpus: 2, memory: 2048, sshKeys: "ssh-ed25519 AAAA" });
        assert.equal(stub.replaced[KEYS], "ssh-ed25519 AAAA\n");
        assert.match(stub.replaced[DROPIN], /\nExecStart=\nExecStart=systemd-vmspawn .* --cpus=2 --ram=2048M /);
        assert.deepEqual(stub.spawns.map(s => s.argv), [["mkdir", "-p", DROPIN_DIR], ["systemctl", "daemon-reload"]]);
        assert.ok(stub.spawns.every(s => s.options.superuser == "require"));
    });

    test("a path with a line break is refused before anything is written", async () => {
        const bad = "/srv/x\nExecStart=sh -c 'sh p'\n.iso";
        await assert.rejects(vmConfigure("web", { cdrom: bad }), /control character/);
        await assert.rejects(vmConfigure("web", { addDisk: { path: bad, format: "raw" } }), /control character/);
        await assert.rejects(vmCreateDisk("web", 1024, bad), /control character/);
        await assert.rejects(vmAddDisk("web", { path: bad }), /control character/);
        // one that the unit has already is not written back either
        unitArgv = [...TEMPLATE, "--extra-drive=raw:" + bad];
        await assert.rejects(vmConfigure("web", { cpus: 2 }), /control character/);
        assert.deepEqual(stub.spawns, []);
        assert.deepEqual(stub.replaced, {});
    });

    test("a disk that is too large leaves no file that is in the way of the next try", async () => {
        runScripts();
        const size = 999999999999;
        await assert.rejects(vmCreateDisk("web", size, "/var/lib/a.iso"), /truncate/);
        assert.equal(exists("/var/lib/machines/web.raw"), false);
        await assert.rejects(vmAddDisk("web", { size }), /truncate/);
        assert.deepEqual(fs.readdirSync(tmp + "/var/lib/cockpit-machined/disks/web"), []);

        await vmCreateDisk("web", 1, "/var/lib/a.iso");
        assert.equal(fs.statSync(tmp + "/var/lib/machines/web.raw").size, 1024 * 1024);
        // and one that is there is not touched
        await assert.rejects(vmCreateDisk("web", 2, "/var/lib/a.iso"));
        assert.equal(fs.statSync(tmp + "/var/lib/machines/web.raw").size, 1024 * 1024);
    });

    test("a name that does not fit into a unit is refused", async () => {
        for (const name of ["my vm", "a%b", "x\ny", "../x", ""])
            await assert.rejects(vmConfigure(name, { cpus: 2 }), /cannot be configured here/);
        assert.deepEqual(stub.spawns, []);
    });

    test("a new VM does not start from what an earlier one of its name left behind", async () => {
        runScripts();
        write(DROPIN, "old\n");
        write(KEYS, "old keys\n");
        await vmConfigure("web", { cpus: 2 }, true);
        // gone before the unit is asked for its command line
        assert.equal(stub.calls[0].argv[0], "sh");
        assert.equal(exists(DROPIN), false);
        assert.equal(exists(KEYS), false);
        assert.equal(exists(DROPIN_DIR), false);
        assert.equal(busCalls[0].method, "LoadUnit");
        assert.match(stub.replaced[DROPIN], /--cpus=2/);
        assert.equal(KEYS in stub.replaced, false);
    });

    test("an existing VM keeps its files when it is changed", async () => {
        runScripts();
        write(KEYS, "keys\n");
        await vmConfigure("web", { cpus: 2 });
        assert.equal(exists(KEYS), true);
        assert.deepEqual(scripts(), []);
    });
});

describe("a VM whose image is still to come", () => {
    test("gets its settings before the download, and loses them when no image came", async () => {
        runScripts();
        fs.mkdirSync(tmp + "/var/lib/machines", { recursive: true });
        const takeBack = await vmConfigureAhead("web", { cpus: 2 });
        assert.match(stub.replaced[DROPIN], /--cpus=2/);
        write(DROPIN, stub.replaced[DROPIN]);
        await takeBack(false);
        assert.equal(exists(DROPIN), false);
    });

    test("an image that came keeps them", async () => {
        runScripts();
        const takeBack = await vmConfigureAhead("web", { cpus: 2 });
        write(DROPIN, stub.replaced[DROPIN]);
        // importd finished, or somebody else took the name meanwhile
        write("/var/lib/machines/web.raw");
        await takeBack(false);
        assert.equal(exists(DROPIN), true);
        assert.equal(busCalls.some(c => c.method == "RemoveImage"), false);
    });

    test("a cancel that came too late: the image that came goes with its settings", async () => {
        runScripts();
        const takeBack = await vmConfigureAhead("web", { cpus: 2 });
        write(DROPIN, stub.replaced[DROPIN]);
        write("/var/lib/machines/web.raw");
        onBusCall = (call) => {
            if (call.method == "RemoveImage")
                fs.rmSync(tmp + "/var/lib/machines/web.raw");
            return unitBus(call);
        };
        await takeBack(true);
        assert.deepEqual(busCalls.filter(c => c.method == "RemoveImage").map(c => c.args), [["web"]]);
        assert.equal(exists(DROPIN), false);
    });

    test("a name with an image is refused before anything is written", async () => {
        runScripts();
        for (const image of ["/var/lib/machines/web.raw", "/var/lib/machines/web/x", "/var/lib/machines/.#webf00"]) {
            fs.rmSync(tmp + "/var/lib/machines", { recursive: true, force: true });
            write(image);
            stub.calls.length = 0;
            await assert.rejects(vmConfigureAhead("web", { cpus: 2 }), /VM web already exists/);
            assert.deepEqual(stub.replaced, {});
            assert.equal(stub.calls.length, 1);
        }
    });
});

/*
 * Disks
 */

/*
 * The first user of a VM from a cloud image
 */

describe("first user", () => {
    const HASH = "$6$salt$abc/def.";

    test("the user-data makes a user who may become root, or sets the password of root", () => {
        assert.equal(cloudUserData("anna", HASH, ["ssh-ed25519 AAAA anna@desk"]),
                     '#cloud-config\nusers:\n  - name: "anna"\n    lock_passwd: false\n    hashed_passwd: "$6$salt$abc/def."\n' +
                     '    sudo: "ALL=(ALL) ALL"\n    doas: ["permit persist anna as root"]\n    ssh_authorized_keys:\n      - "ssh-ed25519 AAAA anna@desk"\n');
        assert.equal(cloudUserData("root", HASH),
                     '#cloud-config\ndisable_root: false\nusers:\n  - name: "root"\n    lock_passwd: false\n    hashed_passwd: "$6$salt$abc/def."\n');
    });

    test("a name that cloud-init would read otherwise is refused", () => {
        for (const bad of ["Anna", "an na", "-x", "a:b", "x\n- name: evil", "", "a".repeat(33)])
            assert.throws(() => cloudUserData(bad, HASH), /not a valid user name/);
    });

    test("the password goes to openssl on its input, and not one with a line break", async () => {
        stub.onSpawn(argv => argv[0] == "openssl" ? HASH + "\n" : undefined);
        assert.equal(await hashPassword("secret pw"), HASH);
        const call = stub.spawns.find(s => s.argv[0] == "openssl");
        assert.deepEqual(call.argv, ["openssl", "passwd", "-6", "-stdin"]);
        assert.equal(stdin.get(call.argv), "secret pw\n");
        assert.ok(!call.options.superuser);
        await assert.rejects(hashPassword("a\nb"), /line break/);
        await assert.rejects(hashPassword(""), /empty/);
        stub.onSpawn(argv => argv[0] == "openssl" ? "nonsense\n" : undefined);
        await assert.rejects(hashPassword("x"), /could not be hashed/);
    });

    test("the seed is a disk of the VM that only root may read, once", async () => {
        runScripts();
        // mkfs.vfat and the mount stand in for what they make: the files in the image
        fs.writeFileSync(`${tmp}/bin/mkfs.vfat`, '#!/bin/sh\nwhile [ "$1" != -C ]; do shift; done\n: > "$2"\n', { mode: 0o755 });
        fs.writeFileSync(`${tmp}/bin/unshare`, '#!/bin/sh\ncat "$8/meta-data" "$8/user-data" > "$6"\n', { mode: 0o755 });
        await vmAddFirstLogin("web", "anna", HASH);
        const seed = DISKS + "/cloud-init-seed.img";
        const content = fs.readFileSync(tmp + seed, "utf8");
        assert.match(content, /^instance-id: cockpit-web-\d+\nlocal-hostname: "web"\n#cloud-config\n/);
        assert.match(content, /hashed_passwd: "\$6\$salt\$abc\/def\."/);
        assert.equal(fs.statSync(tmp + seed).mode & 0o777, 0o600);
        assert.match(stub.replaced[DROPIN], new RegExp(` --extra-drive=raw:${seed}\n`));

        // again: a new seed, and no second disk
        unitArgv = [...TEMPLATE, "--extra-drive=raw:" + seed];
        stub.replaced = {};
        await vmAddFirstLogin("web", "root", HASH);
        assert.match(fs.readFileSync(tmp + seed, "utf8"), /name: "root"/);
        assert.deepEqual(stub.replaced, {});
    });

    test("a seed that could not be made or added leaves nothing behind", async () => {
        runScripts();
        fs.writeFileSync(`${tmp}/bin/mkfs.vfat`, '#!/bin/sh\nwhile [ "$1" != -C ]; do shift; done\necho hash > "$2"\n', { mode: 0o755 });
        fs.writeFileSync(`${tmp}/bin/unshare`, '#!/bin/sh\necho "no loop devices" >&2\nexit 1\n', { mode: 0o755 });
        await assert.rejects(vmAddFirstLogin("web", "anna", HASH), /no loop devices/);
        const dir = tmp + DISKS;
        assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
        assert.deepEqual(stub.replaced, {});
    });
});

describe("disks", () => {
    test("a qcow2 image is one by its content, whatever it is called", async () => {
        runScripts();
        write("/var/images/data.img", Buffer.concat([Buffer.from([0x51, 0x46, 0x49, 0xfb]), Buffer.alloc(60)]));
        write("/var/images/raw.qcow2", Buffer.alloc(64));

        await vmAddDisk("web", { path: "/var/images/data.img" });
        assert.match(stub.replaced[DROPIN], / --extra-drive=qcow2:\/var\/images\/data\.img\n/);
        await vmAddDisk("web", { path: "/var/images/raw.qcow2" });
        assert.match(stub.replaced[DROPIN], / --extra-drive=raw:\/var\/images\/raw\.qcow2\n/);
    });

    test("what is not there, has a colon or is there already is refused", async () => {
        runScripts();
        write("/var/images/a.raw");
        await assert.rejects(vmAddDisk("web", { path: "/var/images/nope.raw" }), /is not a file or block device/);
        await assert.rejects(vmAddDisk("web", { path: "/var/images/a:b.raw" }), /without colons/);
        await assert.rejects(vmAddDisk("web", { path: "images/a.raw" }), /absolute path/);
        unitArgv = [...TEMPLATE, "--extra-drive=raw:/var/images/a.raw"];
        await assert.rejects(vmAddDisk("web", { path: "/var/images/a.raw" }), /already a disk/);
        assert.deepEqual(stub.replaced, {});
    });

    test("a new disk gets the next free name", async () => {
        runScripts();
        write(DISKS + "/disk1.raw");
        await vmAddDisk("web", { size: 10 });
        assert.equal(fs.statSync(tmp + DISKS + "/disk2.raw").size, 10 * 1024 ** 2);
        assert.match(stub.replaced[DROPIN], new RegExp(` --extra-drive=raw:${DISKS}/disk2\\.raw\\n`));
    });

    test("a new disk does not stay when the VM did not get it", async () => {
        runScripts();
        stub.onSpawn(argv => argv[0] == "mkdir" ? stub.fail({ exit_status: 1, message: "read-only file system" }) : undefined);
        await assert.rejects(vmAddDisk("web", { size: 10 }), /read-only file system/);
        assert.equal(exists(DISKS + "/disk1.raw"), false);
        assert.equal(exists(DISKS), false);
    });

    test("the disks in the directory of a VM are listed, with who else uses them", async () => {
        runScripts();
        write(DISKS + "/disk1.raw", "12345");
        write(DISKS + "/disk2.raw", "1");
        write(DISKS + "/kept earlier.raw", "");
        fs.mkdirSync(tmp + DISKS + "/dir");
        fs.symlinkSync("/etc/passwd", tmp + DISKS + "/link.raw");
        // its own unit does not count, the one of another VM does
        write(DROPIN, vmDropin("web", [...TEMPLATE, `--extra-drive=raw:${tmp}${DISKS}/disk1.raw`]));
        write("/etc/systemd/system/systemd-vmspawn@other.service.d/50-cockpit.conf",
              vmDropin("other", [...TEMPLATE, `--extra-drive=raw:${tmp}${DISKS}/disk2.raw`]));

        assert.deepEqual(await getVmDiskFiles("web"), [
            { path: DISKS + "/disk1.raw", size: 5, inUse: false },
            { path: DISKS + "/disk2.raw", size: 1, inUse: true },
            { path: DISKS + "/kept earlier.raw", size: 0, inUse: false },
        ]);
        assert.equal(stub.spawns[0].options.superuser, "require");
    });

    test("an image that machined may not remove is removed here, when its VM does not run", async () => {
        runScripts();
        write("/var/lib/machines/web.raw", "disk");
        write("/var/lib/machines/web.raw.efinvramstate", "efi");
        const denied = Object.assign(new Error("Permission denied"), { name: "org.freedesktop.DBus.Error.AccessDenied" });
        let running = false;
        stub.onSpawn(argv => argv[0] == "machinectl" ? (running ? "Name=web" : stub.fail({ exit_status: 1 })) : undefined);
        onBusCall = call => call.method == "RemoveImage" ? denied : unitBus(call);

        running = true;
        await assert.rejects(imageRemove(machine()), /Permission denied/);
        assert.equal(exists("/var/lib/machines/web.raw"), true);

        running = false;
        await imageRemove(machine());
        assert.equal(exists("/var/lib/machines/web.raw"), false);
        assert.equal(exists("/var/lib/machines/web.raw.efinvramstate"), false);
    });

    test("a VM without such a directory has no disks there", async () => {
        runScripts();
        assert.deepEqual(await getVmDiskFiles("web"), []);
    });

    test("a disk is deleted with its VM only when that is asked for", async () => {
        runScripts();
        write(DISKS + "/disk1.raw");
        write(DISKS + "/disk2.raw");
        write(DROPIN, "old\n");
        write(KEYS, "old keys\n");

        await imageRemove(machine(), [DISKS + "/disk1.raw"]);

        assert.deepEqual(busCalls.map(c => [c.method, c.args]), [["RemoveImage", ["web"]]]);
        assert.equal(exists(DISKS + "/disk1.raw"), false);
        assert.equal(exists(DISKS + "/disk2.raw"), true);
        assert.equal(exists(DROPIN_DIR), false);
        // never the directory as a whole
        assert.ok(stub.spawns.every(s => !(s.argv[0] == "rm" && s.argv.includes(DISKS))));
        assert.ok(scripts().every(s => !/rm -r/.test(s.argv[2])));
    });

    test("the directory of the disks goes once it is empty", async () => {
        runScripts();
        write(DISKS + "/disk1.raw");
        await imageRemove(machine(), [DISKS + "/disk1.raw"]);
        assert.equal(exists(DISKS), false);
    });

    test("a disk that another unit uses is never deleted", async () => {
        runScripts();
        write(DISKS + "/disk1.raw");
        write("/run/systemd/system/other.service", `[Service]\nExecStart=qemu -drive file=${tmp}${DISKS}/disk1.raw\n`);

        assert.deepEqual(await imageRemove(machine(), [DISKS + "/disk1.raw"]), [DISKS + "/disk1.raw"]);
        assert.equal(exists(DISKS + "/disk1.raw"), true);

        // also when it is taken away from the VM with its file
        const disk = { arg: `--extra-drive=raw:${DISKS}/disk1.raw`, path: DISKS + "/disk1.raw", format: "raw" };
        await assert.rejects(vmRemoveDisk("web", disk, true), /Another unit may use it/);
        assert.equal(exists(DISKS + "/disk1.raw"), true);
    });

    test("another path to the same file is a use of it too", async () => {
        runScripts();
        write(DISKS + "/disk1.raw", "in use");
        write(DISKS + "/disk2.raw", "too");
        write(DISKS + "/disk3.raw", "free");
        fs.mkdirSync(tmp + "/var/data", { recursive: true });
        fs.symlinkSync(tmp + DISKS + "/disk1.raw", tmp + "/var/data/shared.raw");
        write("/etc/systemd/system/systemd-vmspawn@other.service.d/50-cockpit.conf",
              vmDropin("other", [...TEMPLATE, `--extra-drive=raw:${tmp}/var/data/shared.raw`,
                  `--extra-drive=raw:${tmp}${DISKS}/../web/./disk2.raw`]));

        assert.deepEqual((await getVmDiskFiles("web")).map(d => [d.path, d.inUse]), [
            [DISKS + "/disk1.raw", true],
            [DISKS + "/disk2.raw", true],
            [DISKS + "/disk3.raw", false],
        ]);
        await imageRemove(machine(), [DISKS + "/disk1.raw", DISKS + "/disk2.raw", DISKS + "/disk3.raw"]);
        assert.equal(fs.readFileSync(tmp + "/var/data/shared.raw", "utf8"), "in use");
        assert.ok(exists(DISKS + "/disk2.raw"));
        // one that nobody else uses still goes
        assert.ok(!exists(DISKS + "/disk3.raw"));
    });

    test("a disk stays when it cannot be told whether others use it", async (t) => {
        if (process.getuid() == 0)
            return t.skip("root reads every file");
        runScripts();
        write(DISKS + "/disk1.raw");
        write("/etc/systemd/system/secret.service", "[Service]\nExecStart=/bin/true\n");
        fs.chmodSync(tmp + "/etc/systemd/system/secret.service", 0);
        assert.deepEqual((await getVmDiskFiles("web")).map(d => d.inUse), [true]);
        await imageRemove(machine(), [DISKS + "/disk1.raw"]);
        assert.ok(exists(DISKS + "/disk1.raw"));
    });

    test("a use that comes up after the disks were listed keeps the disk", async () => {
        runScripts();
        write(DISKS + "/disk1.raw");
        const shown = await getVmDiskFiles("web");
        assert.deepEqual(shown.map(d => d.inUse), [false]);
        fs.mkdirSync(tmp + "/srv", { recursive: true });
        fs.symlinkSync(tmp + DISKS + "/disk1.raw", tmp + "/srv/alias.raw");
        write("/run/systemd/system/later.service", `[Service]\nExecStart=qemu -drive file=${tmp}/srv/alias.raw,format=raw\n`);
        await imageRemove(machine(), shown.map(d => d.path));
        assert.ok(exists(DISKS + "/disk1.raw"));
    });

    test("a new disk is kept while the unit may still name it", async () => {
        runScripts();
        stub.onSpawn(argv => argv[0] == "systemctl" && argv[1] == "daemon-reload"
            ? stub.fail({ exit_status: 1, message: "reload failed" })
            : undefined);
        await assert.rejects(vmAddDisk("web", { size: 10 }), /reload failed/);
        // what was there before is back, and the file stays
        assert.equal(stub.files[DROPIN] ?? null, null);
        assert.ok(exists(DISKS + "/disk1.raw"));
    });

    test("a new disk goes when the unit is back to what it was", async () => {
        runScripts();
        stub.files[DROPIN] = "before\n";
        let reloads = 0;
        stub.onSpawn(argv => argv[0] == "systemctl" && argv[1] == "daemon-reload" && ++reloads == 1
            ? stub.fail({ exit_status: 1, message: "reload failed" })
            : undefined);
        await assert.rejects(vmAddDisk("web", { size: 10 }), /reload failed/);
        assert.equal(stub.files[DROPIN], "before\n");
        assert.equal(reloads, 2);
        assert.ok(!exists(DISKS + "/disk1.raw"));
    });

    test("only files right in the directory of the VM can be deleted with it", async () => {
        runScripts();
        write("/var/lib/cockpit-machined/disks/other/disk1.raw");
        for (const file of ["/var/lib/cockpit-machined/disks/other/disk1.raw", DISKS + "/../other/disk1.raw", DISKS + "/sub/disk.raw",
            DISKS + "/..", DISKS + "/", "/etc/passwd", DISKS + "/a\nb"])
            await assert.rejects(imageRemove(machine(), [file]), /Only disks in the directory/);
        // refused before anything is removed
        assert.deepEqual(busCalls, []);
        assert.deepEqual(stub.spawns, []);
        await assert.rejects(imageRemove(machine({ connectionName: "session" }), [DISKS + "/disk1.raw"]), /Only disks/);
    });

    test("deleting a VM leaves machines.target alone", async () => {
        await imageRemove(machine());
        const systemctl = stub.spawns.filter(s => s.argv[0] == "systemctl").map(s => s.argv);
        assert.deepEqual(systemctl, [["systemctl", "disable", "--quiet", UNIT]]);
        assert.ok(stub.spawns.every(s => !s.argv.join(" ").includes("machines.target")));
        assert.deepEqual(stub.spawns.at(-1).argv, ["rm", "-rf", "/var/lib/machines/web.raw.tpmstate"]);
    });
});

describe("start at boot", () => {
    test("machines.target is enabled with a machine, and never disabled", async () => {
        await setAutostart(machine(), "vmspawn", true);
        await setAutostart(machine(), "vmspawn", false);
        await setAutostart(machine({ connectionName: "session" }), "nspawn", false);
        assert.deepEqual(stub.spawns.map(s => s.argv), [
            ["systemctl", "enable", "machines.target", UNIT],
            ["systemctl", "disable", "--quiet", UNIT],
            ["systemctl", "--user", "disable", "--quiet", "systemd-nspawn@web.service"],
        ]);
    });
});

/*
 * Containers have a page of their own
 */

describe("what the page for containers manages", () => {
    const tree = machine({ image: { ...machine().image, type: "directory", fsPath: "/var/lib/machines/web" } });
    const container = machine({ running: running({ class: "container", service: "systemd-nspawn" }) });

    test("is not deleted, cloned or changed here", async () => {
        for (const ct of [tree, container]) {
            await assert.rejects(imageRemove(ct), /not a VM/);
            await assert.rejects(imageClone(ct, "copy"), /not a VM/);
            await assert.rejects(imageSetReadOnly(ct, true), /not a VM/);
        }
        assert.deepEqual(busCalls, []);
        assert.deepEqual(stub.spawns, []);
    });
});

describe("directories that a VM shares with the host", () => {
    const share = (source, target, readOnly = false) => ({ source, target, readOnly });
    // where a path leads, for the script that asks
    let links;
    beforeEach(() => {
        links = {};
        stub.onSpawn(argv => argv[0] == "sh" && /realpath/.test(argv[2]) ? (links[argv[4]] ?? argv[4]) + "\n" : undefined);
    });

    test("are written without links, which systemd would not take for a read-only path", async () => {
        links = { "/srv/../data": "/data", "/srv/state": "/var/lib" };
        await vmAddShare(machine(), share("/srv/../data", "/d", true));
        assert.match(stub.replaced[DROPIN], /ReadOnlyPaths=\/data\n/);
        await assert.rejects(vmAddShare(machine(), share("/srv/state", "/s", true)), /\/var\/lib cannot be shared read-only/);
    });

    test("are read back as they were written, whatever is in the path", () => {
        const shares = [share("/srv/media", "/media"), share("/srv/a:b \\c", "/mnt/a:b", true)];
        assert.deepEqual(shares.map(shareArg), ["--bind=/srv/media:/media", "--bind-ro=/srv/a\\:b \\\\c:/mnt/a:b"]);
        assert.deepEqual(parseVmConfig([...TEMPLATE, ...shares.map(shareArg)]).shares, shares.map(s => ({ arg: shareArg(s), ...s })));
        // the same path in the guest
        assert.deepEqual(parseVmConfig(["systemd-vmspawn", "--bind=/srv"]).shares, [{ arg: "--bind=/srv", ...share("/srv", "/srv") }]);
        assert.deepEqual(parseVmConfig(TEMPLATE).shares, []);
    });

    test("have to be mounted on the host before the VM starts", () => {
        const text = vmDropin("web", [...TEMPLATE, "--bind=/srv/my media:/media", "--bind-ro=/srv/100%:/b"]);
        assert.ok(text.startsWith('# Written by Cockpit\n[Unit]\nRequiresMountsFor="/srv/my media"\nRequiresMountsFor="/srv/100%%"\n[Service]\n'), text);
    });

    test("that are read-only are so for the VM as a whole, not only in the guest", () => {
        const paths = argv => vmDropin("web", argv).split("\n")
                .filter(line => /^Read.*Paths=/.test(line));
        assert.deepEqual(paths([...TEMPLATE, "--bind=/srv/a:/a", "--extra-drive=raw:/srv/b/disk.raw", "--bind-ro=/srv/b:/b"]),
                         ["ReadOnlyPaths=/srv/b", "ReadWritePaths=/srv/a", "ReadWritePaths=/srv/b/disk.raw"]);
        assert.ok(vmDropin("web", [...TEMPLATE, "--bind-ro=/srv/b:/b"]).split("\n")
                .includes("MountFlags=private"));
        // an option of somebody else that would keep the VM from starting
        assert.deepEqual(paths([...TEMPLATE, "--bind-ro=/:/host"]), []);
        assert.deepEqual(paths([...TEMPLATE, "--bind=/srv/a:/a"]), []);
    });

    test("are added and removed by their option", async () => {
        unitArgv = [...TEMPLATE, "--bind=/srv/a:/a"];
        await vmAddShare(machine(), share("/srv/b", "/b", true));
        assert.match(stub.replaced[DROPIN], /ExecStart=systemd-vmspawn .* --bind=\/srv\/a:\/a .*--bind-ro=\/srv\/b:\/b\n/);
        await vmConfigure("web", { removeArg: "--bind=/srv/a:/a" });
        assert.doesNotMatch(stub.replaced[DROPIN], /bind=|RequiresMountsFor/);
    });

    test("cannot be mounted at the same place, or written with a line break", async () => {
        unitArgv = [...TEMPLATE, "--bind=/srv/a:/a"];
        await assert.rejects(vmAddShare(machine(), share("/srv/b", "/a")), /already mounted at \/a/);
        await assert.rejects(vmAddShare(machine(), share("/srv/a", "/c", true)), /other access/);
        for (const path of ["/", "/var", "/var/tmp", "/var/lib/machines"])
            await assert.rejects(vmAddShare(machine(), share(path, "/c", true)), /cannot be shared read-only/);
        await assert.rejects(vmConfigure("web", { addShare: share("/srv/b\nExecStart=x", "/b") }), /control character/);
        assert.deepEqual(stub.replaced, {});
    });

    test("only go to an absolute path below the root", () => {
        assert.deepEqual(["/media", "/srv/my media"].map(validMountPoint), [true, true]);
        for (const bad of ["", "/", "media", "/a/", "/a//b", "/a/../b", "/a/.", "/a\nb"])
            assert.equal(validMountPoint(bad), false, bad);
    });
});

describe("a VM in a bridge", () => {
    const NETWORK = "/etc/systemd/network/50-cockpit-vm-web.network";
    const reloads = () => stub.spawns.filter(s => s.argv[0] == "networkctl").map(s => s.argv);

    test("its tap interface gets a file of systemd-networkd that puts it into the bridge", () => {
        assert.equal(vmNetworkFileContent("web", "br0"),
                     "# The network of the virtual machine web, written by cockpit-machined\n" +
                     "[Match]\nName=vt-web\n\n[Link]\nRequiredForOnline=no\n\n[Network]\nBridge=br0\n");
        // the name of the interface, shortened as systemd does it
        assert.match(vmNetworkFileContent("a-rather-long-name", "br0"), new RegExp(`\nName=${vmTapName("a-rather-long-name")}\n`));
        assert.equal(parseVmBridge(vmNetworkFileContent("web", "sp-lab")), "sp-lab");
        assert.equal(parseVmBridge(null), null);
        assert.equal(parseVmBridge("[Network]\nBridge=two words\n"), null);
    });

    test("only bridges that systemd-networkd made are offered", async () => {
        stub.onSpawn(argv => argv[0] == "networkctl"
            ? JSON.stringify({
                Interfaces: [
                    { Name: "br0", Kind: "bridge", NetDevFile: "/etc/systemd/network/br0.netdev" },
                    { Name: "podman0", Kind: "bridge" },
                    { Name: "bond0", Kind: "bond", NetDevFile: "/etc/systemd/network/bond0.netdev" },
                    { Name: "enp1s0" },
                ]
            })
            : undefined);
        assert.deepEqual(await listVmBridges(), ["br0"]);
    });

    test("on one VLAN of the bridge, or on all of them with tags", async () => {
        const plain = vmNetworkFileContent("web", "br0");
        assert.equal(vmNetworkFileContent("web", "br0", 1, 10), plain + "\n[BridgeVLAN]\nPVID=10\nEgressUntagged=10\n");
        assert.ok(vmNetworkFileContent("web", "br0", 1, "all").endsWith("[BridgeVLAN]\nPVID=1\nEgressUntagged=1\nVLAN=1-4094\n"));
        for (const vlan of [undefined, 1, 10, 4094, "all"])
            assert.equal(parseVmVlan(vmNetworkFileContent("web", "br0", 1, vlan)), vlan);
        for (const bad of [0, 4095, 1.5, NaN])
            assert.throws(() => vmNetworkFileContent("web", "br0", 1, bad), /not a valid VLAN/);

        stub.onSpawn(argv => argv[0] == "ip"
            ? JSON.stringify([
                { ifname: "br0", linkinfo: { info_data: { vlan_filtering: 1 } } },
                { ifname: "br1", linkinfo: { info_data: { vlan_filtering: 0 } } },
            ])
            : undefined);
        assert.deepEqual(await listVlanBridges(), ["br0"]);
    });

    test("only the name of a bridge is written", () => {
        for (const bad of ["", "br0\nDHCP=yes", "a/b", "-br", "a-name-too-long-x"])
            assert.throws(() => vmNetworkFileContent("web", bad), /not a valid bridge name/);
    });

    test("is configured with the tap interface, and taken out with another network", async () => {
        await vmConfigure("web", { network: "tap", bridge: "br0" });
        assert.equal(stub.replaced[NETWORK], vmNetworkFileContent("web", "br0"));
        assert.deepEqual(reloads(), [["networkctl", "reload"]]);

        // nothing changes, nothing is reloaded
        await vmConfigure("web", { network: "tap", bridge: "br0" });
        assert.equal(reloads().length, 1);

        await vmConfigure("web", { network: "user" });
        assert.equal(stub.replaced[NETWORK], null);
        assert.equal(reloads().length, 2);

        // other settings leave the network alone
        stub.files[NETWORK] = vmNetworkFileContent("web", "br0");
        await vmConfigure("web", { cpus: 2 });
        assert.equal(reloads().length, 2);
    });

    test("its settings say which bridge", async () => {
        stub.files[NETWORK] = vmNetworkFileContent("web", "vmguests");
        assert.equal((await getVmSettings(machine())).bridge, "vmguests");
        unitArgv = ["systemd-vmspawn", "--network-user-mode", "--machine=web"];
        assert.equal((await getVmSettings(machine())).bridge, null);
    });

    test("the file goes with the VM, and a new VM of the name does not get it", async () => {
        runScripts();
        write(NETWORK, vmNetworkFileContent("web", "br0"));
        await vmConfigure("web", { cpus: 2 }, true);
        assert.equal(exists(NETWORK), false);
        assert.equal(fs.readFileSync(`${tmp}/networkctl.log`, "utf8"), "reload\n");
    });

    test("a copy is in the same bridge", async () => {
        stub.files[NETWORK] = vmNetworkFileContent("web", "br0");
        onBusCall = call => call.method == "Get" && call.objectPath.includes("copy")
            ? [{ v: [["systemd-vmspawn", ["systemd-vmspawn", "--quiet", "--network-tap", "--machine=copy"]]] }]
            : unitBus(call);
        await imageClone(machine(), "copy");
        assert.equal(stub.replaced["/etc/systemd/network/50-cockpit-vm-copy.network"], vmNetworkFileContent("copy", "br0"));
    });
});

describe("the network cards of a VM", () => {
    const file = id => `/etc/systemd/network/50-cockpit-vm-web@${id}.network`;
    const SECOND = { id: 2, mac: "52:54:00:00:00:02", bridge: "br0", vlan: undefined };
    const THIRD = { id: 3, mac: "52:54:00:00:00:03", bridge: null, vlan: undefined };

    test("the MAC address of the first is for systemd-vmspawn, the others are made by QEMU", async () => {
        await vmConfigure("web", { network: "tap", mac: "52:54:00:00:00:01", cards: [SECOND, THIRD] });
        const dropin = stub.replaced[DROPIN];
        assert.match(dropin, /\nEnvironment=SYSTEMD_VMSPAWN_NETWORK_MAC=52:54:00:00:00:01\n/);
        assert.ok(dropin.includes(` -netdev tap,id=cockpit-net2,ifname=vt-web+2,script=no,downscript=no -device virtio-net-pci,netdev=cockpit-net2,mac=${SECOND.mac},bus=cockpit-port2 `));
        assert.ok(dropin.includes(` -device virtio-net-pci,netdev=cockpit-net3,mac=${THIRD.mac},bus=cockpit-port3"\n`));
        assert.equal(stub.replaced[file(2)], vmNetworkFileContent("web", "br0", 2));
        assert.match(stub.replaced[file(2)], /\nName=vt-web\+2\n/);
        assert.equal(stub.files[file(3)] ?? null, null);

        const { mac, bridge, cards } = await getVmSettings(machine());
        assert.deepEqual({ mac, bridge, cards }, { mac: "52:54:00:00:00:01", bridge: null, cards: [SECOND, THIRD] });
    });

    test("each has a VLAN of its own", async () => {
        const tagged = { ...SECOND, vlan: "all" };
        await vmConfigure("web", { network: "tap", bridge: "br0", vlan: 10, cards: [tagged, THIRD] });
        assert.equal(stub.replaced[file(2)], vmNetworkFileContent("web", "br0", 2, "all"));
        const { bridge, vlan, cards } = await getVmSettings(machine());
        assert.deepEqual({ bridge, vlan, cards }, { bridge: "br0", vlan: 10, cards: [tagged, THIRD] });
        await vmConfigure("web", { cpus: 2 });
        assert.equal((await getVmSettings(machine())).vlan, 10);
        // systemd-networkd would leave the VLANs of an interface that is in the bridge already
        const network = () => stub.spawns.map(({ argv }) => argv.join(" ")).filter(line => /^(networkctl|ip) /.test(line));
        assert.equal(network().some(line => line.includes("nomaster")), false);
        stub.spawns = [];
        await vmConfigure("web", { network: "tap", bridge: "br0" });
        assert.equal((await getVmSettings(machine())).vlan, undefined);
        // it would put the interface back with the old VLANs before it has read the new file
        assert.deepEqual(network(), ["networkctl reload", "ip link set dev vt-web nomaster"]);
    });

    test("stay with other settings, and in their places when one is removed", async () => {
        await vmConfigure("web", { mac: "52:54:00:00:00:01", cards: [SECOND, THIRD] });
        await vmConfigure("web", { cpus: 2 });
        assert.deepEqual((await getVmSettings(machine())).cards, [SECOND, THIRD]);
        await vmConfigure("web", { cards: [THIRD] });
        assert.match(stub.replaced[DROPIN], / -device pcie-root-port,id=cockpit-port2,[^ ]*,addr=0x1e\.0,multifunction=on -device pcie-root-port,id=cockpit-port3,[^ ]*,addr=0x1e\.1 /);
        assert.doesNotMatch(stub.replaced[DROPIN], /cockpit-net2/);
        assert.equal(stub.replaced[file(2)], null);
        await vmConfigure("web", { mac: null });
        assert.equal((await getVmSettings(machine())).mac, null);
        assert.equal(freeCardId([THIRD]), 2);
        assert.equal(freeCardId([2, 3, 4, 5, 6, 7, 8].map(id => ({ id }))), null);
    });

    test("only take the address of one card, once", async () => {
        for (const bad of ["", "52:54:00:00:00", "53:54:00:00:00:01", "00:00:00:00:00:00", "52:54:00:00:00:01,addr=1"])
            assert.equal(validMac(bad), false);
        assert.equal(normalizeMac(" 52-54-00-AB-CD-EF "), "52:54:00:ab:cd:ef");
        assert.ok(validMac(randomMac()));
        await assert.rejects(vmConfigure("web", { cards: [{ ...SECOND, mac: "x\nExecStart=/bin/sh" }] }), /not a valid MAC address/);
        await assert.rejects(vmConfigure("web", { mac: SECOND.mac, cards: [SECOND] }), /cannot have the same MAC address/);
        assert.deepEqual(stub.replaced, {});
    });

    test("not one that another VM has", async () => {
        runScripts();
        const other = "/etc/systemd/system/systemd-vmspawn@db.1.service.d/50-cockpit.conf";
        write(other, vmDropin("db.1", TEMPLATE, { mac: null, cards: [SECOND] }));
        write(DROPIN, vmDropin("web", TEMPLATE, { mac: THIRD.mac, cards: [] }));
        await assert.rejects(vmConfigure("web", { mac: SECOND.mac }), /VM db\.1 already has the MAC address 52:54:00:00:00:02/);
        // that it has itself is fine
        await vmConfigure("web", { mac: THIRD.mac });
    });

    test("their files go with the VM", async () => {
        runScripts();
        write(file(2), vmNetworkFileContent("web", "br0", 2));
        write("/etc/systemd/network/50-cockpit-vm-web2@2.network", vmNetworkFileContent("web2", "br0", 2));
        await vmConfigure("web", { cpus: 2 }, true);
        assert.equal(exists(file(2)), false);
        assert.equal(exists("/etc/systemd/network/50-cockpit-vm-web2@2.network"), true);
    });

    test("a copy has as many in the same networks, with addresses of its own", async () => {
        stub.files[DROPIN] = vmDropin("web", TEMPLATE, { mac: "52:54:00:00:00:01", cards: [SECOND] });
        stub.files[file(2)] = vmNetworkFileContent("web", "br0", 2);
        await imageClone(machine(), "copy");
        const { mac, cards } = parseCards(stub.replaced["/etc/systemd/system/systemd-vmspawn@copy.service.d/50-cockpit.conf"]);
        assert.equal(mac, null);
        assert.equal(cards.length, 1);
        assert.notEqual(cards[0].mac, SECOND.mac);
        assert.equal(stub.replaced["/etc/systemd/network/50-cockpit-vm-copy@2.network"], vmNetworkFileContent("copy", "br0", 2));
    });
});

describe("the start order at boot", () => {
    /* What systemd says about the order of other units */
    const ordered = after => {
        onBusCall = call => call.method == "Get" && call.args[1] == "After"
            ? [{ v: ["network.target", "machine.slice", ...(after[/@(.+)\.service$/.exec(call.objectPath)[1]] ?? []).map(name => `systemd-vmspawn@${name}.service`)] }]
            : unitBus(call);
    };

    test("is in the unit, stays with other settings, and can be taken out", async () => {
        ordered({ router: ["db.1"] });
        const order = { after: ["router", "db.1"], delay: 30 };
        await vmConfigure("web", { order });
        const lines = stub.replaced[DROPIN].split("\n");
        assert.deepEqual(lines.slice(1, 5), ["[Unit]", "After=systemd-vmspawn@router.service", "After=systemd-vmspawn@db.1.service", "[Service]"]);
        assert.ok(lines.includes("TimeoutStartSec=150"));
        await vmConfigure("web", { cpus: 2 });
        assert.deepEqual((await getVmSettings(machine())).order, order);
        await vmConfigure("web", { order: { after: [], delay: 0 } });
        assert.doesNotMatch(stub.replaced[DROPIN], /After=|TimeoutStartSec=|ExecStartPost=/);
        assert.deepEqual((await getVmSettings(machine())).order, { after: [], delay: 0 });
    });

    test("only a start of machines.target waits for the delay", async () => {
        await vmConfigure("web", { order: { after: [], delay: 30 } });
        const [, script] = /^ExecStartPost=-sh -c '(.*)'$/m.exec(stub.replaced[DROPIN]);
        fs.writeFileSync(`${tmp}/bin/waitpid`, "#!/bin/sh\necho $*\n", { mode: 0o755 });
        const run = job => {
            fs.writeFileSync(`${tmp}/bin/systemctl`, `#!/bin/sh\n[ "$*" = "show -P Job machines.target" ] && echo "${job}"\n`);
            return spawnSync("sh", ["-c", script.replaceAll("$$", "$")], { encoding: "utf8", env: { MAINPID: "42", PATH: `${tmp}/bin:${process.env.PATH}` } }).stdout;
        };
        assert.equal(run("123"), "-t 30 42\n");
        assert.equal(run(""), "");
    });

    test("a circle is refused, also through others and through what is ordered by hand", async () => {
        ordered({ db: ["router"], router: ["web", "db"], other: ["db"] });
        await assert.rejects(vmConfigure("web", { order: { after: ["router"], delay: 0 } }),
                             /web cannot start after router, because router already starts after web/);
        await assert.rejects(vmConfigure("web", { order: { after: ["other"], delay: 0 } }), /because other already starts after web/);
        assert.deepEqual(stub.replaced, {});
        // one between others is not a problem of this one
        ordered({ db: ["router"], router: ["db"] });
        await vmConfigure("web", { order: { after: ["db"], delay: 0 } });
    });

    test("a name or a delay that does not fit into a unit is refused", async () => {
        await assert.rejects(vmConfigure("web", { order: { after: ["x\nExecStart=y"], delay: 0 } }), /cannot be configured here/);
        for (const delay of [-1, 1.5, 601, NaN, "1'; reboot"])
            await assert.rejects(vmConfigure("web", { order: { after: [], delay } }), /not a valid delay/);
        assert.deepEqual(stub.replaced, {});
    });

    test("a copy has none, as it does not start at boot either", async () => {
        stub.files[DROPIN] = vmDropin("web", TEMPLATE, undefined, { after: ["router"], delay: 30 });
        await imageClone(machine(), "copy");
        assert.doesNotMatch(stub.replaced["/etc/systemd/system/systemd-vmspawn@copy.service.d/50-cockpit.conf"], /After=|ExecStartPost=/);
    });
});

describe("Secure Boot", () => {
    const NVRAM = "/var/lib/machines/web.raw.efinvramstate";
    beforeEach(() => {
        runScripts();
        fs.writeFileSync(`${tmp}/bin/systemctl`, "#!/bin/sh\necho inactive\n");
        write(NVRAM, "variables");
    });

    test("is an option of the command line, and what else asks for the keys is replaced", () => {
        const on = vmCommandLine(TEMPLATE, { secureBoot: true }, KEYS);
        assert.ok(on.includes(KEYS_OPTION));
        assert.equal(parseVmConfig(on).secureBoot, true);
        assert.deepEqual(vmCommandLine(on, { secureBoot: true }, KEYS).filter(a => a == KEYS_OPTION), [KEYS_OPTION]);
        assert.ok(vmCommandLine(on, { cpus: 2 }, KEYS).includes(KEYS_OPTION));

        const own = [...TEMPLATE, "--firmware-features=enrolled-keys", "--firmware-features=~secure-boot"];
        assert.equal(parseVmConfig(own).secureBoot, true);
        const off = vmCommandLine(own, { secureBoot: false }, KEYS);
        assert.equal(parseVmConfig(off).secureBoot, false);
        assert.ok(off.includes("--firmware-features=~secure-boot"));
        assert.equal(parseVmConfig(TEMPLATE).secureBoot, false);
    });

    test("a change lets the VM start with new firmware variables, and nothing else does", async () => {
        await vmConfigure("web", { cpus: 2 });
        assert.equal(exists(NVRAM), true);
        await vmConfigure("web", { secureBoot: true });
        assert.equal(exists(NVRAM), false);
        assert.ok(stub.replaced[DROPIN].includes(KEYS_OPTION));
    });

    test("a VM that runs keeps its variables and its settings", async () => {
        fs.writeFileSync(`${tmp}/bin/systemctl`, "#!/bin/sh\necho active\n");
        await assert.rejects(vmConfigure("web", { secureBoot: true }), /Power it off first/);
        assert.equal(exists(NVRAM), true);
        assert.deepEqual(stub.replaced, {});
        stub.onSpawn(() => stub.fail({ exit_status: 94 }));
        await assert.rejects(vmConfigure("web", { secureBoot: true }), /being copied/);
    });

    test("a setting that could not be saved leaves the variables alone", async () => {
        stub.onSpawn(argv => argv[0] == "systemctl" ? stub.fail({ exit_status: 1, message: "no reload" }) : undefined);
        await assert.rejects(vmConfigure("web", { secureBoot: true }), /no reload/);
        assert.equal(exists(NVRAM), true);
    });
});

describe("the CD of a VM", () => {
    test("is replaced, and the disks stay", async () => {
        unitArgv = [...TEMPLATE, "--extra-drive=raw:scsi-cd:/srv/a.iso", "--extra-drive=raw:/srv/a.raw"];
        await vmInsertCd("web", "/srv/b c.iso");
        assert.deepEqual(stub.replaced[DROPIN].match(/--extra-drive=[^"\n]*/g), ["--extra-drive=raw:/srv/a.raw --console=headless --notify-ready=no ", "--extra-drive=raw:scsi-cd:/srv/b c.iso"]);
    });

    test("has to be a file", async () => {
        stub.onSpawn(argv => argv[0] == "test" ? stub.fail({ exit_status: 1 }) : undefined);
        await assert.rejects(vmInsertCd("web", "/srv"), /\/srv is not a file/);
        assert.deepEqual(stub.replaced, {});
    });
});

describe("the USB devices of a VM", () => {
    const stick = { id: "46f4:0001" };
    const args = "-device usb-host,bus=cockpit-usb.0,vendorid=0x46f4,productid=0x0001";

    test("need a larger controller and access to them, and are kept by other changes", async () => {
        assert.doesNotMatch(vmDropin("web", TEMPLATE), /p2=|usb-host|usb_device/);
        await vmAddUsb("web", stick);
        const dropin = stub.replaced[DROPIN];
        assert.ok(dropin.includes(args + '"\n') && dropin.includes("id=cockpit-usb,p2=15,p3=15 ") && dropin.includes("\nDeviceAllow=char-usb_device rw\n"));
        await vmConfigure("web", { restart: true });
        await vmConfigure("web", { cpus: 2 });
        assert.ok(stub.replaced[DROPIN].includes(args));
        assert.deepEqual((await getVmSettings({ ...machine(), running: null })).usb, [stick]);
        await vmConfigure("web", { usb: [] });
        assert.doesNotMatch(stub.replaced[DROPIN], /p2=|usb-host|usb_device/);
        assert.equal((await getVmSettings(machine())).restart, true);
    });

    test("are replaced by the same device in one port, or in any", async () => {
        for (const port of [undefined, "2-1", "2-2"])
            await vmAddUsb("web", { ...stick, port });
        assert.deepEqual((await getVmSettings(machine())).usb, [{ ...stick, port: "2-1" }, { ...stick, port: "2-2" }]);
        await vmAddUsb("web", stick);
        assert.deepEqual((await getVmSettings(machine())).usb, [stick]);
    });

    test("are for one VM", async () => {
        runScripts();
        write("/etc/systemd/system/systemd-vmspawn@db.service.d/50-cockpit.conf", vmDropin("db", TEMPLATE, undefined, undefined, false, [{ ...stick, port: "2-1" }]));
        await assert.rejects(vmAddUsb("web", stick), /db already has this USB device/);
        assert.deepEqual(stub.replaced, {});
        await vmAddUsb("web", { ...stick, port: "2-2" });
    });
});

describe("cloning a VM", () => {
    test("the copy gets the vCPUs, the memory and the network of the original", async () => {
        unitArgv = ["systemd-vmspawn", "--quiet", "--machine=web", "--cpus=3", "--ram=1536M", "--network-user-mode",
            "--extra-drive=raw:/srv/data.raw", "--extra-drive=raw:scsi-cd:/srv/install.iso"];
        // the unit of the copy is the one of systemd
        onBusCall = call => call.method == "Get" && call.objectPath.includes("copy")
            ? [{ v: [["systemd-vmspawn", ["systemd-vmspawn", "--quiet", "--network-tap", "--machine=copy"]]] }]
            : unitBus(call);

        await imageClone(machine(), "copy");

        const dropin = stub.replaced["/etc/systemd/system/systemd-vmspawn@copy.service.d/50-cockpit.conf"];
        assert.match(dropin, /\nExecStart=systemd-vmspawn --quiet --machine=copy --console=headless --notify-ready=no --cpus=3 --ram=1536M --network-user-mode\n/);
        // on top of nothing that an earlier VM called "copy" has left, and with the EFI variables that machined copied
        assert.equal(scripts().length, 2);
        assert.equal(scripts()[0].argv.at(-1), "/var/lib/machines/copy.raw");
        assert.equal(scripts().some(({ argv }) => argv.includes("remove")), false);
    });

    test("the copy of a VM with Secure Boot has it as well", async () => {
        unitArgv = [...TEMPLATE, KEYS_OPTION];
        await imageClone(machine(), "copy");
        assert.ok(stub.replaced["/etc/systemd/system/systemd-vmspawn@copy.service.d/50-cockpit.conf"].includes(" " + KEYS_OPTION));
    });

    test("a copy that cannot be configured is taken back", async () => {
        stub.onSpawn(argv => argv[0] == "mkdir" ? stub.fail({ exit_status: 1, message: "read-only file system" }) : undefined);
        await assert.rejects(imageClone(machine(), "copy"), /read-only file system/);
        assert.deepEqual(busCalls.filter(c => c.method.endsWith("Image")).map(c => [c.method, c.args[0]]),
                         [["CloneImage", "web"], ["RemoveImage", "copy"]]);
    });
});

/*
 * The control socket
 */

describe("the control socket of a VM", () => {
    test("is that of a machine in the system's own unit, or of the user's own", () => {
        assert.equal(ownsControlSocket("system", "web", UNIT, 0, 1000), true);
        // a machine that somebody registered, whatever it calls itself
        assert.equal(ownsControlSocket("system", "web", "user@1000.service", 1000, 1000), false);
        assert.equal(ownsControlSocket("system", "web", "session-3.scope", 1000, 1000), false);
        assert.equal(ownsControlSocket("system", "web", UNIT, 1000, 1000), false);
        assert.equal(ownsControlSocket("system", "web", "systemd-vmspawn@other.service", 0, 1000), false);
        assert.equal(ownsControlSocket("system", "web", UNIT, undefined, 0), false);
        assert.equal(ownsControlSocket("system", "web", "", 0, 0), false);
        // the scope that machined makes counts for a VM in a unit that was found for it, and for root's only
        assert.equal(ownsControlSocket("system", "web", "machine-web.scope", 0, 0, "web.service"), true);
        assert.equal(ownsControlSocket("system", "web", "machine-web.scope", 1000, 1000, "web.service"), false);
        assert.equal(ownsControlSocket("system", "web", "machine-web.scope", 0, 0), false);

        assert.equal(ownsControlSocket("session", "web", "user@1000.service", 1000, 1000), true);
        assert.equal(ownsControlSocket("session", "web", "user@1000.service", 1001, 1000), false);
        assert.equal(ownsControlSocket("session", "web", "user@1000.service", undefined, 1000), false);
    });

    test("is given to varlinkctl as an address that it can only connect to", () => {
        const listed = { unit: UNIT, UID: 0, controlAddress: "/run/systemd/vmspawn/web/control" };
        assert.equal(vmControlAddress("system", "web", listed, 1000), "unix:/run/systemd/vmspawn/web/control");
        assert.equal(vmControlAddress("session", "web", { ...listed, UID: 1000 }, 1000), "unix:/run/systemd/vmspawn/web/control");

        assert.throws(() => vmControlAddress("system", "web", { ...listed, controlAddress: undefined }, 1000), /no control socket/);
        assert.throws(() => vmControlAddress("system", "web", { ...listed, UID: 1000 }, 1000), /not started by the system/);
        assert.throws(() => vmControlAddress("system", "web", { ...listed, unit: "user@1000.service" }, 1000), /not started by the system/);
        for (const controlAddress of ["exec:/home/u/x", "ssh-exec:host:/x", "run/x", "./x", "/run/x\n/y", 5, ["/x"]])
            assert.throws(() => vmControlAddress("system", "web", { ...listed, controlAddress }, 1000), /cannot be used/);
    });

    test("a VM of the system is paused through its socket", async () => {
        stub.onSpawn(argv => argv[4].endsWith(".List")
            ? JSON.stringify({ name: "web", unit: UNIT, UID: 0, controlAddress: "/run/systemd/vmspawn/web/control" })
            : "{}");
        await vmPause(machine({ running: running() }));
        assert.deepEqual(stub.spawns.map(s => s.argv), [
            ["varlinkctl", "--json=short", "call", "unix:/run/systemd/machine/io.systemd.Machine", "io.systemd.Machine.List", '{"name":"web"}'],
            ["varlinkctl", "--json=short", "call", "unix:/run/systemd/vmspawn/web/control", "io.systemd.MachineInstance.Pause", "{}"],
        ]);
    });

    test("the socket that a user named is never given to varlinkctl", async () => {
        stub.onSpawn(() => JSON.stringify({ name: "web", unit: "user@1000.service", UID: 1000, controlAddress: "/home/u/x" }));
        await assert.rejects(vmPause(machine({ running: running() })), /not started by the system/);
        assert.equal(stub.spawns.length, 1);
        assert.ok(stub.spawns.every(s => !s.argv.includes("/home/u/x") && !s.argv.includes("unix:/home/u/x")));
    });

    test("a VM of the user is reached in the directory of that user", async () => {
        stub.user = { id: 1000, name: "admin" };
        stub.onSpawn(argv => argv[4].endsWith(".List")
            ? JSON.stringify({ name: "web", unit: "user@1000.service", UID: 1000, controlAddress: "/run/user/1000/systemd/vmspawn/web/control" })
            : "{}");
        await vmPause(machine({ connectionName: "session", running: running({ uid: 1000 }) }));
        assert.equal(stub.spawns[0].argv[3], "unix:/run/user/1000/systemd/machine/io.systemd.Machine");
        assert.equal(stub.spawns[1].argv[3], "unix:/run/user/1000/systemd/vmspawn/web/control");
        assert.equal(stub.spawns[1].options.superuser, undefined);
    });
});

/*
 * Listing
 */

describe("the list of machines", () => {
    /* machined with one image and two running VMs of systemd-vmspawn: "web"
     * in the unit of the system, and "fake" that the user 1000 registered.
     */
    let image;
    let failed;

    const listBus = call => {
        const props = {
            "/machine/web": { State: "running", Unit: UNIT, Leader: 10, UID: 0, Timestamp: 5, Class: "vm", Service: "systemd-vmspawn", RootDirectory: "" },
            "/machine/fake": { State: "running", Unit: "user@1000.service", Leader: 11, UID: 1000, Timestamp: 6, Class: "vm", Service: "systemd-vmspawn", RootDirectory: "" },
            "/image/web": { Path: image.path, Limit: image.limit },
        };
        const variants = values => Object.fromEntries(Object.entries(values).map(([key, v]) => [key, { v }]));
        switch (call.method) {
        case "ListMachines": return [[["web", "vm", "systemd-vmspawn", "/machine/web"], ["fake", "vm", "systemd-vmspawn", "/machine/fake"]]];
        case "ListImages": return [[["web", "raw", false, 1, image.modified, 100, "/image/web"]]];
        case "ListUnitsByPatterns": return [failed.map(name => [name, "", "loaded", "failed", "failed", "", "/unit", 0, "", "/"])];
        case "GetAll": return [variants(props[call.objectPath])];
        case "GetMachineAddresses": return [[]];
        case "GetMachineOSRelease": return [{}];
        case "GetUnit": return ["/unit/" + call.args[0]];
        case "Get": return [{ v: call.args[1] == "MainPID" ? 10 : 0 }];
        default: return undefined;
        }
    };

    beforeEach(() => {
        image = { path: "/var/lib/machines/web.raw", limit: 5 * 1024 ** 3, modified: 1 };
        failed = [];
        onBusCall = listBus;
        stub.onSpawn(argv => argv[0] == "varlinkctl" && argv[4].endsWith(".List")
            ? JSON.stringify({ name: "web", unit: UNIT, UID: 0, controlAddress: "/run/systemd/vmspawn/web/control" })
            : argv[0] == "varlinkctl" ? '{"status":"paused"}' : undefined);
    });

    test("only the control socket of the system's own VM is asked", async () => {
        const machines = await listMachines("system");
        const web = machines.find(m => m.name == "web");
        const fake = machines.find(m => m.name == "fake");

        assert.equal(web.running.control, true);
        assert.equal(web.state, "paused");
        assert.equal(fake.running.control, false);
        assert.equal(fake.state, "running");
        // not even machined is asked about the other one
        const varlink = stub.spawns.filter(s => s.argv[0] == "varlinkctl");
        assert.equal(varlink.length, 2);
        assert.ok(varlink.every(s => !s.argv.join(" ").includes("fake")));
        assert.ok(varlink.every(s => s.argv[3].startsWith("unix:/run/systemd/")));
    });

    test("the status of QEMU says why a VM does not run, and is read once", async () => {
        const list = async status => {
            stub.spawns.length = 0;
            stub.onSpawn(argv => argv[4]?.endsWith(".Describe") ? JSON.stringify({ running: status == "running", status }) : undefined);
            const web = (await listMachines("system")).find(m => m.name == "web");
            assert.equal(stub.spawns.filter(s => s.argv[4]?.endsWith(".Describe")).length, 1);
            return web;
        };
        // a write found no space on the host
        assert.equal((await list("io-error")).state, "io-error");
        assert.equal((await list("running")).state, "running");
        assert.equal((await list("unknown")).state, "running");
    });

    test("only the system's own VM gets the consoles that this page adds, the others spawnah's", async () => {
        // both say --console=headless, only "web" runs in the unit of this page
        stub.files["/proc/10/cmdline"] = new TextEncoder().encode([...TEMPLATE, "--console=headless"].join("\0"));
        // a new run of "fake", which the test before saw without consoles
        onBusCall = call => {
            if (call.method == "LoadUnit")
                return ["/unit/" + call.args[0]];
            if (call.method == "GetAll" && call.objectPath == "/machine/fake")
                return [{ ...listBus(call)[0], Timestamp: { v: 60 } }];
            return listBus(call);
        };
        stub.onSpawn(argv => argv[0] == "sh" ? "/run/spawnah/fake/console\n" : undefined);
        const machines = await listMachines("system");

        assert.deepEqual(machines.find(m => m.name == "web").running.consoles,
                         { vnc: "/run/cockpit-vm-web/vnc", serial: "/run/cockpit-vm-web/serial" });
        assert.deepEqual(machines.find(m => m.name == "fake").running.consoles, { vnc: null, serial: "/run/spawnah/fake/console" });
        const checks = stub.spawns.filter(s => s.argv[0] == "sh" && s.argv[2].includes("[ -S"));
        assert.equal(checks.length, 1);
        assert.ok(checks[0].argv.includes("/run/spawnah/fake/console"));
    });

    test("the size of an image is read again when the image has changed", async () => {
        const capacity = async () => (await listMachines("system")).find(m => m.name == "web").image.capacity;
        const reads = () => busCalls.filter(c => c.method == "GetAll" && c.objectPath == "/image/web").length;

        image.modified = 10;
        assert.equal(await capacity(), 5 * 1024 ** 3);
        assert.equal(await capacity(), 5 * 1024 ** 3);
        assert.equal(reads(), 1);

        // the first start has grown it
        image = { path: "/var/lib/machines/web.raw", limit: 20 * 1024 ** 3, modified: 11 };
        assert.equal(await capacity(), 20 * 1024 ** 3);
        assert.equal(await capacity(), 20 * 1024 ** 3);
        assert.equal(reads(), 2);
    });

    test("a VM whose unit has failed is marked, unless it runs", async () => {
        onBusCall = call => call.method == "ListMachines" ? [[]] : listBus(call);
        assert.equal((await listMachines("system"))[0].failed, undefined);
        failed = [UNIT];
        assert.equal((await listMachines("system"))[0].failed, true);
        assert.deepEqual(busCalls.find(c => c.method == "ListUnitsByPatterns").args, [["failed", "auto-restart"], ["systemd-vmspawn@*.service"]]);

        onBusCall = listBus;
        assert.equal((await listMachines("system")).find(m => m.name == "web").failed, false);
    });
});

/*
 * Starting and stopping
 */

describe("starting a machine", () => {
    test("a failure says what the unit wrote to the journal", async () => {
        const job = `Job for ${UNIT} failed because the control process exited with error code.\nSee "systemctl status ${UNIT}" and "journalctl -xeu ${UNIT}" for details.`;
        stub.onSpawn(argv => argv[0] == "systemctl" ? stub.fail({ exit_status: 1, message: job }) : undefined);
        stub.onSpawn(argv => argv[0] == "journalctl"
            ? `Starting ${UNIT} - Virtual Machine web...\nFailed to find QEMU binary: No such file or directory\n${UNIT}: Main process exited, code=exited, status=1/FAILURE\n${UNIT}: Failed with result 'exit-code'.\nFailed to start ${UNIT} - Virtual Machine web.\n`
            : undefined);

        await assert.rejects(machineStart(machine(), "vmspawn"), {
            message: `Job for ${UNIT} failed because the control process exited with error code.\nFailed to find QEMU binary: No such file or directory`,
        });
        assert.deepEqual(stub.spawns[2].argv, ["journalctl", "--unit=" + UNIT, "-I", "--lines=10", "--output=cat", "--no-pager"]);

        await assert.rejects(machineStart(machine({ connectionName: "session" }), "vmspawn"));
        assert.deepEqual(stub.spawns[5].argv.slice(0, 4), ["journalctl", "--user", "--user-unit=" + UNIT, "-I"]);
    });

    test("the journal is left alone when the unit did not run", async () => {
        stub.onSpawn(argv => argv[0] == "systemctl" ? stub.fail({ exit_status: 4, message: "Failed to start: Access denied" }) : undefined);
        await assert.rejects(machineStart(machine(), "vmspawn"), /Access denied/);
        assert.deepEqual(stub.spawns.map(s => s.argv[1]), ["reset-failed", "start"]);
    });

    test("what systemd says about the unit is only used when there is nothing else", () => {
        assert.equal(startFailure("Job failed.\nSee the journal.", `${UNIT}: Failed at step EXEC spawning systemd-vmspawn: No such file or directory\nFailed to start ${UNIT}.`, UNIT),
                     `Job failed.\n${UNIT}: Failed at step EXEC spawning systemd-vmspawn: No such file or directory\nFailed to start ${UNIT}.`);
        assert.equal(startFailure("Job failed.", "", UNIT), "Job failed.");
        assert.equal(startFailure("Job failed.", "a\nb\nc\nd\n", UNIT), "Job failed.\nb\nc\nd");
    });
});

describe("forcing a machine off", () => {
    test("QEMU of a VM in its own unit is killed, and the unit waited for", async () => {
        onBusCall = () => [];
        await machineTerminate(machine({ running: running() }));
        assert.deepEqual(busCalls, []);
        const [cancel, kill, stop, reset] = stub.spawns.map(s => s.argv);
        assert.deepEqual([cancel, kill, reset], [
            ["systemctl", "--system", "stop", "cockpit-machined-power-web.service"], ["kill", "-KILL", "4242"],
            ["systemctl", "reset-failed", UNIT]]);
        assert.deepEqual(stop.slice(3), [UNIT, "systemctl"]);
        // a stop that takes too long, and one that does not
        const run = timeout => spawnSync("sh", ["-c", `timeout() { shift; "$@"; return ${timeout}; }; systemctl() { echo "$@"; }; ${stop[2]}`, ...stop.slice(3)],
                                         { encoding: "utf8" }).stdout;
        assert.equal(run(124), `stop ${UNIT}\nkill -s KILL ${UNIT}\nstop ${UNIT}\n`);
        assert.equal(run(0), `stop ${UNIT}\n`);
    });

    test("a VM that cannot be killed is terminated as before", async () => {
        onBusCall = () => [];
        stub.onSpawn(argv => argv[0] == "kill" ? stub.fail({ exit_status: 1, message: "no such process" }) : "");
        await machineTerminate(machine({ running: running() }));
        assert.deepEqual(busCalls.map(c => c.method), ["TerminateMachine"]);
        assert.deepEqual(stub.spawns.map(s => s.argv[1]), ["--system", "-KILL", "-c", "reset-failed"]);
    });

    test("other machines are terminated by machined", async () => {
        onBusCall = () => [];
        await machineTerminate(machine({ running: running({ class: "container", service: "systemd-nspawn", unit: "systemd-nspawn@web.service" }) }));
        assert.deepEqual(busCalls.map(c => [c.method, c.args]), [["TerminateMachine", ["web"]]]);
        assert.deepEqual(stub.spawns, []);
    });
});

/*
 * The network
 */

describe("the interface of a VM on the host", () => {
    test("SipHash-2-4 gives what its authors say it gives", () => {
        const key = Uint8Array.from({ length: 16 }, (_, i) => i);
        const data = Uint8Array.from({ length: 15 }, (_, i) => i);
        assert.equal(siphash24(data, key), 0xa129ca6149be45e5n);
        assert.equal(siphash24(data.subarray(0, 0), key), 0x726fdb47dd0e0e31n);
        assert.equal(siphash24(data.subarray(0, 8), key), 0x93f5f5799a932462n);
    });

    test("the address of a VM that has none set", () => {
        // what net_generate_mac() of systemd 262 makes with the key of systemd-vmspawn, compiled from its source
        const id = "00112233445566778899aabbccddeeff";
        assert.equal(vmDefaultMac(id, "web"), "d2:e7:bf:4d:31:04");
        assert.equal(vmDefaultMac(id, "web.01"), "1e:0b:a8:40:82:6d");
        assert.equal(vmDefaultMac(id, "a-very-long-name-of-a-machine.example"), "c6:52:b3:ad:10:21");
    });

    test("a short name is kept, a long one is cut and gets a hash", () => {
        assert.equal(vmTapName("web"), "vt-web");
        assert.equal(vmTapName("fedora43-vm1"), "vt-fedora43-vm1");

        // what net_shorten_ifname() of systemd 262 makes of these names
        assert.equal(vmTapName("fedora43-clone"), "vt-fedora43Bnk7");
        assert.equal(vmTapName("web-server-01"), "vt-web-servEyEQ");
        assert.equal(vmTapName("web-server-02"), "vt-web-servtfJr");
        assert.equal(vmTapName("a-very-long-name-of-a-machine.example"), "vt-a-very-lCxsw");
    });

    test("it is found among the interfaces of the host", () => {
        const one = vmTapName("web-server-01");
        const two = vmTapName("web-server-02");
        assert.equal(findVmTap("web", ["lo", "eth0", "vt-web"]), "vt-web");
        assert.equal(findVmTap("web", ["lo", "eth0", "vt-web2"]), null);
        assert.equal(findVmTap("web-server-01", ["lo", two, one]), one);
        // the interface of another VM is not the one of this VM, which might have none
        assert.equal(findVmTap("web-server-01", ["lo", two]), null);
        assert.equal(findVmTap("web-server-01", ["lo", "vt-web-server-01"]), null);
    });

    test("the addresses are those of what is behind the interface", async () => {
        const tap = vmTapName("fedora43-clone");
        stub.onSpawn(argv => {
            const command = argv.join(" ");
            if (command == "ip -json link show")
                return JSON.stringify([{ ifname: "lo", operstate: "UNKNOWN" }, { ifname: tap, operstate: "UP" }]);
            if (command == `bridge -json fdb show dev ${tap}`)
                return JSON.stringify([{ mac: "52:54:00:00:00:01" }, { mac: "33:33:00:00:00:01", state: "permanent" }]);
            if (command == "ip -json neighbor show")
                return JSON.stringify([{ dst: "192.168.5.9", dev: "br0", lladdr: "52:54:00:00:00:01" }, { dst: "192.168.5.1", dev: "eth0", lladdr: "aa:aa:aa:aa:aa:aa" }]);
            if (command == "networkctl status --json=short")
                return JSON.stringify({ Interfaces: [{ DHCPServer: { Leases: [{ AddressString: "192.168.5.10", HardwareAddress: [0x52, 0x54, 0, 0, 0, 1] }] } }] });
            return undefined;
        });

        assert.deepEqual((await getVmLinks(machine({ name: "fedora43-clone" }), [1]))[0], {
            dev: tap,
            state: "UP",
            neighbors: [{ ip: "192.168.5.9", mac: "52:54:00:00:00:01" }, { ip: "192.168.5.10", mac: "52:54:00:00:00:01" }],
        });
    });

    test("a lease from the server on the interface itself is the VM's", async () => {
        const tap = vmTapName("alp");
        stub.onSpawn(argv => {
            const command = argv.join(" ");
            if (command == "ip -json link show")
                return JSON.stringify([{ ifname: tap, operstate: "UP" }]);
            // not a bridge port: nothing learned, the entry has aged out or the guest is quiet
            if (command == `bridge -json fdb show dev ${tap}`)
                return JSON.stringify([{ mac: "33:33:00:00:00:01", state: "permanent" }]);
            if (command == "ip -json neighbor show")
                return JSON.stringify([{ dst: "fe80::1", dev: tap, lladdr: "52:54:00:00:00:02" }]);
            if (command == "networkctl status --json=short")
                return JSON.stringify({
                    Interfaces: [
                        { Name: tap, DHCPServer: { Leases: [{ Address: [10, 0, 7, 20], HardwareAddress: [0x52, 0x54, 0, 0, 0, 2] }] } },
                        // another VM's server: not this one
                        { Name: "vt-other", DHCPServer: { Leases: [{ AddressString: "10.0.8.20", HardwareAddress: [0x52, 0x54, 0, 0, 0, 3] }] } },
                    ]
                });
            return undefined;
        });

        assert.deepEqual((await getVmLinks(machine({ name: "alp" }), [1]))[0].neighbors,
                         [{ ip: "fe80::1", mac: "52:54:00:00:00:02" }, { ip: "10.0.7.20", mac: "52:54:00:00:00:02" }]);
    });

    test("of the leases of a MAC only the newest counts, and an address that did not answer is none", async () => {
        const tap = vmTapName("fu");
        const mac = [0x52, 0x54, 0x00, 0x08, 0x42, 0x7d];
        stub.onSpawn(argv => {
            const command = argv.join(" ");
            if (command == "ip -json link show")
                return JSON.stringify([{ ifname: tap, operstate: "UP" }]);
            if (command == `bridge -json fdb show dev ${tap}`)
                return "[]";
            if (command == "ip -json neighbor show")
                return JSON.stringify([
                    { dst: "192.0.2.80", dev: tap, lladdr: "52:54:00:08:42:7d", state: ["FAILED"] },
                    // the address of the earlier VM, which nobody asked for since
                    { dst: "192.0.2.91", dev: tap, lladdr: "52:54:00:08:42:7d", state: ["STALE"] },
                    { dst: "fe80::5054:ff:fe08:427d", dev: tap, lladdr: "52:54:00:08:42:7d", state: ["STALE"] },
                ]);
            if (command == "networkctl status --json=short")
                return JSON.stringify({
                    Interfaces: [{
                        Name: tap,
                        DHCPServer: {
                            // an earlier VM of the name had the MAC, and its lease is still there
                            Leases: [
                                { AddressString: "192.0.2.91", HardwareAddress: mac, ExpirationRealtimeUSec: 1000 },
                                { AddressString: "192.0.2.87", HardwareAddress: mac, ExpirationRealtimeUSec: 2000 },
                                { AddressString: "192.0.2.90", HardwareAddress: mac, ExpirationRealtimeUSec: 1500 },
                            ]
                        }
                    }]
                });
            return undefined;
        });

        assert.deepEqual((await getVmLinks(machine({ name: "fu" }), [1]))[0].neighbors, [
            { ip: "fe80::5054:ff:fe08:427d", mac: "52:54:00:08:42:7d" }, { ip: "192.0.2.87", mac: "52:54:00:08:42:7d" },
        ]);
    });

    test("without the interface nothing is looked up", async () => {
        stub.onSpawn(argv => argv[0] == "ip" ? JSON.stringify([{ ifname: "lo" }]) : undefined);
        assert.deepEqual((await getVmLinks(machine(), [1]))[0], { dev: null, state: null, neighbors: [] });
        assert.equal(stub.spawns.length, 1);
    });
});

/*
 * Small things
 */

test("downloads that nobody vouches for come with a warning", () => {
    assert.match(downloadWarning("https://example.com/a.qcow2", "no"), /not checked/);
    assert.match(downloadWarning("http://example.com/a.qcow2", "checksum"), /not encrypted/);
    assert.match(downloadWarning("HTTP://example.com/a.qcow2", "checksum"), /not encrypted/);
    assert.equal(downloadWarning("https://example.com/a.qcow2", "checksum"), null);
    assert.equal(downloadWarning("http://example.com/a.qcow2", "signature"), null);
    assert.equal(downloadWarning("", "checksum"), null);
    const fedora = "https://example.com/Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2";
    assert.match(downloadWarning(fedora, "checksum"), /Choose "Signature"/);
    assert.equal(downloadWarning(fedora, "signature"), null);
});

test("an image with a known checksum is checked by systemd-pull, and never an earlier download of it", async () => {
    const url = "https://example.com/a.qcow2";
    const sha256 = "ab".repeat(32);
    await vmImageInstall("web", { url, sha256 }, () => {}).done;
    const [{ argv, options }] = stub.spawns;
    assert.equal(options.superuser, "require");
    assert.ok(argv.includes("/usr/lib/systemd/systemd-pull"));
    assert.ok(argv.includes("--verify=" + sha256));
    assert.deepEqual(argv.slice(-4), ["raw", "--", `${url}#${sha256}`, "web"]);
});

describe("the version of systemd", () => {
    test("is the number at its start", () => {
        assert.equal(parseSystemdVersion("262.2-1.fc45"), 262);
        assert.equal(parseSystemdVersion("257~rc1"), 257);
        assert.equal(parseSystemdVersion("261"), 261);
        assert.equal(parseSystemdVersion("v260.1"), 260);
        assert.equal(parseSystemdVersion(""), null);
        assert.equal(parseSystemdVersion(undefined), null);
        assert.equal(parseSystemdVersion(262), null);
    });

    test("has to be 261 for making and changing VMs", () => {
        assert.equal(canConfigureVms(260), false);
        assert.equal(canConfigureVms(261), true);
        assert.equal(canConfigureVms(262), true);
        // not known: not held against the host
        assert.equal(canConfigureVms(null), true);
        assert.equal(canConfigureVms(undefined), true);
    });

    // last, as it changes what the engine knows about the host
    test("is read once, and an older one keeps the unit of a VM as it is", async () => {
        let version = "257.9-1.fc42";
        let architecture = "x86-64";
        onBusCall = call => {
            if (call.method == "ListMachines")
                return [[]];
            if (call.method == "Get" && call.args[1] == "Version")
                return [{ v: version }];
            if (call.method == "Get" && call.args[1] == "Architecture")
                return [{ v: architecture }];
            if (call.method == "GetUnitFileState")
                return ["static"];
            return unitBus(call);
        };

        const info = await initConnection("system");
        assert.deepEqual(info, { available: true, problem: null, runners: { nspawn: true, vmspawn: true }, systemdVersion: 257 });
        assert.equal(busCalls.filter(c => c.args[1] == "Version").length, 1);

        await assert.rejects(vmConfigure("web", { cpus: 2 }), /needs systemd 261 or later; the host has systemd 257/);
        await assert.rejects(vmAddDisk("web", { path: "/srv/a.raw" }), /needs systemd 261/);
        assert.deepEqual(stub.replaced, {});
        // a clone is a copy of the image and no more
        await imageClone(machine(), "copy");
        assert.deepEqual(stub.replaced, {});

        // the instance of the user says nothing about the system
        version = "262.2";
        assert.equal((await initConnection("session")).systemdVersion, 262);
        await assert.rejects(vmConfigure("web", { cpus: 2 }), /needs systemd 261/);

        assert.equal((await initConnection("system")).systemdVersion, 262);
        await vmConfigure("web", { cpus: 2 });
        assert.match(stub.replaced[DROPIN], /--cpus=2/);
        assert.match(stub.replaced[DROPIN], / -device virtio-vga /);
        assert.doesNotMatch(stub.replaced[DROPIN], /power_controller/);

        // what the package sets for all VMs there, which the variable of this drop-in replaces
        architecture = "arm64";
        await initConnection("system");
        await vmConfigure("web", { cpus: 2 });
        const [, option] = fs.readFileSync("packaging/systemd-vmspawn@-cockpit-machined.conf", "utf8")
                .match(/^Environment="SYSTEMD_VMSPAWN_QEMU_EXTRA=(.*)"$/m);
        assert.ok(stub.replaced[DROPIN].includes(` ${option}"\n`));
        assert.match(stub.replaced[DROPIN], / -device virtio-gpu-pci .* -device usb-kbd,/);
    });
});

test("a second VM using a disk through a symlink should keep the backing file", async () => {
    runScripts();
    write(DISKS + "/disk1.raw", "in use");
    fs.mkdirSync(tmp + "/var/data", { recursive: true });
    fs.symlinkSync(tmp + DISKS + "/disk1.raw", tmp + "/var/data/shared.raw");
    const argv = ["systemd-vmspawn", "--machine=second", "--extra-drive=raw:" + tmp + "/var/data/shared.raw"];
    write("/etc/systemd/system/systemd-vmspawn@second.service.d/50-cockpit.conf", vmDropin("second", argv));
    assert.equal(fs.readFileSync(tmp + "/var/data/shared.raw", "utf8"), "in use");
    const shown = await getVmDiskFiles("web");
    await imageRemove(machine(), shown.filter(d => !d.inUse).map(d => d.path));
    assert.ok(exists("/var/data/shared.raw"), "the second VM cannot open its file anymore");
});

test("a failed reload must not leave a disk reference to a missing file", async () => {
    runScripts();
    stub.onSpawn(argv => argv[0] == "systemctl" && argv[1] == "daemon-reload" ? stub.fail({ exit_status: 1, message: "reload failed" }) : undefined);
    await assert.rejects(vmAddDisk("web", { size: 10 }), /reload failed/);
    assert.ok(!stub.files[DROPIN]?.includes(DISKS + "/disk1.raw") || exists(DISKS + "/disk1.raw"), "drop-in points at a deleted disk");
});

describe("the consoles of spawnah", () => {
    const now = () => Date.now() * 1000;

    test("the sockets that are there are found as root, once settled", async () => {
        const answers = ["/run/spawnah/ref-a/console\n", "/run/spawnah/ref-a/vnc\n/run/spawnah/ref-a/console\n"];
        stub.onSpawn(() => answers.shift());
        const started = now();
        assert.deepEqual(await getSpawnahConsoles("ref-a", "k1", started), { vnc: null, serial: "/run/spawnah/ref-a/console" });
        assert.deepEqual(await getSpawnahConsoles("ref-a", "k1", started),
                         { vnc: "/run/spawnah/ref-a/vnc", serial: "/run/spawnah/ref-a/console" });
        await getSpawnahConsoles("ref-a", "k1", started);
        assert.equal(stub.spawns.length, 2, "asked again after VNC was found");
        assert.equal(stub.spawns[0].options.superuser, "require");
        assert.deepEqual(stub.spawns[0].argv.slice(-3), ["/run/spawnah/ref-a/vnc", "/run/vmspawn-ref-a/vnc", "/run/spawnah/ref-a/console"]);
    });

    test("the display of a VM in a unit that spawnah exported is found", async () => {
        stub.onSpawn(() => "/run/vmspawn-ref-e/vnc\n");
        assert.deepEqual(await getSpawnahConsoles("ref-e", "k5", 0), { vnc: "/run/vmspawn-ref-e/vnc", serial: null });
    });

    test("a VM that has run for a while without VNC is not asked again", async () => {
        stub.onSpawn(() => "/run/spawnah/ref-b/console\n");
        const started = now() - 120 * 1e6;
        await getSpawnahConsoles("ref-b", "k2", started);
        assert.deepEqual(await getSpawnahConsoles("ref-b", "k2", started), { vnc: null, serial: "/run/spawnah/ref-b/console" });
        assert.equal(stub.spawns.length, 1);
    });

    test("without administrative access, or with an odd name, there are none", async () => {
        stub.onSpawn(() => stub.fail({ problem: "access-denied" }));
        assert.deepEqual(await getSpawnahConsoles("ref-c", "k3", 0), { vnc: null, serial: null });
        assert.deepEqual(await getSpawnahConsoles("../etc", "k4", 0), { vnc: null, serial: null });
        assert.equal(stub.spawns.length, 1);
    });

    test("the check lists only sockets", async () => {
        stub.onSpawn(() => "");
        await getSpawnahConsoles("ref-d", "k6", 0);
        const argv = stub.spawns[0].argv.slice(0, -3);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-spawnah-"));
        try {
            fs.writeFileSync(path.join(dir, "vnc"), "not a socket");
            spawnSync("python3", ["-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", path.join(dir, "console")]);
            const out = spawnSync(argv[0], [...argv.slice(1), ...["vnc", "console", "none"].map(f => path.join(dir, f))],
                                  { encoding: "utf8" });
            assert.equal(out.status, 0);
            assert.equal(out.stdout, path.join(dir, "console") + "\n");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("starting again after a crash", () => {
    test("is a setting that other changes keep", async () => {
        await vmConfigure("web", { restart: true });
        const dropin = stub.replaced[DROPIN];
        assert.match(dropin, /\[Unit\]\nStartLimitIntervalSec=10min\n\[Service\]\n(.*\n)*Restart=on-failure\nRestartSec=10\n(.*\n)*ExecStopPost=.* UnregisterMachine s %i'\n/);
        stub.files[DROPIN] = dropin;
        assert.equal((await getVmSettings(machine())).restart, true);
        await vmConfigure("web", { cpus: 2 });
        assert.match(stub.replaced[DROPIN], /\nRestart=on-failure\n/);
        await vmConfigure("web", { restart: false });
        assert.doesNotMatch(stub.replaced[DROPIN], /Restart|StartLimit|Watchdog|ExecStopPost|\[Unit\]/);
    });
});

describe("a change that waits for a restart", () => {
    const CARDS = { mac: null, cards: [{ id: 2, mac: "52:54:00:00:00:02" }] };
    const USB = [{ id: "46f4:0001" }, { id: "46f4:0002", port: "2-2" }];
    let saved;

    const zeros = words => new TextEncoder().encode(words.map(word => word + "\0").join(""));
    const environment = dropin => [...dropin.matchAll(/^Environment="?(.*?)"?$/gm)].map(([, setting]) => setting);
    // what the VM was started with, and what its unit has now
    const start = (argv, ...rest) => {
        stub.files["/proc/42/cmdline"] = zeros(argv);
        stub.files["/proc/42/environ"] = zeros(["LANG=C.UTF-8", ...environment(vmDropin("web", argv, ...rest))]);
    };
    const save = (argv, ...rest) => { unitArgv = argv; saved = environment(vmDropin("web", argv, ...rest)) };
    const pending = extra => vmRestartPending(machine({ state: "running", running: running(), ...extra }));

    beforeEach(() => {
        onBusCall = call => call.method != "Get" || call.args[1] == "ExecStart"
            ? unitBus(call)
            : [{ v: call.args[1] == "MainPID" ? 42 : call.args[1] == "Environment" ? saved : undefined }];
    });

    test("is one of the command line, the MAC address, the network cards or the USB devices", async () => {
        const argv = [...TEMPLATE, "--console=headless", "--cpus=2"];
        start(argv, CARDS, undefined, false, USB);
        for (const [now, ...rest] of [
            [vmCommandLine(argv, { cpus: 4 }, KEYS), CARDS, undefined, false, USB],
            [vmCommandLine(argv, { cdrom: "/srv/a b.iso" }, KEYS), CARDS, undefined, false, USB],
            [argv, { ...CARDS, mac: "52:54:00:00:00:01" }, undefined, false, USB],
            [argv, { mac: null, cards: [] }, undefined, false, USB],
            [argv, CARDS, undefined, false, USB.slice(1)],
        ]) {
            save(now, ...rest);
            assert.equal(await pending(), true);
        }
        // a MAC address that was taken back
        start(argv, { ...CARDS, mac: "52:54:00:00:00:01" });
        save(argv, CARDS);
        assert.equal(await pending(), true);
    });

    test("is none that only moves an option, or that systemd uses without a restart", async () => {
        const argv = [...TEMPLATE, "--console=headless", "--notify-ready=no", "--ram=1024M"];
        start(argv, CARDS, undefined, false, USB);
        save(vmCommandLine(argv, {}, KEYS), CARDS, { after: ["db"], delay: 30 }, true, [...USB].reverse());
        assert.notDeepEqual(unitArgv, argv);
        assert.equal(await pending(), false);
    });

    test("is not known when that is not certain", async () => {
        start(TEMPLATE);
        save([...TEMPLATE, "--cpus=4"]);
        assert.equal(await pending(), true);
        assert.equal(await pending({ running: null }), null);
        assert.equal(await pending({ connectionName: "session" }), null);
        assert.equal(await pending({ running: running({ unit: "other.service" }) }), null);
        assert.equal(await pending({ guest: { unit: UNIT } }), null);
        // systemd puts something else there
        unitArgv = [...TEMPLATE, "--cpus=$CPUS"];
        assert.equal(await pending(), null);
        // a unit that this page has not written
        unitArgv = [...TEMPLATE, "--cpus=4"];
        saved = [];
        assert.equal(await pending(), null);
        // without administrative access
        save([...TEMPLATE, "--cpus=4"]);
        stub.onRead(file => file.endsWith("/environ") ? stub.fail({ problem: "access-denied" }) : undefined);
        assert.equal(await pending(), null);
    });
});

describe("an existing disk that is in use", () => {
    const other = argv => write("/etc/systemd/system/systemd-vmspawn@db.service.d/50-cockpit.conf", vmDropin("db", [...TEMPLATE, ...argv]));

    test("is refused when another VM has it, also by another path to it", async () => {
        runScripts();
        write("/var/images/a b.raw");
        write("/var/images/a,b.raw");
        write("/var/images/c.raw");
        write("/var/images/c.raw.old");
        fs.symlinkSync("a b.raw", tmp + "/var/images/link.raw");
        other([`--extra-drive=raw:${tmp}/var/images/a b.raw`, `--extra-drive=raw:${tmp}/var/images/a,b.raw`,
            `--extra-drive=raw:${tmp}/var/images/c.raw.old`]);
        for (const file of ["a b.raw", "a,b.raw", "link.raw", "../images/c.raw.old"])
            await assert.rejects(vmAddDisk("web", { path: "/var/images/" + file }), /VM db already uses/);
        assert.deepEqual(stub.replaced, {});
        await vmAddDisk("web", { path: "/var/images/c.raw" });
        assert.match(stub.replaced[DROPIN], /c\.raw\n/);
    });

    test("is refused when the host uses it", async () => {
        runScripts();
        write("/var/images/a.raw");
        write("/bin/losetup", "#!/bin/sh\necho /dev/loop0\n");
        fs.chmodSync(tmp + "/bin/losetup", 0o755);
        await assert.rejects(vmAddDisk("web", { path: "/var/images/a.raw" }), /The host uses/);
        assert.deepEqual(stub.replaced, {});
    });
});
