/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The program that backs virtual machines up and restores them.  It runs here
 * for real in a temporary directory, with stand-ins for restic, systemd,
 * the mount namespace and QEMU.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

const PROGRAM = new URL("../../packaging/cockpit-machined-backup", import.meta.url).pathname;
const IMAGE = "root/var/lib/machines/web.raw";
const DISK = "root/var/lib/cockpit-machined/disks/web/disk1.raw";
const DATA = "root/var/lib/cockpit-machined/backup";
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const SETTINGS = {
    repository: "sftp:backup@192.0.2.7:/srv/backup",
    host: "host1",
    env: [],
    exclude: [],
    schedule: null,
    keep: { last: 3, daily: 7, weekly: 0, monthly: 0 },
    password: "a password",
    create: true,
};

/* "answers" holds exit codes by command, "less" how many bytes a backup lacks,
 * and "during" what happens while a backup runs */
const RESTIC = `
DIR=\${0%/bin/restic}
[ "$1 $2 $3" = "--json --retry-lock 10m" ] || exit 99
shift 3
echo "$*" >> "$DIR/restic"
if [ -e "$DIR/answers/$1" ]; then exit "$(cat "$DIR/answers/$1")"; fi
case $1 in
cat) echo '{"version":2,"id":"repository1"}';;
backup)
    [ "$(cat "$RESTIC_PASSWORD_FILE")" = "a password" ] || exit 12
    echo "a line of plain text"
    echo '{"message_type":"status","percent_done":0.5}'
    [ ! -e "$DIR/during" ] || . "$DIR/during"
    size=$(find . -type f -printf '%s\\n' | awk '{ s += $1 } END { print s }')
    rm -rf "$DIR/store"; cp -r . "$DIR/store"
    echo "{\\"message_type\\":\\"summary\\",\\"snapshot_id\\":\\"0123456789abcdef\\",\\"data_added_packed\\":5,\\"total_bytes_processed\\":$((size - $(cat "$DIR/less")))}"
    ;;
snapshots)
    other=',{"id":"1","time":"","hostname":"h","tags":["mine"]}'
    case "$*" in *--latest*) other=;; esac
    echo '[{"id":"'"$(cat "$DIR/newest")"'","time":"2026-01-02T03:04:05Z","hostname":"host1","tags":["vm-web","off"]}'"$other]"
    ;;
dump) cat "$DIR/store$3";;
restore) cp -r "$DIR/store/\${2#*:/}/." "$4"; echo '{"message_type":"summary"}';;
esac
`;
/* Each disk is copied onto its place */
const UNSHARE = `
while [ "$1" != sh ]; do shift; done; shift
while [ "$1" != -- ]; do cp "$1" "$2"; shift 2; done; shift
exec "$@"
`;
const SYSTEMCTL = `
echo "$*" >> "$DIR/systemctl"
case "$*" in
*ActiveState*backup.service) cat "$DIR/service";;
*ActiveState*) cat "$DIR/state";;
*MainPID*) cat "$DIR/pid";;
esac
`;
const BUSCTL = `
case "$*" in
*LoadUnit*) echo '{"type":"o","data":["/unit"]}';;
*) echo "{\\"type\\":\\"\\",\\"data\\":[[\\"systemd-vmspawn\\",$(cat "$DIR/argv"),false,0,0,0,0,0,0,0]]}";;
esac
`;

