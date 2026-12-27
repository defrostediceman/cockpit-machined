/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The script that copies the disks of a virtual machine.  It runs here for
 * real in a temporary directory, with a stand-in for systemctl.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
    BUSY, IN_USE, MISSING, NOT_LARGER, NO_SPACE, OTHER_KEYS, SCRIPT, getFreeSpace, snapshotId, vmGrowDisk, vmSnapshotCreate, vmSnapshotDelete,
    vmSnapshotRestore, vmSnapshots, vmSnapshotsForget,
} from '../../src/machinedApi/vmstorage.ts';

const stub = globalThis.cockpitStub;
const ID = "20261225T113000Z";

describe("the script", () => {
    let dir;
    const file = name => path.join(dir, name);
    const write = (name, content) => {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), content);
    };
    const read = name => fs.readFileSync(file(name), "utf8");
    const program = (name, content) => fs.writeFileSync(file("bin/" + name), "#!/bin/sh\n" + content, { mode: 0o755 });
    const run = (action, ...args) => {
        const { status, stderr } = spawnSync("/bin/sh", ["-c", SCRIPT, "sh", action, "web", file("machines"), file("disks"),
            file("snapshots"), file("units"), ...args],
                                             { encoding: "utf8", env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir } });
        assert.ok(status !== null && status !== 2, stderr);
        return status;
    };
    /* nothing temporary stays, and the VM can start again */
    const assertClean = () => {
        const left = spawnSync("find", [dir, "-name", ".*", "-o", "-name", "*busy*"], { encoding: "utf8" }).stdout;
        assert.equal(left, "");
        assert.ok(!fs.existsSync(file("units/systemd-vmspawn@web.service.d")));
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmstorage-"));
        fs.mkdirSync(file("bin"));
        write("state", "inactive\n");
        write("command", "{ path=systemd-vmspawn ; argv[]=systemd-vmspawn --machine=web ; }\n");
        write("machines/web.raw", "image 1");
        write("machines/web.raw.efinvramstate", "efi 1");
        write("machines/web.raw.tpmstate/tpm", "tpm 1");
        write("disks/web/disk1.raw", "disk 1");
        program("systemctl", '[ "$1" != show ] || { [ "$3" = ActiveState ] && cat "$DIR/state" || cat "$DIR/command"; }');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true }));

    test("a snapshot is restored with all disks, EFI variables and the TPM", () => {
        assert.equal(run("create", ID, "before the update", "disk1.raw"), 0);
        assertClean();
        assert.equal(read(`snapshots/web/${ID}/description`), "before the update\n");
        write("machines/web.raw", "image 2, which is longer");
        write("machines/web.raw.efinvramstate", "efi 2");
        write("machines/web.raw.tpmstate/tpm", "tpm 2");
        write("machines/web.raw.tpmstate/new", "new");
        write("disks/web/disk1.raw", "disk 2");
        write("disks/web/disk2.raw", "added later");
        assert.equal(run("restore", ID), 0);
        assertClean();
        assert.equal(read("machines/web.raw"), "image 1");
        assert.equal(read("machines/web.raw.efinvramstate"), "efi 1");
        assert.deepEqual(fs.readdirSync(file("machines/web.raw.tpmstate")), ["tpm"]);
        assert.equal(read("machines/web.raw.tpmstate/tpm"), "tpm 1");
        assert.equal(read("disks/web/disk1.raw"), "disk 1");
        assert.equal(read("disks/web/disk2.raw"), "added later");
        // and can be restored again
        write("machines/web.raw", "image 3");
        assert.equal(run("restore", ID), 0);
        assert.equal(read("machines/web.raw"), "image 1");
    });

    test("a snapshot with other keys for Secure Boot than the VM has is not restored", () => {
        const on = "{ argv[]=systemd-vmspawn --firmware-features=secure-boot,enrolled-keys --machine=web ; }\n";
        const off = "{ argv[]=systemd-vmspawn --machine=web ; }\n";
        assert.equal(run("create", ID, ""), 0);
        write("command", on);
        assert.equal(run("restore", ID), OTHER_KEYS);
        assert.equal(run("create", "20261225T120000Z", ""), 0);
        assert.equal(run("restore", "20261225T120000Z"), 0);
        write("command", off);
        assert.equal(run("restore", "20261225T120000Z"), OTHER_KEYS);
        // this is how to leave a feature out
        write("command", "{ argv[]=systemd-vmspawn --firmware-features=secure-boot,~enrolled-keys --machine=web ; }\n");
        assert.equal(run("restore", "20261225T120000Z"), OTHER_KEYS);
        assert.equal(run("restore", ID), 0);
        assertClean();
    });

    test("the VM is kept from starting while its disks are copied", () => {
        program("sync", 'cat "$DIR"/units/*/90-cockpit-busy.conf > "$DIR/seen"');
        assert.equal(run("create", ID, ""), 0);
        assert.equal(read("seen"), `[Unit]\nAssertPathExists=!${file("units/systemd-vmspawn@web.service.d/90-cockpit-busy.conf")}\n`);
    });

    test("a running VM is left to the program", () => {
        program("cockpit-machined-helper", 'printf "%s\\n" "$@" > "$DIR/asked"; exit 98');
        write("state", "active\n");
        assert.equal(run("create", ID, "before the update", "disk1.raw"), BUSY);
        assert.equal(read("asked"), "backup\nsnapshot\nweb\nbefore the update\n");
        assert.equal(run("grow", file("disks/web/disk1.raw"), "100000"), BUSY);
        assert.equal(read("asked"), `backup\ngrow\nweb\n${file("disks/web/disk1.raw")}\n100000\n`);
        assert.equal(fs.statSync(file("disks/web/disk1.raw")).size, 6);
        assertClean();
    });

    test("one that runs is not restored, and one that starts or stops is refused", () => {
        run("create", ID, "");
        write("state", "active");
        assert.equal(run("restore", ID), IN_USE);
        for (const state of ["activating", "deactivating", ""]) {
            write("state", state);
            assert.equal(run("create", "20261225T120000Z", ""), IN_USE);
            assert.equal(run("restore", ID), IN_USE);
            assert.equal(run("grow", file("machines/web.raw"), "100000"), IN_USE);
        }
        assertClean();
        assert.deepEqual(fs.readdirSync(file("snapshots/web")), [ID]);
    });

    test("a disk that another program has open is refused", async () => {
        run("create", ID, "", "disk1.raw");
        const other = spawn("sleep", ["60"], { stdio: [fs.openSync(file("disks/web/disk1.raw"), "r"), "ignore", "ignore"] });
        try {
            assert.equal(run("create", "20261225T120000Z", "", "disk1.raw"), IN_USE);
            assert.equal(run("restore", ID), IN_USE);
            assert.equal(run("grow", file("disks/web/disk1.raw"), "100000"), IN_USE);
        } finally {
            other.kill("SIGKILL");
        }
        assertClean();
    });

    test("nothing changes when there is no room", () => {
        assert.equal(run("create", ID, "", "disk1.raw"), 0);
        write("machines/web.raw", "image 2");
        program("cp", 'case " $* " in *" --reflink=always "*) exit 1 ;; esac; exec /usr/bin/cp "$@"');
        program("df", "echo Avail; echo 1000");
        assert.equal(run("create", "20261225T120000Z", "", "disk1.raw"), NO_SPACE);
        assert.equal(run("restore", ID), NO_SPACE);
        assertClean();
        assert.equal(read("machines/web.raw"), "image 2");
        assert.deepEqual(fs.readdirSync(file("snapshots/web")), [ID]);
    });

    test("nothing changes when a copy fails halfway", () => {
        run("create", ID, "", "disk1.raw");
        write("machines/web.raw", "image 2");
        program("cp", 'case "$*" in *disk1.raw*) exit 1 ;; esac; exec /usr/bin/cp "$@"');
        assert.equal(run("restore", ID), 1);
        assert.equal(run("create", "20261225T120000Z", "", "disk1.raw"), 1);
        assertClean();
        assert.equal(read("machines/web.raw"), "image 2");
        assert.deepEqual(fs.readdirSync(file("snapshots/web")), [ID]);
    });

    test("what a crash left of an earlier copy is removed", () => {
        write("snapshots/web/.20261224T100000Z/image", "half");
        write("machines/.web.raw.cockpit-image", "half");
        write("disks/web/.cockpit-disk1.raw", "half");
        assert.equal(run("create", ID, ""), 0);
        assertClean();
        assert.deepEqual(fs.readdirSync(file("snapshots/web")), [ID]);
    });

    test("what is not there is not copied", () => {
        assert.equal(run("restore", ID), MISSING);
        assert.equal(run("create", ID, "", "gone.raw"), MISSING);
        fs.rmSync(file("machines/web.raw"));
        assert.equal(run("create", ID, ""), MISSING);
        assertClean();
    });

    test("a disk only becomes larger", () => {
        assert.equal(run("grow", file("machines/web.raw"), "4096"), 0);
        assert.equal(fs.statSync(file("machines/web.raw")).size, 4096);
        assert.ok(read("machines/web.raw").startsWith("image 1"));
        assert.equal(run("grow", file("machines/web.raw"), "4096"), NOT_LARGER);
        assert.equal(run("grow", file("machines/web.raw"), "10"), NOT_LARGER);
        assert.equal(fs.statSync(file("machines/web.raw")).size, 4096);
        assertClean();
    });
});

