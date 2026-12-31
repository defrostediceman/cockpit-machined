/* The disks and what is on them: from the output of lsblk and of findmnt to the rows of the page */

import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { deviceKind, parseDevices, parseShares, readDevices, readHealth, readShares } from '../../src/machinedApi/storage.ts';

const stub = globalThis.cockpitStub;
beforeEach(() => stub.reset());

// What lsblk of util-linux 2.42 prints, of the columns that are used here: for an image-based host with composefs
// as /, for a server with LVM in LUKS on a RAID, and for a virtual machine
const IMAGE = JSON.parse(`[
    { "name": "loop0", "type": "loop", "size": 1245184, "fstype": "squashfs", "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": false, "rm": false, "tran": null },
    { "name": "loop2", "type": "loop", "size": 1073741824, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": false, "rm": false, "tran": null, "children": [
        { "name": "loop2p1", "type": "part", "size": 268435456, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": false, "rm": false, "tran": null },
        { "name": "loop2p2", "type": "part", "size": 803209216, "fstype": "ext4", "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": false, "rm": false, "tran": null }
    ] },
    { "name": "sr0", "type": "rom", "size": 1073741312, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": "Optical Drive", "rota": false, "rm": true, "tran": "usb" },
    { "name": "nvme0n1", "type": "disk", "size": 1024209543168, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": "EXAMPLE SSD 1TB", "rota": false, "rm": false, "tran": "nvme", "children": [
        { "name": "nvme0n1p1", "type": "part", "size": 1048576, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": false, "rm": false, "tran": "nvme" },
        { "name": "nvme0n1p2", "type": "part", "size": 2147483648, "fstype": "vfat", "label": "EFI-SYSTEM", "mountpoints": ["/boot"], "fssize": 2143272960, "fsused": 220073984, "model": null, "rota": false, "rm": false, "tran": "nvme" },
        { "name": "nvme0n1p3", "type": "part", "size": 1022059610112, "fstype": "ext4", "label": "root", "mountpoints": ["/var/lib/containers/storage/overlay", "/var", "/etc", "/sysroot"], "fssize": 1005880381440, "fsused": 861230571520, "model": null, "rota": false, "rm": false, "tran": "nvme" }
    ] }
]`);

const SERVER = JSON.parse(`[
    { "name": "sda", "type": "disk", "size": 4000787030016, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": "EXAMPLE HD4000", "rota": true, "rm": false, "tran": null, "children": [
        { "name": "sda1", "type": "part", "size": 1073741824, "fstype": "vfat", "label": "EFI", "mountpoints": ["/boot/efi"], "fssize": 1071624192, "fsused": 21432483, "model": null, "rota": true, "rm": false, "tran": null },
        { "name": "sda2", "type": "part", "size": 3999000000000, "fstype": "linux_raid_member", "label": "server:0", "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": null, "children": [
            { "name": "md0", "type": "raid1", "size": 3998800000000, "fstype": "crypto_LUKS", "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": null, "children": [
                { "name": "luks-data", "type": "crypt", "size": 3998699999744, "fstype": "LVM2_member", "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": null, "children": [
                    { "name": "vg-root", "type": "lvm", "size": 107374182400, "fstype": "xfs", "label": "root", "mountpoints": ["/"], "fssize": 107305443328, "fsused": 32191632998, "model": null, "rota": true, "rm": false, "tran": null },
                    { "name": "vg-data", "type": "lvm", "size": 3221225472000, "fstype": "xfs", "label": null, "mountpoints": ["/srv"], "fssize": 3219652608000, "fsused": 3090866503680, "model": null, "rota": true, "rm": false, "tran": null }
                ] }
            ] }
        ] }
    ] },
    { "name": "sdb", "type": "disk", "size": 4000787030016, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": "EXAMPLE HD4000", "rota": true, "rm": false, "tran": null, "children": [
        { "name": "sdb1", "type": "part", "size": 3999000000000, "fstype": "linux_raid_member", "label": "server:0", "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": null, "children": [
            { "name": "md0", "type": "raid1", "size": 3998800000000, "fstype": "crypto_LUKS", "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": null, "children": [
                { "name": "luks-data", "type": "crypt", "size": 3998699999744, "fstype": "LVM2_member", "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": null, "children": [
                    { "name": "vg-root", "type": "lvm", "size": 107374182400, "fstype": "xfs", "label": "root", "mountpoints": ["/"], "fssize": 107305443328, "fsused": 32191632998, "model": null, "rota": true, "rm": false, "tran": null },
                    { "name": "vg-data", "type": "lvm", "size": 3221225472000, "fstype": "xfs", "label": null, "mountpoints": ["/srv"], "fssize": 3219652608000, "fsused": 3090866503680, "model": null, "rota": true, "rm": false, "tran": null }
                ] }
            ] }
        ] }
    ] },
    { "name": "sdc", "type": "disk", "size": 33285996544, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": "EXAMPLE Stick", "rota": true, "rm": true, "tran": null, "children": [
        { "name": "sdc1", "type": "part", "size": 33284947968, "fstype": "exfat", "label": "PHOTOS", "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": true, "tran": null }
    ] },
    { "name": "zram0", "type": "disk", "size": 8589934592, "fstype": "swap", "label": "zram0", "mountpoints": ["[SWAP]"], "fssize": null, "fsused": null, "model": null, "rota": false, "rm": false, "tran": null }
]`);