describe("the program for backups", () => {
    let dir;
    const file = name => path.join(dir, name);
    const write = (name, content) => {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), content);
    };
    const read = name => fs.readFileSync(file(name), "utf8");
    const json = name => JSON.parse(read(name));
    const exists = name => fs.existsSync(file(name));
    const restic = () => exists("restic")
        ? read("restic").trim()
                .split("\n")
        : [];
    const run = (command, { args = [], input = "" } = {}) => new Promise(resolve => {
        const child = spawn("python3", ["-I", PROGRAM, "--root", file("root"), command, ...args],
                            { env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir } });
        let [stdout, stderr] = ["", ""];
        child.stdout.on("data", data => { stdout += data });
        child.stderr.on("data", data => { stderr += data });
        child.on("close", status => {
            assert.doesNotMatch(stderr, /Traceback/, stderr);
            resolve({ status, answer: stdout ? JSON.parse(stdout) : null });
        });
        child.stdin.end(input);
    });
    const setup = (more = {}) => run("setup", { input: JSON.stringify({ ...SETTINGS, ...more }) });
    const start = async (...tags) => {
        assert.equal((await run("start", { args: tags })).status, 0);
        return (await run("run")).status;
    };
    const guest = () => json(DATA + "/state.json").guests["vm-web"];

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-"));
        fs.mkdirSync(file("bin"));
        for (const [name, script] of Object.entries({ restic: RESTIC, unshare: UNSHARE, systemctl: SYSTEMCTL, busctl: BUSCTL }))
            fs.writeFileSync(file("bin/" + name), "#!/bin/sh\n" + script, { mode: 0o755 });
        write("state", "inactive\n");
        write("service", "inactive\n");
        write("less", "0");
        write("newest", "0123456789abcdef");
        write("root/etc/machine-id", "00112233445566778899aabbccddeeff\n");
        write(IMAGE, "the image");
        write(IMAGE + ".efinvramstate", "efi");
        write(IMAGE + ".tpmstate/tpm2", "tpm");
        write(DISK, "a disk");
        write("root/etc/systemd/system/systemd-vmspawn@web.service.d/50-cockpit.conf", "[Service]\n");
        write("root/etc/systemd/network/50-cockpit-vm-web@2.network", "Bridge=br0\n");
        write("argv", JSON.stringify(["systemd-vmspawn", "--machine=web", "--extra-drive=raw:scsi-cd:/srv/a.iso", "--extra-drive=raw:/dev/sdx", "--extra-drive=raw:" + file(DISK)]));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true }));

    test("a VM that is shut off is backed up, and restored under another name", async () => {
        assert.equal((await setup()).status, 0);
        assert.deepEqual(restic(), ["init", "cat config"]);
        assert.equal(fs.statSync(file("root/etc/systemd/system/cockpit-machined-backup.service")).mode & 0o777, 0o644);
        assert.equal(await start(), 0);
        const { code, how, leftOut, snapshot } = guest();
        assert.deepEqual({ code, how, leftOut, snapshot }, { code: null, how: "off", leftOut: ["/dev/sdx"], snapshot: "0123456789abcdef" });
        assert.ok(restic().includes("backup --host host1 --tag vm-web --tag off --group-by host,tags ."));
        assert.ok(restic().includes("forget --host host1 --tag vm-web --group-by  --keep-last=3 --keep-daily=7"));
        assert.deepEqual((await run("list")).answer.map(b => [b.id, b.guest, b.how]), [["0123456789abcdef", "vm-web", "off"]]);

        const { answer } = await run("show", { args: ["0123456789abcdef"] });
        assert.equal(answer.name, "web");
        assert.deepEqual(Object.keys(answer.config).sort(), ["50-cockpit-vm-web@2.network", "50-cockpit.conf"]);
        assert.equal((await run("restore", { args: ["0123456789abcdef", "web2"] })).status, 0);
        for (const [from, to] of [[IMAGE, IMAGE.replace("web", "web2")], [DISK, DISK.replace("web", "web2")]])
            assert.equal(read(to), read(from));
        assert.equal(read("root/var/lib/machines/web2.raw.efinvramstate"), "efi");
        assert.equal(read("root/var/lib/machines/web2.raw.tpmstate/tpm2"), "tpm");
        assert.deepEqual(fs.readdirSync(file("root/var/lib/machines")).filter(f => f.startsWith(".")), []);
        const mode = name => fs.statSync(file(name)).mode & 0o777;
        assert.deepEqual([mode("root/var/lib/cockpit-machined/disks/web2"), mode("root/var/lib/machines/web2.raw")], [0o700, 0o600]);
    });

    test("a restored VM starts at boot only when that is asked for, and once it is there", async () => {
        await setup();
        await start();
        const restore = (...args) => run("restore", { args: ["0123456789abcdef", ...args] });
        assert.equal((await restore("web2", "--now")).answer.code, "SETTINGS");
        assert.equal((await restore("web2")).status, 0);
        assert.doesNotMatch(read("systemctl"), /^enable/m);
        assert.equal((await restore("web3", "autostart")).status, 0);
        assert.match(read("systemctl"), /^enable machines\.target systemd-vmspawn@web3\.service$/m);
        write("bin/systemctl", read("bin/systemctl") + "exit 1\n");
        assert.equal((await restore("web4", "autostart")).answer.code, "AUTOSTART");
        assert.equal(exists("root/var/lib/machines/web4.raw"), true);
        assert.deepEqual(fs.readdirSync(file("root/var/lib/machines")).filter(f => f.startsWith(".")), []);
    });

    test("only a run in which all are good is reported as such", async () => {
        const reported = () => read("systemctl").split("\n")
                .filter(line => line == "start --no-block cockpit-machined-notify@good.service").length;
        await setup();
        assert.equal(await start(), 0);
        assert.equal(reported(), 1);
        assert.equal(await start("vm-web"), 0);
        // nothing is due
        assert.equal((await run("run")).status, 0);
        write("less", "3");
        assert.equal(await start(), 1);
        assert.equal(reported(), 1);
    });

    test("only files and directories come out of a backup", async () => {
        await setup();
        await start();
        fs.symlinkSync("/etc/passwd", file("store/image/efinvramstate2"));
        assert.equal((await run("restore", { args: ["0123456789abcdef", "web2"] })).answer.code, "FORMAT");
        assert.equal(exists("root/var/lib/machines/web2.raw"), false);
        write("store/guest.json", " ".repeat(17 * 1024 ** 2));
        assert.equal((await run("show", { args: ["0123456789abcdef"] })).answer.code, "FORMAT");
        write("store/guest.json", "[]");
        assert.equal((await run("show", { args: ["0123456789abcdef"] })).answer.code, "ERROR");
    });

    test("what is restored never mixes with a VM that was made meanwhile", async () => {
        await setup();
        await start();
        const script = read("bin/restic");
        write("bin/restic", script.replace("restore) ", `restore) echo new > "$DIR/root/var/lib/machines/web2.raw"; `));
        assert.equal((await run("restore", { args: ["0123456789abcdef", "web2"] })).answer.code, "EXISTS");
        assert.equal(read("root/var/lib/machines/web2.raw"), "new\n");
        assert.equal(exists("root/var/lib/machines/web2.raw.efinvramstate"), false);
        assert.deepEqual(fs.readdirSync(file("root/var/lib/cockpit-machined/disks")), ["web"]);
    });

    test("a VM whose disks are in use elsewhere, or are not the usual ones, is not backed up", async () => {
        await setup();
        write("root/run/systemd/machines/web", "");
        assert.equal(await start(), 1);
        assert.equal(guest().code, "OTHER_UNIT");
        fs.rmSync(file("root/run/systemd/machines/web"));
        write("argv", JSON.stringify(["systemd-vmspawn", "--machine=web", "--image=/srv/other.raw"]));
        assert.equal(await start(), 1);
        assert.equal(guest().code, "OTHER_IMAGE");
        assert.ok(!restic().some(line => line.startsWith("backup")));
    });

    test("with a wrong clock nothing is deleted, and with a server that refuses it all are backed up", async () => {
        await setup();
        write("root/var/lib/machines/db.raw", "another");
        write("newest", "fedcba9876543210");
        assert.equal(await start(), 1);
        assert.equal(json(DATA + "/state.json").problem.code, "CLOCK");
        assert.ok(restic().includes("prune"));
        assert.ok(!restic().some(line => line.includes("--keep-")));
        write("newest", "0123456789abcdef");
        write("answers/forget", "1");
        fs.rmSync(file("restic"));
        assert.equal(await start(), 1);
        assert.equal(restic().filter(line => line.startsWith("backup")).length, 2);
        assert.equal(json(DATA + "/state.json").problem.code, "RESTIC");
        assert.deepEqual(Object.values(json(DATA + "/state.json").guests).map(g => g.code), [null, null]);
    });

    test("only a VM that is there can be asked for, and nothing changes during a run", async () => {
        await setup();
        for (const tag of ["web", "vm-other"])
            assert.equal((await run("start", { args: [tag] })).answer.code, "SETTINGS");
        write("service", "activating\n");
        write("root/run/cockpit-machined/backup/progress.json", "{}");
        fs.utimesSync(file("root/run/cockpit-machined/backup/progress.json"), 1, Date.now() / 1000 - 100);
        assert.equal(Math.round((await run("status")).answer.progress.still / 10), 10);
        assert.equal((await run("start")).answer.code, "RUNNING");
        assert.equal((await setup({ repository: "/srv/other" })).answer.code, "RUNNING");
        // set up again just after a run has started
        write("service", "inactive\n");
        write("during", `sed -i s/repository1/another/ '${file(DATA + "/config.json")}'; echo '{}' > '${file(DATA + "/state.json")}'`);
        await start();
        assert.deepEqual(json(DATA + "/state.json"), {});
    });

    test("a VM that is there is never replaced, and a restore that fails leaves nothing", async () => {
        await setup();
        await start();
        assert.equal((await run("restore", { args: ["0123456789abcdef", "web"] })).answer.code, "EXISTS");
        write("store/image/disk.raw", "cut off");
        assert.equal((await run("restore", { args: ["0123456789abcdef", "web2"] })).answer.code, "INCOMPLETE");
        assert.deepEqual(fs.readdirSync(file("root/var/lib/machines")).filter(f => /web2|cockpit/.test(f)), []);
        assert.deepEqual(fs.readdirSync(file("root/var/lib/cockpit-machined/disks")), ["web"]);
    });

    test("a backup from elsewhere cannot name files outside of its place", async () => {
        await setup();
        await start();
        for (const bad of ["../../etc/passwd", "disks/../../x", "image/other", "disks/..", "disks/.", "/etc/passwd"]) {
            write("store/guest.json", JSON.stringify({ format: 1, files: [{ file: bad, size: 1, allocated: 1, mode: 0o644 }] }));
            assert.equal((await run("restore", { args: ["0123456789abcdef", "web2"] })).answer.code, "FORMAT", bad);
        }
        write("store/guest.json", JSON.stringify({ format: 2, files: [] }));
        assert.equal((await run("show", { args: ["0123456789abcdef"] })).answer.code, "FORMAT");
        write("store/guest.json", JSON.stringify({ format: 1, files: [{ file: "image/disk.raw", size: 9, allocated: 1 }] }));
        for (const [id, name] of [["--target=/", "web2"], ["0123456789abcdef", "../x"], ["0123456789abcdef", "-x/"]])
            assert.equal((await run("restore", { args: [id, name] })).answer.code, "SETTINGS");
    });

    test("what is not complete does not count as a backup, and is dropped", async () => {
        await setup();
        write("less", "3");
        assert.equal(await start(), 1);
        assert.equal(guest().code, "INCOMPLETE");
        assert.equal(guest().good, undefined);
        assert.ok(restic().includes("forget 0123456789abcdef"));
        assert.ok(!restic().some(line => line.includes("--keep-")));
    });

    test("a VM that was used meanwhile is tried once more", async () => {
        await setup();
        write("during", `echo more >> '${file(IMAGE)}'`);
        assert.equal(await start(), 1);
        assert.equal(guest().code, "CHANGED");
        assert.equal(restic().filter(line => line.startsWith("backup")).length, 2);
        // started while restic was finishing: what it made is not kept
        fs.rmSync(file("restic"));
        write("during", `trap '' TERM; echo active > '${file("state")}'`);
        assert.equal(await start("vm-web"), 1);
        assert.ok(restic().includes("forget 0123456789abcdef"));
        write("answers/forget", "1");
        write("state", "inactive\n");
        assert.equal(await start("vm-web"), 1);
        assert.deepEqual((await run("list")).answer, []);
    });

    test("a place that is empty, locked or not ours is never written to", async () => {
        await setup();
        for (const [status, code] of [[10, "MISSING"], [12, "PASSWORD"], [11, "LOCKED"], [1, "RESTIC"]]) {
            write("answers/cat", String(status));
            assert.equal(await start(), 1);
            assert.equal(json(DATA + "/state.json").problem.code, code);
        }
        fs.rmSync(file("answers/cat"));
        write(DATA + "/config.json", JSON.stringify({ ...json(DATA + "/config.json"), id: "another" }));
        await start();
        assert.equal(json(DATA + "/state.json").problem.code, "OTHER");
        assert.equal(restic().filter(line => line.startsWith("init")).length, 1);
        assert.ok(!restic().some(line => line.startsWith("backup")));
    });

    test("a schedule runs once when it is due, and again after a run that was cut short", async () => {
        const schedule = { time: "02:00", days: DAYS };
        await setup({ schedule });
        assert.ok(read("systemctl").includes("enable cockpit-machined-backup.timer"));
        assert.match(read("root/etc/systemd/system/cockpit-machined-backup.timer"), /\nOnCalendar=Mon,Tue,Wed,Thu,Fri,Sat,Sun \*-\*-\* 02:00:00\n/);
        const backups = () => restic().filter(line => line.startsWith("backup")).length;
        // not at once
        assert.equal((await run("run")).status, 0);
        assert.equal(backups(), 0);
        const state = json(DATA + "/state.json");
        write(DATA + "/state.json", JSON.stringify({ ...state, slot: state.slot - 24 * 3600 }));
        assert.equal((await run("run")).status, 0);
        assert.equal(backups(), 1);
        assert.equal((await run("run")).status, 0);
        assert.equal(backups(), 1);
        assert.equal(restic().filter(line => /^(prune|check)/.test(line)).length, 2);
        // the guest has its backup, only the end of the run is missing
        write(DATA + "/state.json", JSON.stringify({ ...json(DATA + "/state.json"), slot: state.slot - 24 * 3600 }));
        assert.equal((await run("run")).status, 0);
        assert.equal(backups(), 1);
    });

    test("settings that would become something else in a unit are refused", async () => {
        const bad = [
            { repository: "" }, { repository: "/srv/a\nExecStart=/bin/sh" }, { repository: "backup" }, { repository: "../x:y" }, { repository: "local:" + file(DATA + "/repository") }, { repository: file(DATA + "/repository") }, { host: "" },
            { password: " a password" },
            { env: ["A=b\nC"] }, { env: ["not a variable"] }, { schedule: { time: "2:00", days: ["Mon"] } }, { schedule: { time: "02:00", days: [] } },
            { schedule: { time: "02:00", days: ["Mon\n"] } }, { keep: { last: -1, daily: 0, weekly: 0, monthly: 0 } },
        ];
        for (const more of bad)
            assert.equal((await setup(more)).answer.code, "SETTINGS", JSON.stringify(more));
        assert.equal(exists(DATA + "/config.json"), false);
        await setup({ repository: "/srv/my %backup's" });
        assert.match(read("root/etc/systemd/system/cockpit-machined-backup.service"), /\nWantsMountsFor="\/srv\/my %%backup's"\n/);
    });

    test("other settings keep the password, another place needs one, and off forgets it", async () => {
        await setup();
        assert.equal((await setup({ password: "", create: false, exclude: ["vm-web"] })).status, 0);
        assert.equal(read(DATA + "/password"), "a password\n");
        assert.equal(fs.statSync(file(DATA + "/password")).mode & 0o777, 0o600);
        assert.equal(await start(), 0);
        assert.ok(!restic().some(line => line.startsWith("backup")));
        assert.equal((await setup({ password: "", create: false, repository: "/other" })).answer.code, "PASSWORD");
        write("answers/cat", "12");
        assert.equal((await setup({ password: "wrong", create: false })).answer.code, "PASSWORD");
        assert.equal(read(DATA + "/password"), "a password\n");
        assert.equal((await run("off")).status, 0);
        assert.equal(exists(DATA), false);
        assert.equal(exists("root/etc/systemd/system/cockpit-machined-backup.service"), false);
        assert.equal((await run("start")).answer.code, "NOT_SET_UP");
    });

    describe("a VM that runs", () => {
        let server, machine, asked, nodes, exports, jobs;
        /* As much of QEMU as the program needs.  A file that it exports has what the disk has. */
        const qemu = {
            "query-named-block-nodes": () => [...nodes].map(([name, size]) => ({ "node-name": name, image: { "virtual-size": size } })),
            "query-block-exports": () => [...exports].map(id => ({ id })),
            "query-jobs": () => [...jobs].map(([id, status]) => ({ id, status })),
            "blockdev-add": a => { nodes.set(a["node-name"], 1) },
            "blockdev-del": a => { nodes.delete(a["node-name"]) },
            transaction: a => { for (const { data } of a.actions) jobs.set(data["job-id"], "running"); },
            "block-export-add": a => {
                exports.add(a.id);
                fs.copyFileSync(a.id.endsWith("-0") ? file(IMAGE) : file(DISK), a.mountpoint);
            },
            "block-export-del": a => { exports.delete(a.id) },
            "block-job-cancel": a => { jobs.set(a.device, "concluded") },
            "job-dismiss": a => { jobs.delete(a.id) },
        };

        beforeEach(async () => {
            [asked, exports, jobs] = [[], new Set(), new Map()];
            nodes = new Map([["vmspawn-0-storage", 9], ["vmspawn-1-storage", 500], ["vmspawn-2-storage", 6]]);
            machine = spawn("python3", ["-c", "import time; time.sleep(60)", "--machine=web", "--extra-drive=raw:scsi-cd:/srv/a.iso", "--extra-drive=raw:" + file(DISK)]);
            write("pid", String(machine.pid));
            write("state", "active\n");
            fs.mkdirSync(file("root/run/cockpit-vm-web"), { recursive: true });
            server = net.createServer(socket => {
                socket.write('{"QMP":{}}\n');
                socket.on("error", () => null);
                socket.on("data", data => {
                    for (const line of String(data).trim()
                            .split("\n")) {
                        const { execute, arguments: args } = JSON.parse(line);
                        asked.push({ execute, args });
                        socket.write('{"event":"JOB_STATUS_CHANGE"}\n' + JSON.stringify({ return: qemu[execute]?.(args) ?? {} }) + "\n");
                    }
                });
            });
            await new Promise(resolve => { server.listen(file("root/run/cockpit-vm-web/qmp"), resolve) });
        });
        afterEach(() => { machine.kill(); server.close() });
        const clean = () => {
            assert.deepEqual([...nodes.keys()], ["vmspawn-0-storage", "vmspawn-1-storage", "vmspawn-2-storage"]);
            assert.deepEqual([exports.size, jobs.size], [0, 0]);
        };

        test("its disks are read as they were at one moment, and QEMU is left as it was", async () => {
            await setup();
            assert.equal(await start(), 0);
            assert.equal(guest().how, "running");
            assert.equal(read("store/image/disk.raw"), "the image");
            assert.equal(read("store/disks/disk1.raw"), "a disk");
            const [{ args: { actions } }, ...others] = asked.filter(({ execute }) => execute == "transaction");
            assert.equal(others.length, 0);
            assert.deepEqual(actions.map(({ data }) => [data.device, data.sync, data["on-cbw-error"]]),
                             [["vmspawn-0-storage", "none", "break-snapshot"], ["vmspawn-2-storage", "none", "break-snapshot"]]);
            assert.deepEqual(asked.filter(({ args }) => args?.driver == "snapshot-access").map(({ args }) => args.file),
                             ["cockpit-backup-0-cbw", "cockpit-backup-2-cbw"]);
            assert.ok(asked.filter(({ execute }) => execute == "block-export-add").every(({ args }) => !args.writable));
            clean();
        });

        test("what a run has left that was killed is taken back", async () => {
            await setup();
            nodes.set("cockpit-backup-0", 1).set("cockpit-backup-0-cow", 1);
            exports.add("cockpit-backup-0");
            jobs.set("cockpit-backup-0", "running");
            assert.equal((await run("cleanup")).status, 0);
            clean();
        });

        test("one whose disks are not those of its files is not backed up, one that ends is", async () => {
            await setup();
            nodes.set("vmspawn-0-storage", 10);
            assert.equal(await start(), 1);
            assert.equal(guest().code, "QEMU");
            nodes.set("vmspawn-0-storage", 9);
            clean();
            // shut down during its backup: once more, as one that is off
            write("during", `echo inactive > '${file("state")}'`);
            assert.equal(await start(), 0);
            assert.deepEqual([guest().how, restic().filter(line => line.startsWith("backup")).length], ["off", 2]);
        });

        test("one from before there were backups has to be started again first", async () => {
            await setup();
            fs.rmSync(file("root/run/cockpit-vm-web/qmp"));
            assert.equal(await start(), 1);
            assert.equal(guest().code, "RESTART_NEEDED");
        });
    });
});