describe("the requests", () => {
    beforeEach(() => stub.reset());

    test("a snapshot is made by a unit on the host", async () => {
        stub.onSpawn(() => "");
        await vmSnapshotCreate("web", " two\nlines ", ["disk1.raw"], new Date("2026-12-25T11:30:00.123Z"));
        const { argv } = stub.spawns[0];
        assert.ok(argv.includes("--unit=cockpit-machined-storage-web.service"));
        assert.ok(argv.includes("--wait"));
        assert.deepEqual(argv.slice(-3), [ID, "two lines", "disk1.raw"]);
    });

    test("the list has the latest first and skips what is not a snapshot", async () => {
        stub.onSpawn(() => `${ID} 2048 before the update\n20261225T120000Z 4 \nlost+found 4 x\n`);
        assert.deepEqual(await vmSnapshots("web"), [
            { id: "20261225T120000Z", size: 4096, description: "", created: Date.UTC(2026, 11, 25, 12) },
            { id: ID, size: 2097152, description: "before the update", created: Date.UTC(2026, 11, 25, 11, 30) },
        ]);
        assert.equal(snapshotId(new Date("2026-12-25T11:30:00.123Z")), ID);
    });

    test("other paths are refused", async () => {
        for (const [name, id] of [["../x", ID], ["web", ".."], ["web", ""], ["", ID]]) {
            await assert.rejects(vmSnapshotDelete(name, id));
            await assert.rejects(vmSnapshotRestore(name, id));
        }
        await assert.rejects(vmSnapshotsForget(".."));
        await assert.rejects(vmGrowDisk("web", "/var/lib/machines/other.raw", 1));
        assert.equal(stub.spawns.length, 0);
    });

    test("errors are explained", async () => {
        stub.onSpawn(() => stub.fail({ exit_status: NO_SPACE, message: "exited" }));
        await assert.rejects(vmSnapshotCreate("web", "", []), /not enough free space/);
        // those of the program as well
        const codes = /^var statuses = (.*)$/m.exec(fs.readFileSync(new URL("../../programs/cockpit-machined-helper/main.go", import.meta.url), "utf8"))[1];
        for (const [, status] of codes.matchAll(/: (\d+)/g)) {
            stub.onSpawn(() => stub.fail({ exit_status: +status, message: "exited" }));
            await assert.rejects(vmSnapshotCreate("web", "", []), ({ message }) => message != "exited");
        }
    });
});