const VM = JSON.parse(`[
    { "name": "vda", "type": "disk", "size": 42949672960, "fstype": null, "label": null, "mountpoints": [], "fssize": null, "fsused": null, "model": null, "rota": true, "rm": false, "tran": "virtio", "children": [
        { "name": "vda1", "type": "part", "size": 1073741824, "fstype": "vfat", "label": null, "mountpoints": ["/boot/efi"], "fssize": 1071624192, "fsused": 21432483, "model": null, "rota": true, "rm": false, "tran": "virtio" },
        { "name": "vda2", "type": "part", "size": 41873833984, "fstype": "btrfs", "label": "fedora", "mountpoints": ["/home", "/"], "fssize": 41873833984, "fsused": 6281075097, "model": null, "rota": true, "rm": false, "tran": "virtio" }
    ] }
]`);

const json = blockdevices => JSON.stringify({ blockdevices });
const tree = devices => devices.map(d => "  ".repeat(d.depth) + d.name);
const only = (devices, name) => devices.find(d => d.name == name);

describe("the tree of lsblk", () => {
    test("of an image-based host, without the loop devices that nothing here uses", () => {
        const devices = parseDevices(json(IMAGE));
        assert.deepEqual(tree(devices), ["nvme0n1", "  nvme0n1p1", "  nvme0n1p2", "  nvme0n1p3", "sr0"]);
        const root = only(devices, "nvme0n1p3");
        assert.deepEqual(root.mountpoints, ["/etc", "/sysroot", "/var", "/var/lib/containers/storage/overlay"]);
        assert.deepEqual([root.size, root.fstype, root.label, root.fssize], [1022059610112, "ext4", "root", 1005880381440]);
        assert.deepEqual(only(devices, "nvme0n1p1").mountpoints, []);
    });

    test("with a RAID below each of its disks", () => {
        const devices = parseDevices(json(SERVER));
        assert.deepEqual(tree(devices), [
            "sda", "  sda1", "  sda2", "    md0", "      luks-data", "        vg-root", "        vg-data",
            "sdb", "  sdb1", "    md0", "      luks-data", "        vg-root", "        vg-data",
            "sdc", "  sdc1", "zram0"]);
        assert.equal(new Set(devices.map(d => d.id)).size, devices.length);
        assert.deepEqual(only(devices, "zram0").mountpoints, ["[SWAP]"]);
    });

    test("with a loop device that is mounted", () => {
        const loop = { ...IMAGE[0], mountpoints: ["/mnt"] };
        assert.deepEqual(tree(parseDevices(json([loop, { ...loop, name: "loop9", mountpoints: [null] }]))), ["loop0"]);
        assert.deepEqual(parseDevices(json([{ ...loop, mountpoints: ["/mnt", null, "/mnt"] }]))[0].mountpoints, ["/mnt"]);
        const [first, second] = IMAGE[1].children;
        const partitioned = { ...IMAGE[1], children: [first, { ...second, mountpoints: ["/mnt"] }] };
        assert.deepEqual(tree(parseDevices(json([partitioned]))), ["loop2", "  loop2p1", "  loop2p2"]);
    });

    test("with the disks first, and loop devices and optical drives last", () => {
        const names = [["loop0", "loop"], ["md1", "raid1"], ["sda", "disk"], ["sr0", "rom"], ["vda", "disk"]];
        const devices = names.map(([name, type]) => ({ name, type, size: 1, mountpoints: ["/mnt"] }));
        assert.deepEqual(tree(parseDevices(json(devices))), ["sda", "vda", "md1", "loop0", "sr0"]);
    });

    test("without any device", () => assert.deepEqual(parseDevices(json([])), []));

    test("of an lsblk that lacks columns", () => {
        const [disk, part] = parseDevices(json([{ name: "sda", type: "disk", size: 5, model: "EXAMPLE", children: [{ name: "sda1", type: "part", size: 4 }] }]));
        assert.deepEqual([part.name, part.depth, part.mountpoints], ["sda1", 1, []]);
        assert.equal(deviceKind(disk), "disk");
    });
});

test("what kind of disk it is", () => {
    const kinds = devices => Object.fromEntries(parseDevices(json(devices)).map(d => [d.name, deviceKind(d)]));
    assert.deepEqual(kinds(IMAGE), {
        sr0: "rom", nvme0n1: "ssd", nvme0n1p1: "part", nvme0n1p2: "part", nvme0n1p3: "part",
    });
    const server = kinds(SERVER);
    assert.deepEqual([server.sda, server.sdc, server.zram0, server.md0, server["luks-data"], server["vg-root"]], ["hdd", "removable", "disk", "raid1", "crypt", "lvm"]);
    assert.equal(kinds(VM).vda, "disk");
    assert.equal(deviceKind({ type: "disk", model: "EXAMPLE", rota: true, rm: false, tran: "usb" }), "removable");
});

