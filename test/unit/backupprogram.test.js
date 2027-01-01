/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The program that backs virtual machines and containers up and restores them.
 * It runs here for real in a temporary directory, with stand-ins for restic,
 * systemd, podman, the mount namespace and QEMU.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

// of "just programs"
const PROGRAM = new URL("../../bin/cockpit-machined-helper", import.meta.url).pathname;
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
 * and "during" what happens while a backup runs, or a restore of a container */
const RESTIC = `
export DIR=\${0%/bin/restic}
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
    rm -rf "$DIR/store"; cp -a . "$DIR/store"
    id=0123456789abcdef
    case "$*" in *"--tag live"*) id=1111111111111111;; esac
    echo "{\\"message_type\\":\\"summary\\",\\"snapshot_id\\":\\"$id\\",\\"data_added_packed\\":5,\\"total_bytes_processed\\":$((size - $(cat "$DIR/less")))}"
    if [ "$(cat "$DIR/unread")" = "$id" ]; then
        echo '{"message_type":"error","error":{"message":"/srv/a: '"$(cat "$DIR/reason")"'"},"during":"archival","item":"/srv/a"}' >&2
        echo '{"message_type":"error","error":{"message":"/srv/b: no such file or directory"},"during":"archival","item":"/srv/b"}' >&2
        echo '{"message_type":"exit_error","code":3,"message":"Warning: at least one source file could not be read"}' >&2
        exit 3
    fi
    ;;
snapshots)
    other=',{"id":"1","time":"","hostname":"h","tags":["mine"]}'
    case "$*" in *--latest*) other=;; esac
    echo '[{"id":"'"$(cat "$DIR/newest")"'","time":"2026-01-02T03:04:05Z","hostname":"host1","tags":["vm-web","off"]}'"$other]"
    ;;
dump) cat "$DIR/store$3";;
restore)
    if [ "$5" = --include ]; then
        [ ! -e "$DIR/during" ] || sh "$DIR/during" "$@"
        mkdir "$4"; cp -a "$DIR/store/\${2#*:/}$6" "$4/"; exit
    fi
    cp -r "$DIR/store/\${2#*:/}/." "$4"; echo '{"message_type":"summary"}';;
esac
`;
/* Each disk is copied onto its place */
const UNSHARE = `
while [ "$1" != sh ]; do shift; done; shift
while [ "$1" != -- ]; do [ "$1" -ef "$3" ] || exit 99; if [ -d "$1" ]; then cp -a "$1/." "$2"; else cp -a "$1" "$2"; fi; shift 3; done; shift
exec "$@"
`;
const SYSTEMCTL = `
echo "$*" >> "$DIR/systemctl"
case "$*" in
*InvocationID*)
    for unit; do
        case $unit in
        systemd-nspawn@*) printf 'ActiveState=%s\nInvocationID=1\nControlGroup=/web\n\n' "$(cat "$DIR/state")";;
        *.service) printf 'LoadState=%s\nActiveState=active\nInvocationID=%s\n' "$(cat "$DIR/loaded")" "$(cat "$DIR/started")"; printf 'SourcePath=%s\n\n' "$DIR/root/etc/containers/systemd/app.kube";;
        esac
    done;;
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
/* "containers" is what podman inspect prints.  Without --format, that has the environment as well. */
const PODMAN = `
echo "$*" >> "$DIR/podman"
if [ -e "$DIR/answers/podman-$1" ]; then exit "$(cat "$DIR/answers/podman-$1")"; fi
case "$*" in
*status=paused*) [ ! -e "$DIR/paused" ] || echo c1;;
ps*) [ ! -s "$DIR/containers" ] || echo c1;;
"inspect --format "*Env*|"inspect c1"*) echo '{"Env":["PASSWORD=secret"]}';;
inspect*) cat "$DIR/containers";;
pause*) touch "$DIR/paused";;
unpause*) rm -f "$DIR/paused";;
"volume create"*) mkdir -p "$DIR/root/volumes/$5/_data";;
esac
`;
/* Root has one container at most, "of-root" */
const SYSTEMD_RUN = `
echo "$*" >> "$DIR/systemd-run"
if [ "$1" != --user ]; then
    case "$*" in */podman" ps"*) [ ! -e "$DIR/of-root" ] || echo r1;; *) cat "$DIR/of-root";; esac
    exit 0