describe("free space", () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmstorage-"));
        stub.reset();
    });
    afterEach(() => fs.rmSync(dir, { recursive: true }));
    // the command runs for real, with a stand-in for df when there is one
    const real = () => stub.onSpawn(argv => {
        const { status, stdout, stderr } = spawnSync(argv[0], argv.slice(1),
                                                     { encoding: "utf8", env: { ...process.env, DIR: dir, PATH: dir + ":" + process.env.PATH } });
        return status == 0 ? stdout : stub.fail({ exit_status: status, message: stderr });
    });

    test("is that of the closest directory that is there", async () => {
        fs.writeFileSync(path.join(dir, "df"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$DIR/args"\necho "      Avail"; echo "5368709120"\n', { mode: 0o755 });
        real();
        const asked = () => fs.readFileSync(path.join(dir, "args"), "utf8").trim()
                .split("\n")
                .pop();
        assert.equal(await getFreeSpace(path.join(dir, "disks/a b/disk1.raw")), 5 * 1024 ** 3);
        assert.equal(asked(), dir);
        fs.writeFileSync(path.join(dir, "web.raw"), "");
        await getFreeSpace(path.join(dir, "web.raw"));
        assert.equal(asked(), path.join(dir, "web.raw"));
        await getFreeSpace("/nonexistent/web");
        assert.equal(asked(), "/");
    });

    test("is a number of bytes", async () => {
        real();
        const { bavail, bsize } = fs.statfsSync(dir);
        const free = await getFreeSpace(dir);
        // others write to it as well
        assert.ok(Math.abs(free - bavail * bsize) < 1024 ** 3, String(free));
    });
});