// findmnt of util-linux 2.42 with --nofsroot
const SHARES = JSON.stringify({
    filesystems: [
        { target: "/var/mnt/media", source: "192.0.2.10:/srv/media", fstype: "nfs4", size: 8000000000000, used: 7700000000000 },
        { target: "/var/mnt/host share", source: "share", fstype: "virtiofs", size: null, used: null },
        { target: "/srv/films", source: "192.0.2.10:/srv/media", fstype: "nfs4", size: 8000000000000, used: 7700000000000 },
    ]
});

test("a share is one row, with all places where it is mounted", () => {
    const [media, share, ...more] = parseShares(SHARES);
    assert.deepEqual([media.name, media.mountpoints, media.size, media.fsused, deviceKind(media)],
                     ["192.0.2.10:/srv/media", ["/srv/films", "/var/mnt/media"], 8000000000000, 7700000000000, "share"]);
    assert.deepEqual([share.name, share.fstype, share.mountpoints, share.size, share.fssize], ["share", "virtiofs", ["/var/mnt/host share"], 0, null]);
    assert.deepEqual(more, []);
});

describe("reading them", () => {
    const UNSIZED = SHARES.replaceAll(/,"size":\w+,"used":\w+/g, "");
    // the size is only asked for within a limit
    const findmnt = sized => stub.onSpawn(argv => argv[0] == "timeout" ? sized : argv[0] == "findmnt" ? UNSIZED : undefined);

    test("lsblk is asked for all columns that it has, and no column by name", async () => {
        stub.onSpawn(() => json(VM));
        assert.deepEqual(tree(await readDevices()), ["vda", "  vda1", "  vda2"]);
        assert.deepEqual(stub.spawns, [{ argv: ["lsblk", "--json", "--bytes", "--output-all"], options: { superuser: "try", err: "message" } }]);
    });

    test("an lsblk that fails is a problem", async () => {
        stub.onSpawn(() => stub.fail({ exit_status: 1, message: "lsblk: no sysfs" }));
        await assert.rejects(readDevices(), /no sysfs/);
    });

    test("the health of the disks that say something about it", async () => {
        // smartctl 7.5: one that passes, one that fails, one that sleeps, one that did not answer in time, a virtual one
        stub.onSpawn(() => [
            '{"smartctl":{"exit_status":0},"device":{"name":"/dev/nvme0n1","type":"nvme"},"smart_status":{"passed":true,"nvme":{"value":0}}}', "",
            '{"smartctl":{"exit_status":8},"device":{"name":"/dev/sda","type":"sat"},"smart_status":{"passed":false}}', "",
            '{"smartctl":{"exit_status":0},"device":{"name":"/dev/sdb","type":"sat"},"power_mode":{"ata_value":0}}', "",
            "",
            '{"smartctl":{"messages":[{"string":"/dev/vda: Unable to detect device type","severity":"error"}],"exit_status":1}}', "", "",
        ].join("\n"));
        assert.deepEqual([...await readHealth(["nvme0n1", "sda", "sdb", "sdc", "vda"])], [["nvme0n1", true], ["sda", false]]);
        assert.deepEqual(stub.spawns[0].argv.slice(3), ["sh", "nvme0n1", "sda", "sdb", "sdc", "vda"]);
        assert.match(stub.spawns[0].argv[2], /--nocheck=standby,0 /);
    });

    test("no health without smartctl", async () => {
        stub.onSpawn(() => "missing\n");
        assert.equal(await readHealth(["sda", "sdb"]), null);
    });

    test("no health without administrative access", async () => {
        stub.onSpawn(() => "\n\n");
        assert.equal((await readHealth(["sda", "sdb"])).size, 0);
    });

    test("shares with their sizes", async () => {
        findmnt(SHARES);
        assert.deepEqual(await readShares(), parseShares(SHARES));
        assert.ok(stub.spawns.every(s => s.options.superuser == "try"));
    });

    test("findmnt fails when there are no shares, and is not asked again", async () => {
        stub.onSpawn(() => stub.fail({ exit_status: 1 }));
        assert.deepEqual(await readShares(), []);
        assert.equal(stub.spawns.length, 1);
    });

    test("a server that does not answer leaves out the sizes only", async () => {
        findmnt(stub.fail({ exit_status: 124 }));
        const media = only(await readShares(), "192.0.2.10:/srv/media");
        assert.deepEqual([media.size, media.fssize, media.fsused, media.mountpoints.length], [0, null, null, 2]);
    });

    test("the disks do not wait for a server for which nothing ends the wait", async () => {
        findmnt(new Promise(() => {}));
        stub.onSpawn(argv => argv[0] == "lsblk" ? json(VM) : undefined);
        const shares = readShares();
        assert.equal((await Promise.race([shares, readDevices()])).length, 3);
    });
});