fi
while [ "\${1##*/}" != podman ]; do shift; done
exec "$@"
`;
const FINDMNT = `
case "$*" in *TARGET*/disk*) echo /disk;; *TARGET*) echo /;; */share*) echo "192.0.2.7:/srv nfs4";; *) echo "/dev/sda1 ext4";; esac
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
        const child = spawn(PROGRAM, ["--root", file("root"), "backup", command, ...args],
                            { env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir } });
        let [stdout, stderr] = ["", ""];
        child.stdout.on("data", data => { stdout += data });
        child.stderr.on("data", data => { stderr += data });
        child.on("close", status => {
            assert.doesNotMatch(stderr, /^(panic|fatal error):/m, stderr);
            resolve({ status, answer: stdout ? JSON.parse(stdout) : null });
        });
        // it may refuse and exit before it reads this
        child.stdin.on("error", () => {});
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
        write("unread", "");
        write("reason", "no such file or directory");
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
        assert.deepEqual(restic(), ["init", "unlock", "cat config"]);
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
        write("store/guest.json", " ".repeat(2 * 1024 ** 2));
        assert.equal((await run("show", { args: ["0123456789abcdef"] })).answer.code, "FORMAT");
        write("store/guest.json", "[]");
        assert.equal((await run("show", { args: ["0123456789abcdef"] })).answer.code, "ERROR");
    });

    test("what is restored never mixes with a VM that was made meanwhile", async () => {
        await setup();
        await start();
        const script = read("bin/restic");
        write("bin/restic", script.replace("restore)", `restore) echo new > "$DIR/root/var/lib/machines/web2.raw"; `));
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

    test("VMs are in the order of their names, and not of their files", async () => {
        for (const name of ["web.old", "web-db", "Web"])
            write(`root/var/lib/machines/${name}.raw`, "another");
        assert.deepEqual((await run("status")).answer.guests, ["vm-Web", "vm-web", "vm-web-db", "vm-web.old"]);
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

    test("a command that waits for its settings can be stopped", async () => {
        for (const command of ["backup", "notify"]) {
            const child = spawn(PROGRAM, ["--root", file("root"), command, "setup"], { stdio: ["pipe", "ignore", "ignore"] });
            const ended = new Promise(resolve => { child.on("close", resolve) });
            await new Promise(resolve => { setTimeout(resolve, 200) });
            child.kill();
            assert.notEqual(await ended, 0);
        }
    });

    test("a place that is empty, locked or not ours is never written to", async () => {
        await setup();
        for (const [status, code] of [[10, "MISSING"], [12, "PASSWORD"], [11, "LOCKED"], [1, "RESTIC"]]) {
            write("answers/cat", String(status));
            assert.equal(await start(), 1);
            assert.equal(json(DATA + "/state.json").problem.code, code);
        }
        fs.rmSync(file("answers/cat"));
        fs.writeFileSync(file("bin/restic"), "#!/bin/sh\nkill -9 $$", { mode: 0o755 });
        assert.equal(await start(), 1);
        assert.deepEqual(json(DATA + "/state.json").problem, { code: "RESTIC", detail: "signal: killed" });
        fs.writeFileSync(file("bin/restic"), "#!/bin/sh\n" + RESTIC);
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

    test("a device is unused when it can be opened for this alone", async () => {
        assert.equal((await run("unused", { args: ["/dev/null"] })).status, 0);
        assert.equal((await run("unused", { args: [file("missing")] })).status, 1);
    });

    describe("a VM that runs", () => {
        let server, machine, asked, nodes, exports, jobs, unseen, status, broken, resumed, busy, slow;
        /* As much of QEMU as the program needs.  A file that it exports has what the disk has. */
        const qemu = {
            "query-named-block-nodes": () => [...nodes].map(([name, size]) => ({ "node-name": name, image: { "virtual-size": size } })),
            "query-block-exports": () => [...exports].map(id => ({ id })),
            "query-jobs": () => [...jobs].map(([id, status]) => ({ id, status, ...(status == "concluded" && broken ? { error: "No space left on device" } : {}) })),
            "query-status": () => ({ running: status == "running" }),
            stop: () => { status = resumed ? "running" : "paused" },
            cont: () => { status = "running" },
            block_resize: a => { nodes.set(a["node-name"], a.size) },
            "blockdev-mirror": a => { jobs.set(a["job-id"], broken ? "concluded" : "ready") },
            "blockdev-add": a => { nodes.set(a["node-name"], 1) },
            "blockdev-del": a => { nodes.delete(a["node-name"]) },
            transaction: a => { for (const { data } of a.actions) jobs.set(data["job-id"], "running"); },
            "block-export-add": a => {
                exports.add(a.id);
                if (a.id != unseen)
                    fs.copyFileSync(a.id.endsWith("-0") ? file(IMAGE) : file(DISK), a.mountpoint);
            },
            "block-export-del": a => { exports.delete(a.id) },
            "block-job-cancel": a => { jobs.set(a.device, "concluded") },
            "job-dismiss": a => { jobs.delete(a.id) },
        };

        beforeEach(async () => {
            [asked, exports, jobs, unseen] = [[], new Set(), new Map(), null];
            [status, broken, resumed, busy, slow] = ["running", false, false, 0, null];
            nodes = new Map([["vmspawn-0-storage", 9], ["vmspawn-1-storage", 500], ["vmspawn-2-storage", 6]]);
            machine = spawn("python3", ["-c", "import time; time.sleep(60)", "--machine=web", "--extra-drive=raw:scsi-cd:/srv/a.iso", "--extra-drive=raw:" + file(DISK)]);
            write("pid", String(machine.pid));
            write("state", "active\n");
            fs.mkdirSync(file("root/run/cockpit-vm-web"), { recursive: true });
            server = net.createServer(socket => {
                socket.on("error", () => null);
                // QEMU answers one at a time
                if (busy-- > 0)
                    return;
                socket.write('{"QMP":{}}\n');
                socket.on("data", data => {
                    for (const line of String(data).trim()
                            .split("\n")) {
                        const { execute, arguments: args } = JSON.parse(line);
                        asked.push({ execute, args });
                        const answer = '{"event":"JOB_STATUS_CHANGE"}\n' + JSON.stringify({ return: qemu[execute]?.(args) ?? {} }) + "\n";
                        setTimeout(() => socket.write(answer), execute == slow ? 3000 : 0);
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

        test("another VM that gives wrong answers does not keep it from its backup", async () => {
            await setup();
            fs.mkdirSync(file("root/run/cockpit-vm-other"));
            const other = net.createServer(socket => {
                socket.write('{"QMP":{}}\n');
                socket.on("data", () => socket.write('{"return":{}}\n'));
            });
            await new Promise(resolve => { other.listen(file("root/run/cockpit-vm-other/qmp"), resolve) });
            assert.equal(await start(), 0);
            other.close();
            assert.equal(guest().code, null);
        });

        test("one whose disks are not those of its files is not backed up, one that ends is", async () => {
            await setup();
            nodes.set("vmspawn-0-storage", 10);
            assert.equal(await start(), 1);
            assert.equal(guest().code, "QEMU");
            nodes.set("vmspawn-0-storage", 9);
            clean();
            // shut down during its backup, long after the last answer of QEMU: once more, as one that is off
            write("during", `grep -q inactive '${file("state")}' || { sleep 3; echo inactive > '${file("state")}'; }`);
            assert.equal(await start(), 0);
            assert.deepEqual([guest().how, restic().filter(line => line.startsWith("backup")).length], ["off", 2]);
        });

        test("one whose disks cannot be seen here is not backed up, and an empty file is never taken for a disk", async () => {
            await setup();
            for (unseen of ["cockpit-backup-0", "cockpit-backup-2"]) {
                assert.equal(await start(), 1);
                assert.equal(guest().code, "SANDBOX");
                assert.equal(guest().good, undefined);
                assert.ok(!restic().some(line => line.startsWith("backup")));
                clean();
            }
            unseen = null;
            assert.equal(await start(), 0);
            assert.equal(guest().code, null);
        });

        const SNAPSHOTS = "root/var/lib/cockpit-machined/snapshots/web";
        const cp = reflinks => fs.writeFileSync(file("bin/cp"), `#!/bin/sh
echo "cp $*" >> "$DIR/copied"
case " $* " in *" --reflink=always "*) ${reflinks ? 'shift 2; set -- -a "$@"' : "exit 1"} ;; esac
exec /usr/bin/cp "$@"
`, { mode: 0o755 });
        const order = () => asked.map(({ execute }) => execute).filter(name => ["blockdev-mirror", "stop", "block-job-cancel", "cont"].includes(name));

        test("a snapshot of it where files cannot share data", async () => {
            cp(false);
            assert.equal((await run("snapshot", { args: ["web", "before the update"] })).status, 0);
            const [id, ...others] = fs.readdirSync(file(SNAPSHOTS));
            assert.match(id, /^\d{8}T\d{6}Z$/);
            assert.equal(others.length, 0);
            assert.deepEqual(fs.readdirSync(file(`${SNAPSHOTS}/${id}`)).sort(), ["description", "disks", "efinvramstate", "image", "tpmstate"]);
            assert.equal(read(`${SNAPSHOTS}/${id}/description`), "before the update\n");
            assert.equal(fs.statSync(file(`${SNAPSHOTS}/${id}/disks/disk1.raw`)).size, 6);
            assert.deepEqual(asked.filter(({ execute }) => execute == "blockdev-mirror").map(({ args }) => args.device), ["vmspawn-0-storage", "vmspawn-2-storage"]);
            assert.deepEqual(order(), ["blockdev-mirror", "blockdev-mirror", "stop", "block-job-cancel", "block-job-cancel", "cont"]);
            clean();
        });

        test("a snapshot of it where they can", async () => {
            cp(true);
            assert.equal((await run("snapshot", { args: ["web", ""] })).status, 0);
            assert.deepEqual(order(), ["stop", "cont"]);
            const [id] = fs.readdirSync(file(SNAPSHOTS));
            assert.equal(read(`${SNAPSHOTS}/${id}/image`), "the image");
            assert.equal(read(`${SNAPSHOTS}/${id}/disks/disk1.raw`), "a disk");
        });

        test("one that is paused already stays so", async () => {
            cp(true);
            status = "paused";
            assert.equal((await run("snapshot", { args: ["web", ""] })).status, 0);
            assert.deepEqual(order(), []);
        });

        test("nothing is left of a snapshot that fails", async () => {
            cp(false);
            broken = true;
            assert.deepEqual((await run("snapshot", { args: ["web", ""] })).answer, { code: "QEMU", detail: "No space left on device" });
            assert.deepEqual(fs.readdirSync(file(SNAPSHOTS)), []);
            assert.equal(order().includes("stop"), false);
            clean();
        });

        test("one that is resumed while its disks are copied has no snapshot", async () => {
            for (const reflinks of [false, true]) {
                cp(reflinks);
                resumed = true;
                assert.equal((await run("snapshot", { args: ["web", ""] })).status, 100);
                assert.deepEqual(fs.readdirSync(file(SNAPSHOTS)), []);
                clean();
            }
        });

        test("one whose snapshot is being made is backed up a little later", async () => {
            await setup();
            // for what an earlier run has left, for its backup, and for what that has left
            busy = 3;
            assert.equal(await start(), 0);
            assert.deepEqual([guest().code, guest().how], [null, "running"]);
            clean();
        });

        test("its disks only become larger", async () => {
            const grow = async (path, size) => (await run("grow", { args: ["web", path, size] })).status;
            assert.equal(await grow(file(DISK), "4096"), 0);
            assert.deepEqual(asked.at(-1), { execute: "block_resize", args: { "node-name": "vmspawn-2-storage", size: 4096 } });
            assert.equal(await grow(file(DISK), "4096"), 95);
            assert.equal(await grow(file(DISK), "10"), 95);
            assert.equal(await grow("/srv/a.iso", "8192"), 92);
            assert.equal(asked.filter(({ execute }) => execute == "block_resize").length, 1);
        });

        test("growing a disk can be stopped while QEMU does not answer", async () => {
            for (slow of ["query-block-exports", "block_resize"]) {
                const child = spawn(PROGRAM, ["--root", file("root"), "backup", "grow", "web", file(DISK), "4096"],
                                    { env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir }, stdio: "ignore" });
                const ended = new Promise(resolve => { child.on("close", resolve) });
                while (asked.at(-1)?.execute != slow)
                    await new Promise(resolve => { setTimeout(resolve, 20) });
                child.kill();
                assert.equal(await ended, 1);
            }
            assert.equal(asked.filter(({ execute }) => execute == "block_resize").length, 1);
        });

        test("one from before there were backups has to be started again first", async () => {
            await setup();
            fs.rmSync(file("root/run/cockpit-vm-web/qmp"));
            assert.equal(await start(), 1);
            assert.equal(guest().code, "RESTART_NEEDED");
        });
    });

    describe("a container", () => {
        const RUN = "root/run/cockpit-machined/backup";
        const FREEZE = "root/sys/fs/cgroup/web/payload/cgroup.freeze";
        const ID = "0123456789abcdef";
        const TAG = "podman-app@" + os.userInfo().username;
        const APP = "root/srv/app";
        const VOLUME = "root/volumes/data/_data";
        const layer = "root/var/lib/machines/.oci-sha256:aaa";
        const result = tag => json(DATA + "/state.json").guests[tag];
        const how = tag => (({ code, how, snapshot }) => [code, how, snapshot])(result(tag));
        const contents = () => json("store/guest.json");
        const data = () => contents().paths.filter(({ kind }) => kind == "data")
                .map(({ path }) => path);
        const backups = () => restic().filter(line => line.startsWith("backup"));
        const HELD = `${RUN}/held-${process.getuid()}.json`;
        const inspected = lines => lines.map(line => JSON.stringify({
            id: "c1", unit: "app.service", status: "running", cgroup: "/app", image: "registry.example.com/app:1", digest: "sha256:1", mounts: [], ...line,
        }) + "\n").join("");
        const podman = (...lines) => write("containers", inspected(lines));
        const mount = (source, more = {}) => ({ Type: "bind", Source: file(source), RW: true, ...more });
        const begin = async () => {
            await setup({ exclude: ["vm-web"], containers: true });
            return (await run("look")).answer.containers;
        };
        const isPaused = () => exists("paused") || read(FREEZE).trim() == "1";
        const restore = () => run("restore", { args: [ID] });

        beforeEach(async () => {
            for (const [name, script] of Object.entries({ podman: PODMAN, "systemd-run": SYSTEMD_RUN, findmnt: FINDMNT }))
                fs.writeFileSync(file("bin/" + name), "#!/bin/sh\n" + script, { mode: 0o755 });
            write("loaded", "loaded");
            write("started", "1");
            write("containers", "");
            write(FREEZE, "0\n");
            write(FREEZE.replace("freeze", "events"), "populated 1\nfrozen 1\n");
            write("root/sys/fs/cgroup/app/cgroup.procs", "42\n");
            write("root/etc/systemd/nspawn/web.nspawn",
                  `# Written by cockpit-machined\n# cockpit-machined-image=alpine\n\n[Files]\nBind=${file("root/srv/web")}:/data\nBindReadOnly=${file("root/srv/media")}:/media\n`);
            write("root/etc/systemd/system/systemd-nspawn@web.service.d/50-cockpit.conf", "[Service]\n");
            write("root/var/lib/cockpit-machined/images/alpine", "registry.example.com/alpine\nno\n");
            write("root/var/lib/machines/web.mstack/rw/etc/motd", "hello");
            write(layer + "/bin/sh", "a shell");
            fs.symlinkSync("../.oci-sha256:aaa", file("root/var/lib/machines/web.mstack/layer@0"));
            write("root/srv/web/index.html", "a page");
            write("root/srv/media/film", "a film");
            // of another tool
            write("root/etc/systemd/nspawn/other.nspawn", "[Exec]\n");
            fs.mkdirSync(file("root/var/lib/machines/other"));

            write("root/etc/containers/systemd/app.kube", `[Kube]\nYaml="app.yaml" \\\n  more.yaml\nConfigMap=map.yaml\nEnvironmentFile=%h/not-there\nEnvironmentFile=${file(APP)}/db\n`);
            write("root/etc/containers/systemd/app.yaml", "kind: Pod\r\n");
            fs.chmodSync(file("root/etc/containers/systemd/app.yaml"), 0o640);
            fs.mkdirSync(file(`root/run/user/${process.getuid()}/libpod`), { recursive: true });
            write("root/etc/containers/systemd/more.yaml", "");
            write("root/etc/containers/systemd/map.yaml", "");
            write(APP + "/db", "some rows");
            write(VOLUME + "/file", "in a volume");
        });

        test("without a word on them in an old configuration, no container is touched or listed", async () => {
            podman({ mounts: [mount(APP)] });
            await setup();
            assert.equal("containers" in json(DATA + "/config.json"), false);
            assert.equal(await start(), 0);
            assert.deepEqual((await run("status")).answer.guests, ["vm-web"]);
            assert.deepEqual(Object.keys(json(DATA + "/state.json").guests), ["vm-web"]);
            assert.deepEqual([exists("podman"), exists("systemd-run"), read(FREEZE)], [false, false, "0\n"]);
            assert.equal((await run("start", { args: ["ct-web"] })).answer.code, "SETTINGS");
            assert.equal((await setup({ containers: "yes" })).answer.code, "SETTINGS");
        });

        test("one of systemd-nspawn that is off is saved with its layers, directories and settings, and restored", async () => {
            await begin();
            assert.equal(await start("ct-web"), 0);
            assert.deepEqual(how("ct-web"), [null, "off", ID]);
            assert.deepEqual(result("ct-web").leftOut, [file("root/srv/media")]);
            assert.deepEqual(backups(), [`backup --host host1 --tag ct-web --tag off --group-by host,tags --parent ${ID} .`]);
            assert.deepEqual((await run("status")).answer.guests, ["vm-web", "ct-web"]);

            const { answer } = await run("show", { args: [ID] });
            assert.deepEqual(answer.paths.map(({ path, volume, kind, target }) => [path, volume, kind, target]), [
                [file("root/var/lib/machines/web.mstack"), null, "data", file("root/var/lib/machines/web.mstack.restored-01234567")],
                [file(layer), null, "layer", null],
                [file("root/srv/web"), null, "data", file("root/srv/web.restored-01234567")],
                [file("root/etc/systemd/nspawn/web.nspawn"), null, "settings", null],
                [file("root/etc/systemd/system/systemd-nspawn@web.service.d/50-cockpit.conf"), null, "settings", null],
                [file("root/var/lib/cockpit-machined/images/alpine"), null, "settings", null],
            ]);

            // beside what is there
            write("root/srv/web/index.html", "a newer page");
            assert.equal((await restore()).status, 0);
            assert.deepEqual([read("root/srv/web/index.html"), read("root/srv/web.restored-01234567/index.html")], ["a newer page", "a page"]);
            assert.equal(restic().filter(line => line.startsWith("restore")).length, 2);
            assert.deepEqual((await restore()).answer, { code: "THERE", detail: file("root/var/lib/machines/web.mstack.restored-01234567") });

            // on a host that has nothing
            for (const name of ["root/var/lib/machines", "root/srv", "root/etc/systemd/nspawn", "root/etc/systemd/system/systemd-nspawn@web.service.d"])
                fs.rmSync(file(name), { recursive: true });
            fs.mkdirSync(file("root/srv/web"), { recursive: true });
            assert.equal((await restore()).status, 0);
            assert.equal(read("root/srv/web/index.html"), "a page");
            assert.equal(read(layer + "/bin/sh"), "a shell");
            assert.equal(fs.readlinkSync(file("root/var/lib/machines/web.mstack/layer@0")), "../.oci-sha256:aaa");
            assert.match(read("root/etc/systemd/nspawn/web.nspawn"), /^# Written by cockpit-machined\n/);
            assert.equal(read("root/etc/systemd/system/systemd-nspawn@web.service.d/50-cockpit.conf"), "[Service]\n");
            assert.equal(fs.statSync(file("root/etc/systemd/nspawn")).mode & 0o777, 0o755);
            assert.match(read("systemctl"), /^daemon-reload$/m);
            assert.deepEqual(fs.readdirSync(file("root/var/lib/machines")).sort(), [".oci-sha256:aaa", "web.mstack"]);
            assert.deepEqual(fs.readdirSync(file("root/srv")), ["web"]);
            assert.doesNotMatch(read("systemctl"), /^(start|stop|restart|enable) .*nspawn/m);
        });

        test("one of systemd-nspawn that runs is frozen for the second pass only", async () => {
            await begin();
            write("state", "active\n");
            write("during", `echo "$* $(cat '${file(FREEZE)}')" >> "$DIR/passes"`);
            assert.equal(await start("ct-web"), 0);
            assert.deepEqual(how("ct-web"), [null, "paused", ID]);
            assert.deepEqual(read("passes").trim()
                    .split("\n")
                    .map(line => line.replace(/^.*ct-web --tag (\w+).*--parent (\w+) \. /, "$1 $2 ")), [`live ${ID} 0`, "paused 1111111111111111 1"]);
            assert.equal(read(FREEZE), "0");
            assert.equal(exists(RUN + "/held-0.json"), false);
            // the first pass is of no more use
            assert.ok(restic().includes("forget 1111111111111111"));
            // a file that was deleted during the first pass does no harm, and one that cannot be read in the second does
            write("unread", "1111111111111111");
            assert.equal(await start("ct-web"), 0);
            write("unread", ID);
            assert.equal(await start("ct-web"), 1);
            assert.deepEqual([result("ct-web").code, read(FREEZE)], ["INCOMPLETE", "0"]);
            // nor is a backup kept that lacks a file which is there
            write("unread", "1111111111111111");
            write("reason", "input/output error");
            assert.equal(await start("ct-web"), 1);
            assert.deepEqual([result("ct-web").code, result("ct-web").detail], ["INCOMPLETE", "/srv/a: input/output error"]);
        });

        test("a service of podman is found by its unit, paused, and remembered when it is stopped", async () => {
            podman({ mounts: [mount(APP), mount(VOLUME, { Type: "volume", Name: "data" }), mount("root/srv/media", { RW: false }), { Type: "tmpfs", Source: "", RW: true }] },
                   { id: "c2", status: "exited", mounts: [mount(APP + "/db"), mount("root/srv/key")] });
            write("root/srv/key", "a file");
            fs.chmodSync(file("root/srv/key"), 0o640);
            const answer = await begin();
            assert.deepEqual(Object.keys(answer), ["ct-web", TAG]);
            assert.deepEqual(answer[TAG].paths.map(({ path, volume, size }) => [path, volume, size > 0]), [[file(APP), null, true], [file(VOLUME), "data", true], [file("root/srv/key"), null, true]]);
            assert.deepEqual(answer[TAG].leftOut, [file("root/srv/media")]);
            assert.deepEqual((await run("status")).answer.state.seen[TAG].paths[0], { path: file(APP), volume: null, kind: "data" });
            assert.match(read("systemd-run"), new RegExp(`^--user -M ${os.userInfo().username}@ --pipe --wait --collect --quiet /.*/podman ps`, "m"));

            assert.equal(await start(TAG), 0);
            assert.deepEqual(how(TAG), [null, "paused", ID]);
            assert.match(read("podman"), /^pause c1\nunpause c1\n/m);
            assert.equal(isPaused(), false);
            assert.deepEqual(contents().images, [{ name: "registry.example.com/app:1", digest: "sha256:1" }]);
            const text = "root/etc/containers/systemd/app.yaml";
            assert.deepEqual(contents().paths.filter(({ kind }) => kind == "settings").map(({ path }) => path), ["app.kube", "app.yaml", "more.yaml", "map.yaml"].map(name => file("root/etc/containers/systemd/" + name)));
            assert.doesNotMatch(JSON.stringify((await run("show", { args: [ID] })).answer), /kind: Pod/);

            // its containers are gone when it is stopped
            write("containers", "");
            assert.equal(await start(TAG), 0);
            assert.deepEqual([...how(TAG), contents().paths.length], [null, "off", ID, 7]);
            fs.rmSync(file("root/run/user"), { recursive: true });
            fs.rmSync(file("podman"));
            fs.rmSync(file(text));
            fs.rmSync(file("root/srv/key"));
            fs.rmSync(file("root/volumes"), { recursive: true });
            assert.equal((await restore()).status, 0);
            assert.deepEqual([read(text), fs.statSync(file(text)).mode & 0o777], ["kind: Pod\r\n", 0o640]);
            assert.equal(read(VOLUME + "/file"), "in a volume");
            assert.match(read("podman"), /^volume create --ignore -- data$/m);
            assert.equal(read("root/srv/key"), "a file");
            assert.deepEqual([fs.statSync(file("root/srv/key")).mode & 0o777, fs.statSync(file(VOLUME)).nlink > 1], [0o640, true]);
            assert.equal(read(APP + ".restored-01234567/db"), "some rows");
            // and it is forgotten with its unit
            fs.mkdirSync(file(`root/run/user/${process.getuid()}/libpod`), { recursive: true });
            write("loaded", "not-found");
            assert.deepEqual(Object.keys((await run("look")).answer.containers), ["ct-web"]);
        });

        test("the environment of a container is in no file and no output", async () => {
            podman({ mounts: [mount(APP)] });
            const shown = [await begin(), await start(), (await run("status")).answer, (await run("show", { args: [ID] })).answer];
            assert.doesNotMatch(JSON.stringify(shown), /secret/);
            for (const name of fs.readdirSync(dir, { recursive: true })) {
                if (!name.startsWith("bin/") && fs.lstatSync(file(name)).isFile())
                    assert.doesNotMatch(read(name), /PASSWORD=secret/, name);
            }
        });

        test("one directory can be left out, and those of the system never are data", async () => {
            fs.symlinkSync(file(APP), file("root/srv/link"));
            fs.symlinkSync("srv", file("root/mnt"));
            fs.mkdirSync(file("root/srv/share"));
            const system = ["root/etc", "root/var/lib", "root/mnt", "root/srv", "root", "root/var/lib/cockpit-machined", "root/srv/share"];
            fs.mkdirSync(file("root/usr/share/app"), { recursive: true });
            podman({ mounts: [...system, "root/srv/link", "root/usr/share/app", "root/run/user"].map(name => mount(name)) },
                   { mounts: [mount("root/srv/web"), mount(VOLUME, { Type: "volume", Name: "a".repeat(64) })] });
            await setup({ containers: true, exclude: ["vm-web", "ct-web", `${TAG}:${file("root/srv/web")}`] });
            assert.equal(await start(), 0);
            const left = [...new Set(system.map(name => fs.realpathSync(file(name)))), file(VOLUME)].sort();
            assert.deepEqual(data(), [file(APP)]);
            assert.deepEqual(contents().leftOut, [...left, file("root/srv/web")]);
            // what the user has chosen is no news
            assert.deepEqual(result(TAG).leftOut, left);
            assert.deepEqual(Object.keys(json(DATA + "/state.json").guests), [TAG]);
        });

        test("the path of a mount is the one without links, whatever its user has written", async () => {
            fs.symlinkSync("../gone/data", file("root/srv/link"));
            podman({ mounts: [{ ...mount(APP), Source: file(APP).slice(1) }, mount("root/srv/link")] });
            assert.deepEqual((await begin())[TAG].paths.map(({ path }) => path), [file(APP), file("root/gone/data")]);
            await setup({ containers: true, exclude: ["vm-web", `${TAG}:${file("root/gone/data")}`] });
            assert.equal(await start(TAG), 0);
            // in a circle
            fs.symlinkSync("../gone/../srv/circle/x", file("root/srv/circle"));
            podman({ mounts: [mount("root/srv/circle")] });
            assert.equal(await start(TAG), 1);
            assert.equal(result(TAG).code, "LINK");
        });

        test("one that cannot be paused, or not for long enough, keeps the first pass", async () => {
            podman({ mounts: [mount(APP)] });
            await begin();
            write("answers/podman-pause", "125");
            write("newest", "1111111111111111");
            assert.equal(await start(TAG), 0);
            assert.deepEqual(how(TAG), [null, "live", "1111111111111111"]);
            assert.equal(backups().length, 1);
            assert.ok(!restic().includes("forget 1111111111111111"));
            fs.rmSync(file("answers/podman-pause"));
            write("during", `case "$*" in *"--tag paused"*) sleep 8; ls "$DIR/paused" > "$DIR/late" 2>&1;; esac`);
            assert.equal(await start(TAG), 0);
            assert.deepEqual(how(TAG), [null, "live", "1111111111111111"]);
            assert.match(read("podman"), /^pause c1\nunpause c1\n/m);
            assert.equal(isPaused(), false);
            assert.equal(exists(HELD), false);
        });

        test("no container stays paused after an error, a stop or a kill", async () => {
            podman({ mounts: [mount(APP)] });
            await begin();
            // its container ends meanwhile
            write("during", `case "$*" in *"--tag paused"*) mv "$DIR/root/sys/fs/cgroup/app" "$DIR/root/sys/fs/cgroup/gone"; sleep 2;; esac`);
            assert.equal(await start(TAG), 1);
            fs.renameSync(file("root/sys/fs/cgroup/gone"), file("root/sys/fs/cgroup/app"));
            assert.deepEqual([result(TAG).code, isPaused()], ["CHANGED", false]);

            for (const signal of ["SIGTERM", "SIGKILL"]) {
                fs.rmSync(file("ready"), { force: true });
                write("during", `case "$*" in *"--tag paused"*) touch "$DIR/ready"; sleep 4;; esac`);
                await run("start", { args: [TAG] });
                const child = spawn(PROGRAM, ["--root", file("root"), "backup", "run"], { env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir }, stdio: "ignore" });
                const ended = new Promise(resolve => { child.on("close", resolve) });
                while (!exists("ready")) {
                    assert.equal(child.exitCode, null);
                    await new Promise(resolve => { setTimeout(resolve, 20) });
                }
                assert.equal(isPaused(), true);
                child.kill(signal);
                await ended;
                if (signal == "SIGKILL") {
                    assert.equal(isPaused(), true);
                    assert.equal((await run("cleanup")).status, 0);
                }
                assert.equal(isPaused(), false);
                assert.equal(exists(HELD), false);
                assert.equal(exists(RUN + "/stage"), false);
            }
            // podman that does not answer is asked again, and what is still paused is not forgotten
            fs.rmSync(file("during"));
            write("paused", "");
            write(HELD, JSON.stringify({ tag: TAG, user: os.userInfo().username, uid: process.getuid(), containers: ["c1"], cgroup: null }));
            write("answers/podman-unpause", "125");
            assert.deepEqual((await run("cleanup")).answer, { code: "PAUSED", detail: TAG });
            assert.equal(exists(HELD), true);
            // which does not hold up the others
            assert.equal(await start(), 1);
            assert.deepEqual([result(TAG).code, result(TAG).detail, result("ct-web").code], ["PAUSED", TAG, null]);
            assert.equal(json(DATA + "/state.json").problem.code, "PAUSED");
            assert.equal(exists(HELD), true);
            fs.rmSync(file("answers/podman-unpause"));
            assert.equal(await start(), 0);
            assert.deepEqual([result(TAG).code, isPaused(), exists(HELD)], [null, false, false]);
        });

        test("a service that is stopping still writes, and one that ran meanwhile has changed", async () => {
            podman({ status: "stopping", mounts: [mount(APP)] });
            await begin();
            write("answers/podman-pause", "125");
            write("newest", "1111111111111111");
            assert.equal(await start(TAG), 0);
            assert.equal(result(TAG).how, "live");
            write("containers", "");
            write("during", `echo "$$" > "$DIR/started"`);
            assert.equal(await start(TAG), 1);
            assert.equal(result(TAG).code, "CHANGED");
        });

        test("a volume that is not there, and a mount below a directory, are named", async () => {
            write(APP + "/disk/db", "");
            podman({ mounts: [mount(APP), mount(APP + "/disk"), mount(APP + "/db", { RW: false }), mount(VOLUME, { Type: "volume", Name: "data" })] });
            await begin();
            assert.equal(await start(TAG), 0);
            assert.deepEqual([data(), result(TAG).leftOut], [[file(APP), file(VOLUME)], [file(APP + "/disk")]]);
            write("containers", "");
            fs.rmSync(file("root/volumes"), { recursive: true });
            assert.equal(await start(TAG), 0);
            assert.deepEqual(result(TAG).leftOut, [file(APP + "/disk"), file(VOLUME)]);
            assert.deepEqual(contents().leftOut, result(TAG).leftOut);
            await setup({ containers: true, exclude: ["vm-web", `${TAG}:${file(APP)}`] });
            assert.equal(await start(TAG), 1);
            assert.equal(result(TAG).code, "INCOMPLETE");
        });

        test("a file and a directory whose names only differ in their ends are both saved", async () => {
            write("root/srv/conf.new/a", "");
            write("root/srv/conf", "");
            podman({ mounts: [mount("root/srv/conf.new"), mount("root/srv/conf")] });
            await begin();
            assert.equal(await start(TAG), 0);
            assert.deepEqual(data(), [file("root/srv/conf.new"), file("root/srv/conf")]);
        });

        test("podman of one user cannot hold up the others, and what it says is reported", async () => {
            const user = os.userInfo().username;
            podman({ mounts: [mount(APP)] });
            await begin();
            const state = json(DATA + "/state.json");
            write(DATA + "/state.json", JSON.stringify({ ...state, seen: { ...state.seen, "podman-old@bob": { ...state.seen[TAG], user: "no-such-user", unit: "old.service" } } }));
            for (const bad of ['{"id":' + "[".repeat(200000), '{"unit":"app.service","mounts":1}', inspected([{ cgroup: "/../../home" }]), " ".repeat(2 * 1024 ** 2)]) {
                write("containers", bad);
                assert.equal(await start(), 1);
                assert.deepEqual([result("ct-web").code, typeof result(TAG).code], [null, "string"]);
                const { problem, ended } = json(DATA + "/state.json");
                assert.deepEqual([problem.code, problem.detail.startsWith(`podman of ${user}: `), ended > 0], ["PODMAN", true, true]);
            }
            assert.deepEqual(Object.keys(json(DATA + "/state.json").seen), ["ct-web", TAG]);
            assert.doesNotMatch(read("systemctl"), /cockpit-machined-notify@good/);
        });

        test("a service of root and one of a user never have one name", async () => {
            const user = os.userInfo().username;
            podman({ mounts: [mount(APP)] });
            write("of-root", inspected([{ unit: `app@${user}.service`, mounts: [mount("root/srv/web")] }]));
            assert.deepEqual(Object.entries(await begin()).map(([tag, { user, paths }]) => [tag, user, paths.at(-1).path]),
                             [["ct-web", "", file("root/srv/web")], [TAG, user, file(APP)], [TAG + "@", "", file("root/srv/web")]]);
        });

        test("a backup follows no link that a user has put there, and does not wait for a pipe", async () => {
            podman({ mounts: [mount(APP)] });
            await begin();
            write("containers", "");
            const settings = "root/etc/containers/systemd/app.yaml";
            fs.rmSync(file(settings));
            spawnSync("mkfifo", [file(settings)]);
            assert.equal(await start(TAG), 0);
            assert.deepEqual([contents().leftOut, result(TAG).leftOut], [[file(settings)], [file(settings)]]);
            const source = "root/etc/containers/systemd/app.kube";
            fs.renameSync(file(source), file("app.kube"));
            spawnSync("mkfifo", [file(source)]);
            assert.equal(await start(TAG), 0);
            assert.deepEqual(contents().leftOut, [file(source)]);
            // what is shipped is read, but not saved
            fs.rmSync(file(source));
            fs.rmSync(file(settings));
            write("root/usr/share/app.kube", `[Kube]\nYaml=${file("root/usr/share/app.yaml")}\nEnvironmentFile=${file("root/srv/web/index.html")}\n`);
            write("root/usr/share/app.yaml", "kind: Pod\n");
            fs.symlinkSync(file("root/usr/share/app.kube"), file(source));
            assert.equal(await start(TAG), 0);
            assert.deepEqual([contents().paths.map(({ path }) => path), contents().leftOut], [[file(APP), file("root/srv/web/index.html")], [file(source)]]);
            write("root/secret/key", "a secret");
            fs.renameSync(file(APP), file("root/srv/moved"));
            fs.symlinkSync(file("root/secret"), file(APP));
            assert.equal(await start(TAG), 1);
            assert.deepEqual([result(TAG).code, result(TAG).detail], ["LINK", file(APP)]);
            // or while it is backed up
            fs.rmSync(file(APP));
            fs.renameSync(file("root/srv/moved"), file(APP));
            write("bin/unshare", `#!/bin/sh\nmv '${file(APP)}' '${file("root/srv/moved")}'; ln -s '${file("root/secret")}' '${file(APP)}'\n${UNSHARE}`);
            assert.equal(await start(TAG), 1);
            assert.equal(result(TAG).code, "LINK");
        });

        test("settings that change during a backup are read again, and those that cannot be reached make it fail", async () => {
            podman({ mounts: [mount(APP)] });
            await begin();
            const folder = "root/etc/containers/systemd";
            write("during", `[ -e "$DIR/edited" ] || { touch "$DIR/edited"; echo new > "$DIR/map"; mv "$DIR/map" '${file(folder)}/map.yaml'; }`);
            assert.equal(await start(TAG), 0);
            assert.deepEqual([...how(TAG), backups().length], [null, "paused", ID, 3]);
            // root can read all of them here
            if (process.getuid() != 0) {
                fs.chmodSync(file(folder), 0);
                const status = await start(TAG);
                fs.chmodSync(file(folder), 0o755);
                assert.deepEqual([status, result(TAG).code], [1, "ERROR"]);
            }
            // an empty directory in the place of a file is there as well
            fs.rmSync(file(folder + "/map.yaml"));
            fs.mkdirSync(file(folder + "/map.yaml"));
            fs.rmSync(file(folder + "/more.yaml"));
            assert.equal((await restore()).status, 0);
            assert.deepEqual([exists(folder + "/more.yaml"), fs.readdirSync(file(folder + "/map.yaml"))], [true, []]);
        });

        test("a file that is written through memory is read again in the second pass", async () => {
            podman({ mounts: [mount(APP)] });
            write("root/proc/42/maps", "00400000-00401000 r-xp 0 0:0 1 /bin/app\n7f0000000000-7f0000001000 rw-s 0 0:0 2 /db\n");
            fs.mkdirSync(file("root/proc/42/map_files"));
            fs.symlinkSync(file(APP + "/db"), file("root/proc/42/map_files/7f0000000000-7f0000001000"));
            fs.chmodSync(file(APP + "/db"), 0o640);
            await begin();
            const before = fs.statSync(file(APP + "/db"));
            assert.equal(await start(TAG), 0);
            const after = fs.statSync(file(APP + "/db"));
            assert.ok(after.ctimeMs > before.ctimeMs);
            assert.deepEqual([after.mode, after.mtimeMs], [before.mode, before.mtimeMs]);
        });

        test("a restore follows no link, and what is in its place by then stays", async () => {
            podman({ mounts: [mount(APP)] });
            await begin();
            await start(TAG);
            fs.rmSync(file(APP), { recursive: true });
            fs.renameSync(file("root/srv"), file("root/moved"));
            fs.mkdirSync(file("root/victim"));
            fs.symlinkSync("victim", file("root/srv"));
            assert.equal((await restore()).answer.code, "LINK");
            assert.deepEqual(fs.readdirSync(file("root/victim")), []);
            fs.rmSync(file("root/srv"));
            // directories above it that are missing are for their owner only
            assert.equal((await restore()).status, 0);
            assert.equal(fs.statSync(file("root/srv")).mode & 0o777, 0o700);
            fs.rmSync(file("root/srv"), { recursive: true });
            // somebody else was faster
            write("during", `mkdir -p "${file(APP)}"; echo new > "${file(APP)}/db"`);
            assert.deepEqual((await restore()).answer, { code: "THERE", detail: file(APP) });
            assert.equal(read(APP + "/db"), "new\n");
            assert.deepEqual(fs.readdirSync(file("root/srv")), ["app"]);
        });

        test("a restore is refused for another user, and for paths of the system", async () => {
            podman({ mounts: [mount(APP)] });
            await begin();
            await start(TAG);
            const guest = contents();
            const code = async change => {
                write("store/guest.json", JSON.stringify({ ...guest, ...change }));
                return (await restore()).answer.code;
            };
            assert.equal(await code({ uid: guest.uid + 1 }), "USER");
            assert.equal(await code({ user: "no-such-user" }), "USER");
            assert.equal(await code({ paths: [{ ...guest.paths[0], size: 2 ** 60 }] }), "RESTORE_SPACE");
            for (const bad of ["/etc/passwd", file("root/etc"), file("root/usr/app"), file("root/srv") + "/../app", "app"])
                assert.equal(await code({ paths: [{ ...guest.paths[0], path: bad }] }), "FORMAT", bad);
            // nor does a backup say where its paths go
            write("store/guest.json", JSON.stringify({ ...guest, paths: [{ ...guest.paths[0], kind: "layer", target: file("root/usr/app") }] }));
            assert.equal((await run("show", { args: [ID] })).answer.paths[0].target, null);
            write("store/guest.json", JSON.stringify(guest));
            assert.equal((await run("restore", { args: [ID, "web2"] })).answer.code, "SETTINGS");
            assert.ok(!restic().some(line => line.startsWith("restore")));
            // what a restore has left that was killed
            write(APP + "/../.cockpit-restore-01234567/new/db", "");
            write(DATA + "/download.json", JSON.stringify(file("root/srv/.cockpit-restore-01234567")));
            assert.equal((await run("cleanup")).status, 0);
            assert.deepEqual(fs.readdirSync(file("root/srv")).sort(), ["app", "media", "web"]);
        });
    });
});
