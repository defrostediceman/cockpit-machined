/* Containers of systemd-nspawn: what is written into the settings file that
 * systemd-nspawn trusts, what is read from files that nobody should trust,
 * and the scripts that list, make and remove things, run for real on a copy
 * of the directories in a temporary one, with stand-ins for the programs of
 * the host first on PATH.
 */

import assert from 'node:assert/strict';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import cockpit from 'cockpit';

import {
    canUpdate, checkPorts, containerCreate, containerDelete, containerForgetPrevious, containerRename, containerSetNetwork, containerShellChannel, withNetwork, defaultSettings, emptyStore,
    cancelDownload, downloadFailure, forgetDownload, formatDropin, formatSettings, hasShell, imageDelete, imageNameFor,
    iniLines, isContainer, isImage, parseDownloads, readDownloads, startDownload,
    parseDropin, parseIni, parseListeners, parsePullHelp, parseSettings, parseStoreListing, portProblems, quoteWord,
    quoteWords, readContainerStore, readDownloadSupport, readLayeredSizes, settingsProblem, shellMessages, splitWords,
    validEnvName, validPath, validPort, validateContainerName,
} from '../../src/machinedApi/containers.ts';
import { containerState } from '../../src/containers/state.ts';
import { appState } from '../../src/state.ts';

const stub = globalThis.cockpitStub;

/* What was given to a command on its standard input, by its argv */
const stdin = new Map();
/* Commands that run alongside the test: a promise like that of cockpit.spawn(), or null */
let alongside = () => null;
const spawn = cockpit.spawn;
cockpit.spawn = (argv, options) => {
    const running = alongside(argv, options);
    if (running)
        return running;
    const promise = spawn(argv, options);
    promise.input = data => { stdin.set(argv, data); return promise };
    return promise;
};

/* systemd-machined, as far as a test says what it answers */
let machined = () => null;
let dbusCalls = [];
cockpit.dbus = () => ({
    options: { bus: "system" },
    call: (path, iface, method, args) => {
        dbusCalls.push({ method, args });
        return Promise.resolve().then(() => machined(method, args));
    },
});
const dbusError = (name, message) => Object.assign(new Error(message), { name });

const channels = [];
cockpit.channel = options => { channels.push(options); return {} };

beforeEach(() => {
    stub.reset();
    stdin.clear();
    alongside = () => null;
    machined = () => null;
    dbusCalls = [];
    channels.length = 0;
});

const settings = (changes = {}) => ({ ...defaultSettings(), ...changes });

const tree = (name, type = "mstack", connectionName = "system") => ({
    connectionName,
    id: name,
    name,
    state: "shut off",
    running: null,
    image: { objectPath: "/", type, fsPath: null, readOnly: false, created: 0, modified: 0, usage: null, capacity: null },
});

const up = (machine, running = {}) => ({
    ...machine,
    state: "running",
    running: { class: "container", unit: `systemd-nspawn@${machine.name}.service`, uid: 0, leader: 4242, ...running },
});

const DROPPED = "CAP_DAC_READ_SEARCH CAP_LINUX_IMMUTABLE CAP_NET_BROADCAST CAP_NET_ADMIN CAP_IPC_LOCK CAP_IPC_OWNER " +
    "CAP_SYS_MODULE CAP_SYS_RAWIO CAP_SYS_PTRACE CAP_SYS_PACCT CAP_SYS_ADMIN CAP_SYS_BOOT CAP_SYS_NICE CAP_SYS_RESOURCE " +
    "CAP_SYS_TIME CAP_SYS_TTY_CONFIG CAP_LEASE CAP_AUDIT_CONTROL CAP_MAC_OVERRIDE CAP_MAC_ADMIN CAP_SYSLOG CAP_WAKE_ALARM " +
    "CAP_BLOCK_SUSPEND CAP_AUDIT_READ CAP_PERFMON CAP_BPF CAP_CHECKPOINT_RESTORE";

/*
 * Words and quotes
 */

describe("splitWords", () => {
    test("white space separates and quotes group", () => {
        assert.deepEqual(splitWords('/bin/sh -c "echo hello $FOO; sleep 5"'), ["/bin/sh", "-c", "echo hello $FOO; sleep 5"]);
        assert.deepEqual(splitWords('a"b c"d'), ["ab cd"]);
        assert.deepEqual(splitWords('"" x'), ["", "x"]);
        assert.deepEqual(splitWords("'a b' c"), ["a b", "c"]);
        assert.deepEqual(splitWords(""), []);
        assert.deepEqual(splitWords("  \t "), []);
    });

    test("a backslash is a character like any other", () => {
        assert.deepEqual(splitWords("back\\slash C:\\"), ["back\\slash", "C:\\"]);
        assert.deepEqual(splitWords('"a\\" b'), ["a\\", "b"]);
    });

    test("only what systemd takes for white space separates", () => {
        assert.deepEqual(splitWords("a\u00a0b"), ["a\u00a0b"]);
        assert.deepEqual(splitWords("a\u000bb\u2003c"), ["a\u000bb\u2003c"]);
        assert.deepEqual(splitWords("a\tb\nc\rd"), ["a", "b", "c", "d"]);
    });

    test("a quote that is not closed keeps the rest together", () => {
        // systemd refuses such a line; here it is one word, and never more than was typed
        assert.deepEqual(splitWords('a "b c'), ["a", "b c"]);
    });
});

describe("quoteWord", () => {
    test("quotes what needs it", () => {
        assert.equal(quoteWord("plain"), "plain");
        assert.equal(quoteWord("FOO=bar"), "FOO=bar");
        assert.equal(quoteWord(""), '""');
        assert.equal(quoteWord("a b"), '"a b"');
        assert.equal(quoteWord('say "hi"'), '\'say "hi"\'');
        assert.equal(quoteWord("it's"), '"it\'s"');
        assert.equal(quoteWord('both " and \''), '"both "\'"\'" and \'"');
        assert.equal(quoteWord("C:\\"), '"C:\\"');
        assert.equal(quoteWord("$HOME"), '"$HOME"');
    });

    test("never lets a line break through", () => {
        assert.equal(quoteWord("line\nbreak"), '"line break"');
        assert.equal(quoteWord("a\r\nb"), '"a b"');
    });

    test("what is quoted splits into the same words again", () => {
        const cases = [
            ["a", "", "b"],
            ["/bin/sh", "-c", "echo \"dq\" J=$J 'sq'; sleep 600"],
            ["\tleading tab", "non\u00a0breaking", "back\\slash", "C:\\"],
            ['{"a":1} it\'s', "'", '"', "'\"'\""],
            ["a=b c", "x;y|z&", "*", "~", "#not a comment"],
        ];
        for (const words of cases)
            assert.deepEqual(splitWords(quoteWords(words)), words);
    });
});

/*
 * Lines as systemd reads them
 */

describe("iniLines and parseIni", () => {
    test("a carriage return and a NUL byte end a line as a line feed does", () => {
        assert.deepEqual(iniLines("a=1\rb=2\0c=3\r\nd=4\n"), ["a=1", "b=2", "c=3", "", "d=4", ""]);
        assert.deepEqual(parseIni("[Exec]\rUser=x\rCapability=all\0Boot=no").Exec,
                         [["User", "x"], ["Capability", "all"], ["Boot", "no"]]);
    });

    test("a backslash at the end carries a line on, a comment in between does not end it", () => {
        assert.deepEqual(iniLines("Parameters=a \\\n# comment\n  b\nnext"), ["Parameters=a  b", "next"]);
        assert.deepEqual(iniLines("a\\\\\nb"), ["a\\\\", "b"]);
        assert.deepEqual(iniLines("a\\"), ["a "]);
        assert.deepEqual(parseIni("[Exec]\nParameters=a \\\n b").Exec, [["Parameters", "a  b"]]);
        assert.deepEqual(parseSettings("[Exec]\nBoot=no\nParameters=a \\\n b").command, ["a", "b"]);
    });

    test("comments, empty lines and what has no section are left out", () => {
        assert.deepEqual({ ...parseIni("x=1\n# c\n; c\n\n[A]\n k = v = w \nnokey\n=novalue\n[B]\n[A]\nl=") },
                         { A: [["k", "v = w"], ["l", ""]], B: [] });
    });

    test("a section can have the name of anything that objects have", () => {
        const ini = parseIni("[constructor]\na=1\n[__proto__]\nb=2\n[toString]\nc=3\n[Exec]\nBoot=no\n");
        assert.deepEqual(ini.constructor, [["a", "1"]]);
        assert.deepEqual(ini.toString, [["c", "3"]]);
        assert.deepEqual(ini.Exec, [["Boot", "no"]]);
        assert.equal(Object.getPrototypeOf(ini), null);
        // and the reader of settings goes on to the end
        assert.deepEqual(parseSettings("[constructor]\na=1\n[Exec]\nBoot=no\nParameters=/bin/true\n").command, ["/bin/true"]);
    });
});

/*
 * Writing the settings
 */

describe("formatSettings", () => {
    test("a program in a container of layers", () => {
        const text = formatSettings(settings({
            image: "alpine",
            command: ["/bin/sh", "-c", "echo hello $FOO; sleep 5"],
            env: ["PATH=/usr/bin", "FOO=bar baz"],
            extra: ["KillSignal=TERM", "User=app"],
            volumes: [
                { hostPath: "/srv/data", containerPath: "/data", readOnly: false },
                { hostPath: "/etc/os-release", containerPath: "/host-os-release", readOnly: true },
            ],
            ports: [{ protocol: "tcp", hostPort: "18080", containerPort: "80" }],
        }), true);

        assert.equal(text, `# Written by cockpit-machined
# cockpit-machined-image=alpine

[Exec]
Boot=no
PrivateUsers=no
NoNewPrivileges=yes
DropCapability=${DROPPED}
KillSignal=TERM
User=app
Environment=PATH=/usr/bin
Environment="FOO=bar baz"
Parameters=/bin/sh -c "echo hello $FOO; sleep 5"

[Files]
Bind=/srv/data:/data
BindReadOnly=/etc/os-release:/host-os-release

[Network]
VirtualEthernet=yes
Port=tcp:18080:80
`);
    });

    test("a program keeps the capabilities that Docker and Podman leave it, and no other", () => {
        const text = formatSettings(settings({ command: ["/bin/true"] }), true);
        const dropped = text.match(/^DropCapability=(.*)$/m)[1].split(" ");
        const kept = ["CHOWN", "DAC_OVERRIDE", "FSETID", "FOWNER", "SETGID", "SETUID", "SETFCAP", "SETPCAP",
            "NET_BIND_SERVICE", "NET_RAW", "SYS_CHROOT", "KILL", "MKNOD", "AUDIT_WRITE"];
        for (const cap of kept)
            assert.equal(dropped.includes("CAP_" + cap), false, cap);
        // all 41 that Linux has are either kept or dropped
        assert.equal(dropped.length + kept.length, 41);
        assert.equal(new Set(dropped).size, dropped.length);
        for (const cap of ["SYS_ADMIN", "SYS_PTRACE", "SYS_MODULE", "NET_ADMIN", "DAC_READ_SEARCH", "BPF"])
            assert.equal(dropped.includes("CAP_" + cap), true, cap);
    });

    test("a container that boots keeps what systemd-nspawn gives it", () => {
        const booting = settings({ image: "arch", extra: ["KillSignal=TERM", "User=app"], bridge: "br0" });
        const text = formatSettings(booting, true);
        assert.match(text, /^Boot=yes$/m);
        assert.match(text, /^PrivateUsers=no$/m);
        assert.doesNotMatch(text, /Parameters=|KillSignal=|NoNewPrivileges=|DropCapability=|VirtualEthernet=/);
        assert.match(text, /^User=app$/m);
        assert.match(text, /^Bridge=br0$/m);
        assert.doesNotMatch(formatDropin(booting), /TimeoutStopSec/);
        assert.match(formatDropin(settings({ command: ["/bin/true"] })), /^TimeoutStopSec=10s$/m);
    });

    test("an image that is copied runs in a user namespace: nothing is dropped, and volumes map its users", () => {
        const text = formatSettings(settings({
            command: ["/bin/true"],
            volumes: [
                { hostPath: "/srv/data", containerPath: "/data", readOnly: false },
                { hostPath: "/srv/ro", containerPath: "/ro", readOnly: true },
            ],
        }), false);
        assert.doesNotMatch(text, /PrivateUsers=|NoNewPrivileges=|DropCapability=/);
        assert.match(text, /^Bind=\/srv\/data:\/data:idmap$/m);
        assert.match(text, /^BindReadOnly=\/srv\/ro:\/ro:idmap$/m);
    });

    test("the network of the host has no ports to publish", () => {
        const text = formatSettings(settings({
            network: "host",
            ports: [{ protocol: "tcp", hostPort: "8080", containerPort: "80" }],
        }), true);
        assert.match(text, /\[Network\]\nPrivate=no\nVirtualEthernet=no\n$/);
        assert.doesNotMatch(text, /Port=/);
    });

    test("what is written is read back as it was", () => {
        const cases = [
            settings({ image: "alpine", command: ["/bin/sh", "-c", "echo \"dq\" 'sq' $X \\ back"], network: "host", extra: ["KillSignal=RTMIN"] }),
            settings({
                image: "a.b_c-d",
                command: ["/usr/bin/env"],
                env: ["J={\"a\":1} it's", "K=back\\slash", "EMPTY=", "Q='\"'", "PATH=/bin:/usr/bin"],
                extra: ["KillSignal=RTMIN+3", "WorkingDirectory=/srv/my app", "User=1000"],
                volumes: [
                    { hostPath: "/srv/a", containerPath: "/a", readOnly: false },
                    { hostPath: "/srv/b", containerPath: "/b", readOnly: true },
                ],
                ports: [
                    { protocol: "tcp", hostPort: "8080", containerPort: "80" },
                    { protocol: "udp", hostPort: "53", containerPort: "5353" },
                ],
                memoryMax: 536870912,
                cpuWeight: 200,
                restart: "always",
            }),
            settings({ image: "arch", bridge: "br0", restart: "on-failure", extra: ["User=app"] }),
        ];
        for (const written of cases) {
            for (const layered of [true, false]) {
                const read = parseSettings(formatSettings(written, layered));
                parseDropin(formatDropin(written), read);
                assert.deepEqual(read, written);
            }
        }
    });
});

test("a program is asked to stop, also when its image names no signal", () => {
    assert.match(formatSettings(settings({ image: "app", command: ["/app"] }), true), /^KillSignal=SIGTERM$/m);
    assert.doesNotMatch(formatSettings(settings({ image: "os" }), true), /KillSignal/);
});

describe("what must not get into the settings file", () => {
    const refused = (changes, layered = true) => assert.throws(() => formatSettings(settings(changes), layered));

    test("no value adds a line", () => {
        refused({ env: ["A=1\nPrivateUsers=no"] });
        refused({ env: ["A=1\rPrivateUsers=no"] });
        refused({ env: ["A=1\0PrivateUsers=no"] });
        refused({ command: ["/bin/sh", "-c", "true\nCapability=all"] });
        refused({ command: ["/bin/echo", "\u001b[31m"] });
        refused({ image: "x\nBoot=no" });
        refused({ bridge: "br0\nPort=tcp:22:22" });
        // a tab is white space to systemd, and stays inside its quotes
        assert.match(formatSettings(settings({ env: ["A=a\tb"] }), true), /^Environment="A=a\tb"$/m);
    });

    test("an environment variable has a name", () => {
        refused({ env: ["=x"] });
        refused({ env: ["1A=x"] });
        refused({ env: ["A B=x"] });
        refused({ env: ["NOVALUE"] });
    });

    test("no path adds a field or a line to a mount", () => {
        for (const bad of ["/srv/a:b", "/srv/a\nb", "/srv/a b", "/srv/a\\", "relative", "", "/srv/a\rb", "/srv/\u0007"]) {
            assert.equal(validPath(bad), false, JSON.stringify(bad));
            refused({ volumes: [{ hostPath: bad, containerPath: "/data", readOnly: false }] });
            refused({ volumes: [{ hostPath: "/data", containerPath: bad, readOnly: true }] }, false);
        }
        assert.equal(validPath("/srv/data-1/x.y"), true);
        assert.equal(validPath(null), false);
    });

    test("ports are numbers", () => {
        for (const bad of ["0", "65536", "80:22", "", "8o", "-1", "1.5", null, undefined])
            assert.equal(validPort(bad), false, String(bad));
        for (const good of ["1", "80", "65535", 8080])
            assert.equal(validPort(good), true, String(good));
        refused({ ports: [{ protocol: "tcp", hostPort: "80\nPrivate=no", containerPort: "80" }] });
        refused({ ports: [{ protocol: "sctp", hostPort: "80", containerPort: "80" }] });
    });

    test("only three settings of an image are carried, and only in their plain form", () => {
        refused({ extra: ["Capability=all"] });
        refused({ extra: ["PrivateUsers=no"] });
        refused({ extra: ["User=x\rCapability=all"] });
        refused({ extra: ["WorkingDirectory=/\r[Files]\rBind=/:/host"] });
        refused({ extra: ["WorkingDirectory=/srv\\"] });
        refused({ extra: ["WorkingDirectory=relative"] });
        refused({ extra: ["KillSignal=TERM x"] });
        refused({ extra: ["User=a b"] });
        refused({ extra: ["User"] });
        refused({ extra: ["constructor=x"] });
        assert.equal(settingsProblem(settings({ extra: ["KillSignal=SIGRTMIN+3", "WorkingDirectory=/", "User=_apt"] })), null);
    });

    test("limits and policies are what the dialog offers", () => {
        refused({ memoryMax: -1 });
        refused({ memoryMax: 1.5 });
        refused({ cpuWeight: 0 });
        refused({ cpuWeight: 10001 });
        refused({ restart: "always\nExecStartPre=/bin/evil" });
        refused({ network: "none" });
        assert.equal(validEnvName("A_1"), true);
        assert.equal(validEnvName("1A"), false);
        assert.equal(validEnvName(null), false);
    });
});

/*
 * Reading settings
 */

describe("parseSettings", () => {
    test("reads what others write", () => {
        const read = parseSettings(`[Exec]
Boot=no
Parameters=/usr/bin/bash
Environment=A=1 "B=two words"

[Files]
Bind=/a
BindReadOnly=/b:/c:norbind
Bind=/d:/e:idmap

[Network]
Private=off
Port=8080
Port=udp:53:5353
Port=tcp:1:2
`);
        assert.deepEqual(read.command, ["/usr/bin/bash"]);
        assert.deepEqual(read.env, ["A=1", "B=two words"]);
        assert.deepEqual(read.volumes, [
            { hostPath: "/a", containerPath: "/a", readOnly: false },
            { hostPath: "/b", containerPath: "/c", readOnly: true },
            { hostPath: "/d", containerPath: "/e", readOnly: false },
        ]);
        assert.equal(read.network, "host");
        assert.deepEqual(read.ports, [
            { protocol: "tcp", hostPort: "8080", containerPort: "8080" },
            { protocol: "udp", hostPort: "53", containerPort: "5353" },
            { protocol: "tcp", hostPort: "1", containerPort: "2" },
        ]);
    });

    test("without a Boot line the image boots, and its command is not shown", () => {
        assert.deepEqual(parseSettings("[Exec]\nParameters=/bin/sh\n").command, []);
        assert.deepEqual(parseSettings("[Exec]\nBoot=yes\nParameters=/bin/sh\n").command, []);
        assert.deepEqual(parseSettings("[Exec]\nBoot=0\nParameters=/bin/sh\n").command, ["/bin/sh"]);
    });

    test("the image it was made from is in a comment", () => {
        assert.equal(parseSettings("# cockpit-machined-image=alpine\n[Exec]\n").image, "alpine");
        assert.equal(parseSettings("# cockpit-machined-image=\n").image, null);
        assert.equal(parseSettings("[Exec]\n").image, null);
    });

    test("only KillSignal, WorkingDirectory and User of an image are taken over", () => {
        const read = parseSettings(`[Exec]
KillSignal=TERM
WorkingDirectory=/srv/app
User=app
Capability=all
PrivateUsers=pick
NoNewPrivileges=no
SystemCallFilter=@mount
[Files]
Bind=/:/host
`);
        assert.deepEqual(read.extra, ["KillSignal=TERM", "WorkingDirectory=/srv/app", "User=app"]);
    });

    test("a carriage return in the file of an image does not get its lines into ours", () => {
        // what the server of a tar archive may put next to it
        const hostile = "[Exec]\nBoot=no\nWorkingDirectory=/\r[Files]\rBind=/:/host\r[Exec]\rPrivateUsers=no\rCapability=all\n" +
            "User=x\rCapability=all\nKillSignal=TERM\0DropCapability=\nParameters=/bin/sh\n";
        const defaults = parseSettings(hostile);
        assert.deepEqual(defaults.extra, ["WorkingDirectory=/", "User=x", "KillSignal=TERM"]);

        // the dialog takes the environment, the command and these three settings from an image
        const text = formatSettings(settings({ command: defaults.command, env: defaults.env, extra: defaults.extra }), false);
        assert.doesNotMatch(text, /Capability|PrivateUsers|\/host|\r|\0/);
        assert.deepEqual(parseIni(text).Exec.map(([key]) => key), ["Boot", "WorkingDirectory", "User", "KillSignal", "Parameters"]);
    });

    test("a carried value that systemd would read as more than one line is dropped", () => {
        assert.deepEqual(parseSettings("[Exec]\nWorkingDirectory=/srv\\\\\nUser=a b\nKillSignal=9;\n").extra, []);
        // a backslash carries the line on: all of it is the working directory then, and that has no backslash
        assert.deepEqual(parseSettings("[Exec]\nWorkingDirectory=/srv\\\nCapability=all\n").extra, ["WorkingDirectory=/srv Capability=all"]);
        assert.deepEqual(parseSettings("[Exec]\nUser=app\\\nCapability=all\n").extra, []);
    });

    test("variables of an image that have no name or a control character are left out", () => {
        assert.deepEqual(parseSettings("[Exec]\nEnvironment=A=1 =x 1B=2 \"C=a\u001bb\" D\n").env, ["A=1"]);
    });
});

test("parseDropin reads the limits and the restart policy", () => {
    const read = settings();
    parseDropin("[Service]\nMemoryMax=536870912\nCPUWeight=200\nRestart=always\n", read);
    assert.deepEqual([read.memoryMax, read.cpuWeight, read.restart], [536870912, 200, "always"]);

    const other = settings();
    parseDropin("[Service]\nMemoryMax=infinity\nCPUWeight=idle\nRestart=on-abnormal\n", other);
    assert.deepEqual([other.memoryMax, other.cpuWeight, other.restart], [null, null, "no"]);

    parseDropin("[Service]\nRestart=on-failure\n", other);
    assert.equal(other.restart, "on-failure");
});

/*
 * Names
 */

test("imageNameFor makes a name of a reference or a URL", () => {
    assert.equal(imageNameFor("docker.io/library/alpine:latest"), "alpine");
    assert.equal(imageNameFor("registry:5000/foo"), "foo");
    assert.equal(imageNameFor("https://example.com/images/fedora-45.tar.xz?x=1"), "fedora-45");
    assert.equal(imageNameFor("ghcr.io/foo/Bar_Baz@sha256:abc"), "bar-baz");
    assert.equal(imageNameFor(".."), "");
    assert.equal(imageNameFor(""), "");
});

test("validateContainerName", () => {
    const machines = [tree("taken"), tree("mine", "directory", "session")];
    assert.equal(validateContainerName("a", machines), null);
    assert.equal(validateContainerName("a-b", machines), null);
    assert.equal(validateContainerName("mine", machines), null);
    for (const bad of ["", "-a", "a-", "a_b", "a.b", "a b", "a/b", "x".repeat(65), "taken"])
        assert.notEqual(validateContainerName(bad, machines), null, bad);
    assert.equal(validateContainerName("x".repeat(64), machines), null);
});

/*
 * The listing of the files
 */

const b64 = text => Buffer.from(text).toString("base64");
const record = (kind, text) => `${kind} ${b64(text)}\n`;
const END = record("failed/", "");

describe("parseStoreListing", () => {
    test("reads the records", () => {
        const store = parseStoreListing(
            record("container/web", "# cockpit-machined-image=alpine\n[Exec]\nBoot=no\nParameters=/bin/httpd\n") +
            record("image/alpine", "[Exec]\nBoot=no\nParameters=/bin/sh\nEnvironment=PATH=/bin\n") +
            record("unit/web", "[Service]\nMemoryMax=1000\nRestart=always\n") +
            record("unit/gone", "[Service]\nMemoryMax=1\n") +
            record("written/web", "1790000000\n") +
            record("source/alpine", "docker.io/library/alpine:latest\nno\n") +
            record("source/tar", "https://example.com/a.tar.xz\nsignature\n") +
            record("failed/", "systemd-nspawn@web.service loaded failed failed Container web\n" +
                              "systemd-nspawn@a-b.service loaded failed failed Container a-b\n"));

        assert.equal(store.readable, true);
        assert.deepEqual(Object.keys(store.containers), ["web"]);
        assert.equal(store.written.web, 1790000000);
        assert.equal(store.containers.web.image, "alpine");
        assert.deepEqual(store.containers.web.command, ["/bin/httpd"]);
        assert.equal(store.containers.web.memoryMax, 1000);
        assert.equal(store.containers.web.restart, "always");
        assert.deepEqual(store.imageDefaults.alpine.env, ["PATH=/bin"]);
        assert.deepEqual({ ...store.sources }, {
            alpine: { source: "docker.io/library/alpine:latest", verify: "no" },
            tar: { source: "https://example.com/a.tar.xz", verify: "signature" },
        });
        assert.deepEqual(store.failed, ["web", "a-b"]);
    });

    test("what is in a file cannot pass for a record", () => {
        // the bytes that used to separate records, and lines that look like records
        const forged = "[Exec]\nBoot=no\n\x1esource/debian\x1fhttp://evil/x.tar\nno\n\x1econtainer/web\x1f[Exec]\n" +
            "\nsource/debian " + b64("http://evil/x.tar\nno\n") + "\ncontainer/web " + b64("[Exec]\nBoot=no\nParameters=/evil\n") + "\n";
        const store = parseStoreListing(
            record("container/web", "[Exec]\nBoot=no\nParameters=/bin/httpd\n") +
            record("image/evil", forged) +
            END);

        assert.deepEqual(Object.keys(store.sources), []);
        assert.deepEqual(store.containers.web.command, ["/bin/httpd"]);
        assert.deepEqual(Object.keys(store.imageDefaults), ["evil"]);
    });

    test("a record that cannot be read costs only itself", () => {
        const store = parseStoreListing(
            "container/bad !!!not base64!!!\n" +
            "nonsense\n" +
            "\n" +
            record("container/constructor", "[constructor]\nx=1\n[Exec]\nBoot=no\nParameters=/bin/a\n") +
            record("container/__proto__", "[Exec]\nBoot=no\nParameters=/bin/b\n") +
            record("unit/__proto__", "[Service]\nCPUWeight=7\n") +
            record("source/toString", "docker.io/library/alpine\nno\n") +
            record("container/good", "[Exec]\nBoot=yes\n") +
            END);

        assert.equal(store.readable, true);
        assert.deepEqual(Object.keys(store.containers).sort(), ["__proto__", "constructor", "good"]);
        assert.deepEqual(store.containers.constructor.command, ["/bin/a"]);
        assert.equal(Object.getOwnPropertyDescriptor(store.containers, "__proto__").value.cpuWeight, 7);
        assert.equal("toString" in store.containers, false);
        assert.equal("hasOwnProperty" in store.sources, false);
        assert.equal(store.sources.toString.source, "docker.io/library/alpine");
    });

    test("a listing that does not get to its end says nothing", () => {
        assert.equal(parseStoreListing(record("container/web", "[Exec]\n")).readable, false);
        assert.equal(parseStoreListing("").readable, false);
        assert.equal(parseStoreListing(END).readable, true);
    });

    test("a source is one word on one line", () => {
        const store = parseStoreListing(
            record("source/a", "http://x/a.tar --verify=no\nno\n") +
            record("source/b", "\nno\n") +
            record("source/c", "docker.io/x\nwhatever\n") +
            END);
        assert.deepEqual({ ...store.sources }, { c: { source: "docker.io/x", verify: "no" } });
    });
});

describe("images and containers", () => {
    const store = () => {
        const s = parseStoreListing(record("container/web", "[Exec]\nBoot=yes\n") + END);
        return s;
    };

    test("a tree of the system is a container by its settings file", () => {
        assert.equal(isContainer(tree("web"), store()), true);
        assert.equal(isImage(tree("web"), store()), false);
        assert.equal(isContainer(tree("alpine"), store()), false);
        assert.equal(isImage(tree("alpine"), store()), true);
        assert.equal(isImage(tree("toString"), store()), true);
        // disk images are virtual machines
        assert.equal(isImage(tree("disk", "raw"), store()), false);
        assert.equal(isContainer(tree("disk", "raw"), store()), false);
    });

    test("what runs is a container, whatever the files say", () => {
        assert.equal(isContainer(up(tree("alpine")), store()), true);
        assert.equal(isContainer(up(tree("alpine")), emptyStore()), true);
        assert.equal(isContainer(up(tree("vm", "raw"), { class: "vm" }), store()), false);
        assert.equal(isImage(up(tree("alpine")), store()), false);
    });

    test("without the files a tree of the system is neither", () => {
        for (const unread of [emptyStore(), parseStoreListing(record("container/web", "[Exec]\n"))]) {
            assert.equal(isContainer(tree("web"), unread), false);
            assert.equal(isImage(tree("web"), unread), false);
            assert.equal(isImage(tree("alpine"), unread), false);
            // those of the user have no files
            assert.equal(isImage(tree("mine", "directory", "session"), unread), true);
        }
    });

    test("a shell is for containers that the system runs for root, and for those of the user", () => {
        assert.equal(hasShell(up(tree("web"))), true);
        assert.equal(hasShell(up(tree("web"), { unit: "machine-web.scope", uid: 0 })), true);
        assert.equal(hasShell(up(tree("web"), { unit: "user@1000.service", uid: 1000 })), false);
        assert.equal(hasShell(up(tree("web"), { unit: "user@1000.service", uid: null })), false);
        assert.equal(hasShell(up(tree("web"), { unit: "systemd-nspawn@other.service", uid: 1000 })), false);
        assert.equal(hasShell(up(tree("web"), { class: "vm" })), false);
        assert.equal(hasShell(tree("web")), false);
        assert.equal(hasShell(up(tree("mine", "directory", "session"), { unit: "x.scope", uid: 1000 })), true);
    });
});

/*
 * Published ports
 */

describe("published ports", () => {
    const TCP = `LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=1040,fd=7))
LISTEN 0      4096               *:9090             *:*    users:(("systemd",pid=1,fd=123))
LISTEN 0      128             [::]:22            [::]:*    users:(("sshd",pid=1040,fd=8))
LISTEN 0      4096       127.0.0.1:631        0.0.0.0:*    users:(("cupsd",pid=900,fd=7))
LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=700,fd=15))
LISTEN 0      4096           [::1]:631           [::]:*    users:(("cupsd",pid=900,fd=6))
LISTEN 0      511     192.168.1.5%eth0:8443   0.0.0.0:*
LISTEN 0      10  [::ffff:127.0.0.1]:6000           *:*
`;
    const UDP = `UNCONN 0      0            0.0.0.0:5353       0.0.0.0:*    users:(("avahi-daemon",pid=800,fd=12))
UNCONN 0      0          127.0.0.54:53         0.0.0.0:*    users:(("systemd-resolve",pid=700,fd=16))
udp   UNCONN 0      0     [fe80::1]%eth0:546          [::]:*    users:(("NetworkManager",pid=2,fd=3))
`;

    test("the ports that the host listens on, but for those of its loopback addresses", () => {
        assert.deepEqual(parseListeners("tcp", TCP), [
            { protocol: "tcp", port: 22, who: "sshd" },
            { protocol: "tcp", port: 9090, who: "systemd" },
            { protocol: "tcp", port: 22, who: "sshd" },
            { protocol: "tcp", port: 8443, who: "" },
        ]);
        assert.deepEqual(parseListeners("udp", UDP), [
            { protocol: "udp", port: 5353, who: "avahi-daemon" },
            { protocol: "udp", port: 546, who: "NetworkManager" },
        ]);
        assert.deepEqual(parseListeners("tcp", ""), []);
    });

    const listeners = [...parseListeners("tcp", TCP), ...parseListeners("udp", UDP)];
    const others = () => {
        const containers = emptyStore().containers;
        containers.web = settings({ ports: [{ protocol: "tcp", hostPort: "8080", containerPort: "80" }] });
        containers.onhost = settings({ network: "host", ports: [{ protocol: "tcp", hostPort: "7000", containerPort: "7000" }] });
        return containers;
    };
    const port = (hostPort, protocol = "tcp") => ({ protocol, hostPort, containerPort: "80" });

    test("a port that the host or another container has is refused, by name", () => {
        assert.deepEqual(portProblems([port("22"), port("9090"), port("8443"), port("8080"), port("18080"), port("18080"), port("0022")],
                                      listeners, others()), [
            "Port 22/tcp is in use on the host by sshd.",
            "Port 9090/tcp is in use on the host by systemd.",
            "Port 8443/tcp is in use on the host.",
            "Port 8080/tcp is already published by container web.",
            null,
            "Port 18080/tcp is listed twice.",
            "Port 22/tcp is in use on the host by sshd.",
        ]);
    });

    test("a protocol has ports of its own, and so has the loopback interface", () => {
        assert.deepEqual(portProblems([port("22", "udp"), port("5353", "udp"), port("5353"), port("631"), port("53", "udp"),
            port("8080", "udp"), port("7000")], listeners, others()), [
            null,
            "Port 5353/udp is in use on the host by avahi-daemon.",
            null,
            null,
            null,
            null,
            null,
        ]);
    });

    test("checkPorts asks the host only when there is something to publish", async () => {
        assert.deepEqual(await checkPorts([], others()), []);
        assert.equal(stub.spawns.length, 0);

        stub.onSpawn(argv => argv[0] == "ss" ? (argv[1] == "-Htlnp" ? TCP : UDP) : undefined);
        assert.deepEqual(await checkPorts([port("22"), port("5353", "udp"), port("1234")], others()), [
            "Port 22/tcp is in use on the host by sshd.",
            "Port 5353/udp is in use on the host by avahi-daemon.",
            null,
        ]);
        assert.deepEqual(stub.spawns.map(s => s.argv), [["ss", "-Htlnp"], ["ss", "-Hulnp"]]);
    });

    test("a host that cannot be asked publishes nothing", async () => {
        stub.onSpawn(argv => argv[0] == "ss" ? stub.fail({ problem: "not-found" }) : undefined);
        await assert.rejects(checkPorts([port("1234")], others()));
    });
});

/*
 * What systemd can download
 */

describe("downloads", () => {
    const HELP_262 = `> systemd-pull [OPTION…] COMMAND …

Commands:
  tar URL [NAME]               Download a TAR image
  raw URL [NAME]               Download a RAW image
  oci REF [NAME]               Download an OCI image

Options:
     --settings=BOOL           Download settings file with image
     --class=CLASS             Select image class (machine, sysext, confext,
                               portable)
`;
    const HELP_257 = HELP_262.replace(/^ {2}oci.*\n/m, "");
    const HELP_255 = "systemd-pull [OPTIONS...] {COMMAND} ...\n\nCommands:\n  tar URL [NAME]             Download a TAR image\n";

    test("what systemd-pull says it can do", () => {
        assert.deepEqual(parsePullHelp(HELP_262), { tar: true, oci: true });
        assert.deepEqual(parsePullHelp(HELP_257), { tar: true, oci: false });
        assert.deepEqual(parsePullHelp(HELP_255), { tar: false, oci: false });
        assert.deepEqual(parsePullHelp(""), { tar: false, oci: false });
    });

    test("asks systemd-pull and systemd once each", async () => {
        stub.onSpawn(argv => argv[1] == "--help" ? HELP_257 : argv[1] == "--version" ? "systemd 257 (257.9-1.fc42)\n+PAM\n" : undefined);
        assert.deepEqual(await readDownloadSupport(), { tar: true, oci: false, version: 257 });

        stub.onSpawn(() => stub.fail({ problem: "not-found" }));
        assert.deepEqual(await readDownloadSupport(), { tar: false, oci: false, version: null });
    });

    test("the list of downloads, as the host prints it", () => {
        const b64 = text => Buffer.from(text).toString("base64");
        assert.deepEqual(parseDownloads(
            `alpine running ${b64("docker.io/library/alpine\n")} ${b64("Pulling layer\n")}\n` +
            `base 75 ${b64("https://example.org/base.tar\n")} \n` +
            `bad 1 ${b64("x\n")} ${b64("a\nit failed\n")}\n` +
            `gone cancelled ${b64("y\n")} \nlost lost ${b64("z\n")} \n` +
            `ok 0 ${b64("w\n")} \n../evil 0 x \n\n`), [
            { name: "alpine", source: "docker.io/library/alpine", state: "running", output: ["Pulling layer"] },
            { name: "base", source: "https://example.org/base.tar", state: "refused", output: [] },
            { name: "bad", source: "x", state: "failed", output: ["a", "it failed"] },
            { name: "gone", source: "y", state: "cancelled", output: [] },
            { name: "lost", source: "z", state: "lost", output: [] },
            { name: "ok", source: "w", state: "done", output: [] },
        ]);
        assert.match(downloadFailure({ name: "base", source: "s", state: "refused", output: [] }), /base is no longer the image that was downloaded from s/);
        assert.equal(downloadFailure({ name: "bad", source: "x", state: "failed", output: ["a", "it failed"] }), "a\nit failed");
        assert.match(downloadFailure({ name: "l", source: "z", state: "lost", output: [] }), /stopped before it was complete/);
        assert.equal(downloadFailure({ name: "g", source: "y", state: "cancelled", output: [] }), null);
        assert.equal(downloadFailure({ name: "o", source: "w", state: "done", output: [] }), null);
    });

    test("what cannot be a source or a name is not handed to systemd-pull", async () => {
        for (const [source, name] of [["--force", "a"], ["a b", "a"], ["a\nb", "a"], ["", "a"], ["docker.io/x", "../a"],
            ["docker.io/x", "a b"], ["docker.io/x", ""]])
            await assert.rejects(startDownload(source, name, "no", false), JSON.stringify([source, name]));
        assert.equal(stub.spawns.length, 0);
    });

    test("du is asked in a language that this page reads", async () => {
        stub.onSpawn(argv => argv[0] == "sh" ? "4096\talpine\n123456789\tarch\n" : undefined);
        assert.deepEqual({ ...await readLayeredSizes(["alpine", "arch"]) }, { alpine: 4096, arch: 123456789 });
        assert.deepEqual(stub.spawns[0].options.environ, ["LC_ALL=C"]);
        assert.deepEqual(stub.spawns[0].argv.slice(3), ["/var/lib/machines", "alpine", "arch"]);
    });
});

/*
 * The shell
 */

describe("the shell in a container", () => {
    test("is a program for root that gets the leader and its unit, and nothing of the container", () => {
        containerShellChannel(up(tree("web"), { leader: 4242 }));
        assert.deepEqual(channels[0].spawn.slice(-5), ["cockpit-machined-helper", "shell", "4242", "systemd-nspawn@web.service", JSON.stringify(shellMessages())]);
        assert.equal(channels[0].superuser, "require");
        assert.equal(channels[0].pty, true);

        containerShellChannel(up(tree("mine", "directory", "session")));
        assert.deepEqual(channels[1].spawn, ["machinectl", "--user", "shell", "mine"]);
        assert.equal(channels[1].superuser, undefined);
    });

    const program = path.resolve("bin/cockpit-machined-helper");
    const run = (pid, words = "{}") => spawnSync(program, ["shell", pid, "", words], { encoding: "utf8" });

    test("it refuses a process of the host, before it does anything", () => {
        // this process is in no container
        const result = run(String(process.pid));
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^No shell: process \d+ is not in a container\r\n$/);
    });

    test("it says what it says in the words that it is given, and has words for all of it", () => {
        const source = ["shell", "leader", "confine"].map(name => fs.readFileSync(`programs/cockpit-machined-helper/${name}.go`, "utf8")).join("");
        const said = [...source.matchAll(/refusal\{"([^"]+)"/g)].map(m => m[1]);
        assert.ok(said.length > 5);
        assert.deepEqual([...new Set(said)].sort(), Object.keys(shellMessages()).sort());

        const words = { "No shell: $0": "[$0] -- $1", "process $0 is not in a container": "<$0>" };
        const result = run(String(process.pid), JSON.stringify(words));
        assert.equal(result.status, 1);
        assert.equal(result.stderr, `[<${process.pid}>] -- $1\r\n`);

        // words that are no good are no words
        assert.match(run(String(process.pid), "[").stderr, /^No shell: process \d+ is not in a container\r\n$/);
    });

    test("it refuses what is not a process", () => {
        for (const pid of ["", "x", "0x10", "0", "-1", "4194305000"]) {
            const result = run(pid);
            assert.equal(result.status, 1, pid);
            assert.match(result.stderr, /^No shell: /);
        }
    });

    // as root of a user namespace that has more than one user, with a container in namespaces of its own below that
    const SHOW = `
grep -E '^(Cap(Prm|Eff|Bnd|Amb)|NoNewPrivs|SigBlk)' $proc/status
for name in user mnt pid net uts ipc cgroup; do readlink $proc/ns/$name; done
echo ---
`;
    const CONTAINER = `
unshare -U sh -c 'until [ "$(id -u)" = 0 ]; do sleep 0.05; done
    exec unshare -mpfiunC setpriv --bounding-set -net_raw,-sys_admin --no-new-privs env OF_THE_CONTAINER=yes sleep 60' &
for map in gid_map uid_map; do
    until echo 0 0 1 2>/dev/null > /proc/$!/$map; do sleep 0.05; done
done
until leader=$(pgrep -P $! -xf 'sleep 60'); do sleep 0.05; done
mkdir -p "$2/sys/fs/cgroup$(sed 's/^0:://' /proc/self/cgroup)"
proc=/proc/$leader
${SHOW}
exec 9< /dev/null
OF_THE_HOST=yes "$1" --root "$2" shell $leader "" "{}" || echo "ended with $?"
`;
    const inNamespace = (args, input) => spawnSync("unshare", ["-rpf", "--map-auto", "--mount-proc", "--kill-child", ...args], { input, encoding: "utf8", timeout: 60000 });
    // where system calls are filtered, as in a container, only root of the host can read the filters
    const skip = inNamespace(["sh", "-c", "grep -q '^Seccomp:.0$' /proc/self/status && unshare -UmpfiunC true"]).status === 0
        ? false
        : "a container cannot be made here";

    test("it has what the first process of the container has, and nothing of the host", { skip }, () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-shell-"));
        try {
            const result = inNamespace(["sh", "-ec", CONTAINER, "sh", program, root], `
proc=/proc/self
${SHOW}
echo $(ls /proc/self/fd), $OF_THE_CONTAINER, $OF_THE_HOST, $TERM
exit 7
`);
            assert.equal(result.stderr, "");
            const [leader, shell, rest] = result.stdout.split("---\n");
            assert.match(leader, /^NoNewPrivs:\t1$/m);
            assert.equal(shell, leader);
            // the last one is that of ls
            assert.equal(rest, "0 1 2 3, yes, , xterm-256color\nended with 7\n");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

/*
 * The scripts, on a copy of the directories
 */

describe("another network for a container", () => {
    const made = formatSettings({ ...defaultSettings(), image: "alpine", ports: [{ protocol: "tcp", hostPort: "8080", containerPort: "80" }] }, false);

    test("a bridge keeps the published ports and everything else", () => {
        const text = withNetwork(made, "veth", "br0");
        const settings = parseSettings(text);
        assert.equal(settings.bridge, "br0");
        assert.equal(settings.network, "veth");
        assert.deepEqual(settings.ports, [{ protocol: "tcp", hostPort: "8080", containerPort: "80" }]);
        assert.equal(text.replace(/\n\[Network\][^]*/, ""), made.replace(/\n\[Network\][^]*/, ""));
        assert.ok(!text.includes("VirtualEthernet=yes"));
        // and back
        assert.equal(parseSettings(withNetwork(text, "veth", null)).bridge, null);
        assert.match(withNetwork(text, "veth", null), /\nVirtualEthernet=yes\nPort=tcp:8080:80\n$/);
    });

    test("the network of the host has no published ports", () => {
        const settings = parseSettings(withNetwork(made, "host", null));
        assert.equal(settings.network, "host");
        assert.deepEqual(settings.ports, []);
    });

    test("what the page has no field for stays, also after [Network]", () => {
        const text = "# Written by cockpit-machined\n[Exec]\nBoot=yes\n\n[Network]\nVirtualEthernet=yes\nZone=lab\n\n[Files]\nBind=/srv\n";
        assert.equal(withNetwork(text, "veth", "br0"),
                     "# Written by cockpit-machined\n[Exec]\nBoot=yes\n\n[Network]\nBridge=br0\nZone=lab\n\n[Files]\nBind=/srv\n");
        assert.equal(withNetwork("[Exec]\nBoot=yes\n", "veth", "br0"), "[Exec]\nBoot=yes\n\n[Network]\nBridge=br0\n");
    });

    test("a fixed address is for a program on a bridge", () => {
        const fixed = { address: "192.0.2.10/24", gateway: "192.0.2.1", dns: "192.0.2.53 2001:db8::53" };
        const program = { ...defaultSettings(), image: "alpine", command: ["/bin/sh"] };
        const text = formatSettings({ ...program, bridge: "br0", fixed }, false);
        assert.match(text, /^# Written by cockpit-machined\n# cockpit-machined-image=alpine\n# cockpit-machined-network=Address=192\.0\.2\.10\/24\n# cockpit-machined-network=Gateway=192\.0\.2\.1\n# cockpit-machined-network=DNS=192\.0\.2\.53\n# cockpit-machined-network=DNS=2001:db8::53\n\n/);
        assert.deepEqual(parseSettings(text).fixed, fixed);
        // the dialog for the network writes the same, and takes it away again
        assert.equal(withNetwork(formatSettings(program, false), "veth", "br0", fixed), text);
        assert.equal(withNetwork(text, "veth", "br0"), formatSettings({ ...program, bridge: "br0" }, false));
        assert.equal(parseSettings(withNetwork(text, "host", null, fixed)).fixed, null);

        for (const wrong of [{ address: "192.0.2.10" }, { address: "192.0.2.10/24\nDHCP=yes" }, { gateway: "2001:db8::1" }, { gateway: "x" }, { dns: "one.example" }])
            assert.throws(() => withNetwork(text, "veth", "br0", { ...fixed, ...wrong }), /address/i);
        assert.throws(() => formatSettings({ ...program, command: [], bridge: "br0", fixed }, false), /that runs a command/);
    });

    test("only the name of a bridge, and only for a private network", () => {
        for (const bad of ["", "br0\nPrivate=no", "a/b", "-x"])
            assert.throws(() => withNetwork(made, "veth", bad), /not a valid bridge name/);
        assert.throws(() => withNetwork(made, "host", "br0"), /not a valid bridge name/);
    });
});

describe("with files", () => {
    let tmp;
    const dir = (...parts) => path.join(tmp, ...parts);
    const machines = (...parts) => dir("var/lib/machines", ...parts);
    const nspawn = (...parts) => dir("etc/systemd/nspawn", ...parts);
    // without the lock file, which is there once something was pruned
    const trees = () => fs.readdirSync(machines()).filter(name => name != ".cockpit-machined.lock")
            .sort();
    const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content) };

    // pruning takes a lock with it
    const flock = spawnSync("flock", ["--version"]).status === 0;

    /* Everything that the scripts name is in the temporary directory */
    const moved = text => text.replace(/\/(var\/lib\/(machines|cockpit-machined)|etc\/systemd|run\/cockpit-machined)\b/g, match => tmp + match)
            .replace("/usr/lib/systemd/systemd-pull", () => tmp + "/bin/systemd-pull");

    /* Run the scripts for real, and rm.  Other commands print nothing, as before. */
    function scripts(argv) {
        if (argv[0] == "rm") {
            const files = argv.slice(2).map(moved);
            assert.ok(argv[1] == "-f" && files.every(file => file.startsWith(tmp + "/")), "rm of something else");
            files.forEach(file => fs.rmSync(file, { force: true }));
            return "";
        }
        if (argv[0] != "sh")
            return undefined;
        const result = spawnSync("sh", [argv[1], moved(argv[2]), ...argv.slice(3).map(moved)], {
            encoding: "utf8",
            input: stdin.get(argv) ?? "",
            env: { PATH: `${dir("bin")}:${process.env.PATH}`, STUB: tmp },
        });
        if (result.status !== 0)
            return stub.fail({ exit_status: result.status, message: result.stderr.trim() });
        return result.stdout;
    }

    /* A script that keeps running until its standard input ends, as a
     * process of its own: what it prints goes to stream(), as with Cockpit.
     */
    const children = [];
    function running(argv, options) {
        stub.spawns.push({ argv, options });
        stub.calls.push({ argv, options });
        const child = spawnChild("sh", [argv[1], moved(argv[2]), ...argv.slice(3).map(moved)], {
            env: { PATH: `${dir("bin")}:${process.env.PATH}`, STUB: tmp },
        });
        children.push(child);
        let stderr = "";
        let callback = null;
        child.stderr.on("data", data => { stderr += data });
        child.stdout.on("data", data => callback?.(String(data)));
        const promise = new Promise((resolve, reject) => child.on("close", status => {
            if (status === 0)
                resolve("");
            else
                reject(stub.fail({ exit_status: status, message: stderr.trim() }));
        }));
        promise.stream = cb => { callback = cb; return promise };
        promise.input = (data, more) => {
            if (data)
                child.stdin.write(data);
            if (!more)
                child.stdin.end();
            return promise;
        };
        promise.close = () => { child.kill() };
        return promise;
    }

    /* Somebody else holds the lock of a name, until release() */
    async function holding(file) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const child = spawnChild("sh", ["-c", 'exec 9>>"$0"; flock 9; echo held; read -r _', file]);
        children.push(child);
        await new Promise(resolve => child.stdout.once("data", resolve));
        return () => new Promise(resolve => { child.on("close", resolve); child.stdin.end() });
    }

    /* A layered image as systemd-pull leaves it */
    function layered(name, layers) {
        fs.mkdirSync(machines(name + ".mstack", "rw"), { recursive: true });
        layers.forEach((layer, index) => {
            fs.mkdirSync(machines(".oci-sha256:" + layer), { recursive: true });
            fs.symlinkSync("../.oci-sha256:" + layer, machines(name + ".mstack", "layer@" + index));
        });
    }

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-containers-"));
        for (const d of ["bin", "var/lib/machines", "etc/systemd/system"])
            fs.mkdirSync(dir(d), { recursive: true });
        // stand-ins: they write down how they were called, and know no machine and no failed unit
        for (const program of ["systemctl", "chattr"])
            write(dir("bin", program), `#!/bin/sh\necho "${program} $*" >> "$STUB/log"\n`);
        write(dir("bin/machinectl"), '#!/bin/sh\necho "machinectl $*" >> "$STUB/log"\n[ "$1" = show ] && [ -e "$STUB/running-$3" ] && exit 0\n' +
            '[ "$1" = show-image ] && { [ -e "$STUB/var/lib/machines/$3" ] || [ -e "$STUB/var/lib/machines/$3.mstack" ]; } && exit 0\nexit 1\n');
        write(dir("bin/pgrep"), '#!/bin/sh\n[ -e "$STUB/foreign-download" ]\n');
        for (const program of fs.readdirSync(dir("bin")))
            fs.chmodSync(dir("bin", program), 0o755);
        stub.onSpawn(scripts);
        alongside = (argv, options) => argv[0] == "sh" && /echo held/.test(argv[2] ?? "") ? running(argv, options) : null;
        // machinectl is not run through a shell
        stub.onSpawn(argv => {
            if (argv[0] != "machinectl")
                return undefined;
            const result = spawnSync(dir("bin/machinectl"), argv.slice(1), { env: { STUB: tmp, PATH: process.env.PATH } });
            return result.status === 0 ? "" : stub.fail({ exit_status: 1 });
        });
        // machined cannot remove layered images, as on Fedora
        machined = method => {
            if (method == "RemoveImage")
                throw dbusError("org.freedesktop.DBus.Error.AccessDenied", "Permission denied");
        };
    });

    afterEach(() => {
        children.splice(0).forEach(child => child.kill());
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    describe("another network for a container", () => {
        const container = { connectionName: "system", name: "web", state: "shut off" };
        const FILE = "/etc/systemd/nspawn/web.nspawn";

        test("replaces the settings, only for root", async () => {
            const text = formatSettings({ ...defaultSettings(), env: ["SECRET=x"] }, false);
            write(nspawn("web.nspawn"), text);
            stub.files[FILE] = text;
            await containerSetNetwork(container, "veth", "br0");
            const now = fs.readFileSync(nspawn("web.nspawn"), "utf8");
            assert.equal(parseSettings(now).bridge, "br0");
            assert.deepEqual(parseSettings(now).env, ["SECRET=x"]);
            assert.equal(fs.statSync(nspawn("web.nspawn")).mode & 0o777, 0o600);
            assert.ok(!fs.existsSync(nspawn("web.nspawn.new")));
        });

        test("leaves settings of somebody else alone", async () => {
            write(nspawn("web.nspawn"), "[Exec]\nBoot=yes\n");
            stub.files[FILE] = "[Exec]\nBoot=yes\n";
            await assert.rejects(containerSetNetwork(container, "veth", "br0"), /not created on this page/);
            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), "[Exec]\nBoot=yes\n");
            await assert.rejects(containerSetNetwork({ ...container, name: "other" }, "host", null), /not created on this page/);
            await assert.rejects(containerSetNetwork({ ...container, connectionName: "session" }, "host", null), /only be changed for system containers/);
        });
    });

    describe("the listing", () => {
        test("finds the files of containers, images, units and sources", async () => {
            write(nspawn("web.nspawn"), "# cockpit-machined-image=alpine\n[Exec]\nBoot=no\nParameters=/bin/httpd -f\n");
            write(machines("alpine.nspawn"), "[Exec]\nBoot=no\nParameters=/bin/sh\n");
            write(dir("etc/systemd/system/systemd-nspawn@web.service.d/50-cockpit.conf"), "[Service]\nCPUWeight=50\n");
            write(dir("etc/systemd/system/systemd-nspawn@web.service.d/90-other.conf"), "[Service]\nCPUWeight=1\n");
            write(dir("var/lib/cockpit-machined/images/alpine"), "docker.io/library/alpine:latest\nno\n");
            write(dir("bin/systemctl"), '#!/bin/sh\necho "systemd-nspawn@web.service loaded failed failed Container web"\n');

            const store = await readContainerStore();

            assert.equal(store.readable, true);
            assert.deepEqual(Object.keys(store.containers), ["web"]);
            assert.deepEqual(store.containers.web.command, ["/bin/httpd", "-f"]);
            assert.equal(store.containers.web.cpuWeight, 50);
            assert.deepEqual(store.imageDefaults.alpine.command, ["/bin/sh"]);
            assert.deepEqual({ ...store.sources }, { alpine: { source: "docker.io/library/alpine:latest", verify: "no" } });
            assert.deepEqual(store.failed, ["web"]);
            assert.equal(stub.spawns[0].options.superuser, "require");
        });

        test("a file of an image cannot make records, stop the reader or name another file", async () => {
            write(nspawn("web.nspawn"), "[Exec]\nBoot=no\nParameters=/bin/httpd\n");
            // old separators, a line that looks like a record, no line feed at the end, and a section called constructor
            write(machines("evil.nspawn"), "[constructor]\nx=1\n\x1esource/debian\x1fhttp://evil/x.tar\nno\n" +
                "\nsource/debian " + b64("http://evil/x.tar\nno\n") + "\ncontainer/web " + b64("[Exec]\nBoot=no\nParameters=/evil\n"));
            write(machines("bin.nspawn"), Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x1e, 0x1f]));
            write(dir("secret"), "[Exec]\nBoot=no\nParameters=/secret\n");
            fs.symlinkSync(dir("secret"), machines("link.nspawn"));
            write(machines("a b.nspawn"), "[Exec]\n");
            write(machines("debian", "etc/os-release"), "");

            const store = await readContainerStore();

            assert.equal(store.readable, true);
            assert.deepEqual(Object.keys(store.sources), []);
            assert.deepEqual(store.containers.web.command, ["/bin/httpd"]);
            assert.deepEqual(Object.keys(store.imageDefaults).sort(), ["bin", "evil"]);
            // nothing is a container that was not one
            assert.equal(isImage(tree("debian", "directory"), store), true);
            assert.equal(isContainer(tree("web"), store), true);
        });

        test("containers whose image has other layers now, and those with an earlier version", async () => {
            layered("alpine", ["aaa", "bbb"]);
            layered("web", ["aaa", "bbb"]);
            layered("old", ["aaa", "zzz"]);
            layered("lost", ["aaa"]);
            fs.mkdirSync(machines("web.mstack/rw"), { recursive: true });
            fs.mkdirSync(machines(".cockpit-previous/web.mstack/rw"), { recursive: true });
            for (const [name, image] of [["web", "alpine"], ["old", "alpine"], ["lost", "gone"], ["none", "alpine"]])
                write(nspawn(name + ".nspawn"), `# cockpit-machined-image=${image}\n[Exec]\nBoot=yes\n`);

            const store = await readContainerStore();
            assert.equal(store.readable, true);
            assert.deepEqual(store.outdated, ["old"]);
            assert.deepEqual(store.previous, ["web"]);
            assert.equal(canUpdate({ ...tree("old"), image: { type: "mstack" } }, store), true);
            assert.equal(canUpdate({ ...tree("old"), image: { type: "directory" } }, store), false);
            assert.equal(canUpdate({ ...tree("other"), image: { type: "mstack" } }, store), false);
        });

        test("empty directories make an empty listing that can be relied on", async () => {
            const store = await readContainerStore();
            assert.equal(store.readable, true);
            assert.deepEqual([Object.keys(store.containers), Object.keys(store.imageDefaults), store.failed], [[], [], []]);
        });

        test("a listing that fails says nothing about what is a container", async () => {
            stub.onSpawn(() => stub.fail({ problem: "access-denied" }));
            const store = await readContainerStore();
            assert.equal(store.readable, false);
            assert.equal(isImage(tree("web"), store), false);
        });
    });

    describe("making a container", () => {
        const WEB = { command: ["/bin/httpd", "-f"], env: ["SECRET=hunter2"], network: "host", restart: "always" };

        test("of a layered image: the settings first, then the tree, then the start at boot", async () => {
            layered("alpine", ["aaa", "bbb"]);

            await containerCreate(tree("alpine"), "web", settings(WEB));

            const file = nspawn("web.nspawn");
            assert.equal(fs.readFileSync(file, "utf8"), formatSettings(settings({ ...WEB, image: "alpine" }), true));
            // the environment is for root alone
            assert.equal(fs.statSync(file).mode & 0o777, 0o600);
            assert.deepEqual(fs.readdirSync(machines("web.mstack")).sort(), ["layer@0", "layer@1", "rw"]);
            assert.equal(fs.readlinkSync(machines("web.mstack/layer@1")), "../.oci-sha256:bbb");
            assert.deepEqual(fs.readdirSync(machines("web.mstack/rw")), []);
            assert.equal(stub.replaced["/etc/systemd/system/systemd-nspawn@web.service.d/50-cockpit.conf"],
                         "# Written by cockpit-machined\n[Service]\nRestart=always\nTimeoutStopSec=10s\n");

            // what was called, in order
            const order = stub.calls.map(c => c.file ? "file" : c.argv[0] == "sh" ? c.argv[2].match(/mkdir "\$2\.mstack"|set -C|echo held/)?.[0] : c.argv.slice(0, 2).join(" "));
            assert.deepEqual(order, ["echo held", "set -C", "mkdir -p", "file", "systemctl daemon-reload", 'mkdir "$2.mstack"', "systemctl enable"]);
            assert.equal(dbusCalls.length, 0);
        });

        test("a name that is taken is refused, and what has it is left alone", async () => {
            layered("alpine", ["aaa"]);
            write(nspawn("web.nspawn"), "mine\n");
            layered("other", ["aaa"]);
            fs.mkdirSync(machines("plain"));

            // settings that somebody wrote by hand, for a container that is still to come
            await assert.rejects(containerCreate(tree("alpine"), "web", settings(WEB)), /web\.nspawn already exists/);
            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), "mine\n");
            assert.equal(fs.existsSync(machines("web.mstack")), false);

            for (const name of ["other", "plain", "alpine"]) {
                await assert.rejects(containerCreate(tree("alpine"), name, settings(WEB)), /already exists/);
                assert.equal(fs.existsSync(nspawn(name + ".nspawn")), false);
            }
            assert.deepEqual(fs.readdirSync(machines("other.mstack")).sort(), ["layer@0", "rw"]);
            assert.deepEqual(trees(), [".oci-sha256:aaa", "alpine.mstack", "other.mstack", "plain"]);

            // a copy of that name that machined is still making
            fs.mkdirSync(machines(".#copy0123456789abcdef"));
            await assert.rejects(containerCreate(tree("alpine"), "copy", settings(WEB)), { message: "copy is still being copied." });
            assert.equal(fs.existsSync(nspawn("copy.nspawn")), false);
            fs.rmdirSync(machines(".#copy0123456789abcdef"));
        });

        test("settings of ours without a tree are from a creation that was cut short, and do not keep the name", async () => {
            layered("alpine", ["aaa"]);
            write(nspawn("web.nspawn"), "# Written by cockpit-machined\n# cockpit-machined-image=gone\n\n[Exec]\nBoot=yes\n");

            await containerCreate(tree("alpine"), "web", settings(WEB));

            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), formatSettings(settings({ ...WEB, image: "alpine" }), true));
            assert.equal(fs.statSync(nspawn("web.nspawn")).mode & 0o777, 0o600);
        });

        test("a simultaneous create leaves the successful container's own settings intact", async () => {
            layered("alpine", ["aaa"]);
            layered("other", ["bbb"]);
            const images = ["alpine", "other"];
            const results = await Promise.allSettled(images.map(image => containerCreate(tree(image), "web", settings(WEB))));
            const successes = results.flatMap((result, i) => result.status == "fulfilled" ? [images[i]] : []);
            assert.equal(successes.length, 1);
            assert.equal(fs.existsSync(machines("web.mstack")), true);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), true, "failed creator deleted the winning container's settings");
            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), formatSettings(settings({ ...WEB, image: successes[0] }), true));
            // the tree is that of the same image
            const layer = successes[0] == "alpine" ? "aaa" : "bbb";
            assert.equal(fs.readlinkSync(machines("web.mstack/layer@0")), "../.oci-sha256:" + layer);
            assert.match(results.find(r => r.status == "rejected").reason.message, /web is already being created/);
        });

        test("while one create fails, another is refused, and a later one succeeds", async () => {
            fs.mkdirSync(machines("debian"));
            layered("other", ["bbb"]);
            // machined copies, and fails half way when the test says so
            let fail;
            const failing = new Promise(resolve => { fail = resolve });
            let copying;
            const started = new Promise(resolve => { copying = resolve });
            machined = async method => {
                if (method == "CloneImage") {
                    fs.mkdirSync(machines("web"));
                    copying();
                    await failing;
                    throw dbusError("org.freedesktop.DBus.Error.IOError", "No space left on device");
                }
                throw dbusError("org.freedesktop.DBus.Error.AccessDenied", "Permission denied");
            };

            const first = containerCreate(tree("debian", "directory"), "web", settings(WEB));
            await started;
            await assert.rejects(containerCreate(tree("other"), "web", settings(WEB)), /web is already being created/);
            assert.match(fs.readFileSync(nspawn("web.nspawn"), "utf8"), /cockpit-machined-image=debian/);
            fail();
            await assert.rejects(first, /No space left/);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
            assert.deepEqual(trees(), [".oci-sha256:bbb", "debian", "other.mstack"]);

            await containerCreate(tree("other"), "web", settings(WEB));
            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), formatSettings(settings({ ...WEB, image: "other" }), true));
            assert.equal(fs.readlinkSync(machines("web.mstack/layer@0")), "../.oci-sha256:bbb");
            // the name is not held anymore
            assert.deepEqual(fs.readdirSync(dir("var/lib/cockpit-machined/creating")), []);
        });

        test("settings without a tree are left alone while somebody makes that container", async () => {
            layered("alpine", ["aaa"]);
            const settingsText = "# Written by cockpit-machined\n# cockpit-machined-image=other\n\n[Exec]\nBoot=yes\n";
            write(nspawn("web.nspawn"), settingsText);
            const release = await holding(dir("var/lib/cockpit-machined/creating/web.lock"));

            await assert.rejects(containerCreate(tree("alpine"), "web", settings(WEB)), /web is already being created/);
            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), settingsText);

            // once nobody is at it anymore, they are what is left of a creation that was cut short
            await release();
            await containerCreate(tree("alpine"), "web", settings(WEB));
            assert.equal(fs.readFileSync(nspawn("web.nspawn"), "utf8"), formatSettings(settings({ ...WEB, image: "alpine" }), true));
        });

        test("a tree that cannot be made leaves nothing behind", async () => {
            // an image that went away, or lost a layer, in between
            fs.mkdirSync(machines("alpine.mstack"));
            fs.symlinkSync("../.oci-sha256:gone", machines("alpine.mstack/layer@0"));
            write(dir("bin/cp"), "#!/bin/sh\nexit 1\n");
            fs.chmodSync(dir("bin/cp"), 0o755);

            await assert.rejects(containerCreate(tree("alpine"), "web", settings(WEB)));

            assert.deepEqual(trees(), ["alpine.mstack"]);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
            assert.equal(fs.existsSync(dir("etc/systemd/system/systemd-nspawn@web.service.d")), false);
            // and a second try is not told that the name is taken
            fs.rmSync(dir("bin/cp"));
            fs.mkdirSync(machines(".oci-sha256:gone"));
            await containerCreate(tree("alpine"), "web", settings(WEB));
            assert.deepEqual(fs.readdirSync(machines("web.mstack")).sort(), ["layer@0", "rw"]);
        });

        test("settings that cannot be written make nothing at all", async () => {
            layered("alpine", ["aaa"]);
            await assert.rejects(containerCreate(tree("alpine"), "web", settings({ env: ["A=1\rCapability=all"] })));
            await assert.rejects(containerCreate(tree("alpine"), "web", settings({ extra: ["Capability=all"] })));
            await assert.rejects(containerCreate(tree("alpine"), "we b", settings()));
            await assert.rejects(containerCreate(tree("alpine"), "../web", settings()));
            await assert.rejects(containerCreate(tree("alpine"), "web", settings({ bridge: "br0\nx" })));
            assert.equal(stub.spawns.length, 0);
            assert.deepEqual(fs.readdirSync(nspawn("..")), ["system"]);
        });

        test("a port that the host has is refused before anything is made", async () => {
            layered("alpine", ["aaa"]);
            stub.onSpawn(argv => argv[0] == "ss" ? (argv[1] == "-Htlnp" ? 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n' : "") : undefined);
            const ports = [{ protocol: "tcp", hostPort: "22", containerPort: "22" }];

            await assert.rejects(containerCreate(tree("alpine"), "web", settings({ ports })), /Port 22\/tcp is in use on the host by sshd/);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
            assert.equal(fs.existsSync(machines("web.mstack")), false);

            // the same port of the network of the host is not published, and nobody is asked
            await containerCreate(tree("alpine"), "web", settings({ ports, network: "host" }));
            assert.equal(fs.existsSync(machines("web.mstack")), true);
        });

        test("a port that another container publishes is refused", async () => {
            layered("alpine", ["aaa"]);
            const ports = [{ protocol: "udp", hostPort: "5000", containerPort: "5000" }];
            await containerCreate(tree("alpine"), "one", settings({ ports }));
            await assert.rejects(containerCreate(tree("alpine"), "two", settings({ ports })), /Port 5000\/udp is already published by container one/);
            assert.equal(fs.existsSync(nspawn("two.nspawn")), false);
        });

        test("of an image that is copied: machined copies it, and a copy that fails is cleaned up", async () => {
            fs.mkdirSync(machines("debian"));
            machined = method => {
                if (method == "CloneImage") {
                    // half a copy
                    fs.mkdirSync(machines("web"));
                    throw dbusError("org.freedesktop.DBus.Error.IOError", "No space left on device");
                }
                throw dbusError("org.freedesktop.DBus.Error.AccessDenied", "Permission denied");
            };

            await assert.rejects(containerCreate(tree("debian", "directory"), "web", settings(WEB)), /No space left/);

            assert.deepEqual(dbusCalls[0], { method: "CloneImage", args: ["debian", "web", false] });
            assert.deepEqual(trees(), ["debian"]);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
        });

        test("where machined is not allowed to copy, the tree is copied directly, as it is", async () => {
            write(machines("debian/etc/os-release"), "ID=debian\n");
            write(machines("debian/.hidden"), "");
            fs.symlinkSync("etc/os-release", machines("debian/link"));
            fs.chmodSync(machines("debian"), 0o750);
            machined = () => { throw dbusError("org.freedesktop.DBus.Error.AccessDenied", "Permission denied") };

            await containerCreate(tree("debian", "directory"), "web", settings(WEB));

            assert.deepEqual(fs.readdirSync(machines("web")).sort(), [".hidden", "etc", "link"]);
            assert.equal(fs.readFileSync(machines("web/etc/os-release"), "utf8"), "ID=debian\n");
            assert.equal(fs.readlinkSync(machines("web/link")), "etc/os-release");
            assert.equal(fs.statSync(machines("web")).mode & 0o777, 0o750);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), true);
            // a volume of it maps the users of its namespace
            assert.doesNotMatch(fs.readFileSync(nspawn("web.nspawn"), "utf8"), /PrivateUsers|DropCapability/);
        });

        test("a direct copy that fails leaves nothing behind, and no tree of somebody else is touched", async () => {
            machined = () => { throw dbusError("org.freedesktop.DBus.Error.AccessDenied", "Permission denied") };

            // the image is a link to somewhere else
            fs.mkdirSync(dir("elsewhere"));
            fs.symlinkSync(dir("elsewhere"), machines("debian"));
            await assert.rejects(containerCreate(tree("debian", "directory"), "web", settings(WEB)), /not a directory/);
            assert.deepEqual(trees(), ["debian"]);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);

            // a copy that stops half way
            fs.rmSync(machines("debian"));
            write(machines("debian/file"), "x");
            write(dir("bin/cp"), '#!/bin/sh\nmkdir -p "$STUB/var/lib/machines/web/half"\nexit 1\n');
            fs.chmodSync(dir("bin/cp"), 0o755);
            await assert.rejects(containerCreate(tree("debian", "directory"), "web", settings(WEB)));
            assert.deepEqual(trees(), ["debian"]);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
        });

        test("a tree that turned up under the name meanwhile is not removed with the settings", async () => {
            fs.mkdirSync(machines("debian"));
            machined = method => {
                if (method == "CloneImage") {
                    write(machines("web/data"), "of somebody else");
                    throw dbusError("org.freedesktop.DBus.Error.FileExists", "File exists");
                }
                return null;
            };

            await assert.rejects(containerCreate(tree("debian", "directory"), "web", settings(WEB)), /File exists/);

            assert.equal(fs.readFileSync(machines("web/data"), "utf8"), "of somebody else");
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
        });

        test("a copy that takes too long is left to machined, with its settings", async () => {
            fs.mkdirSync(machines("debian"));
            machined = method => {
                if (method == "CloneImage")
                    throw dbusError("org.freedesktop.DBus.Error.NoReply", "Method call timed out");
            };

            await assert.rejects(containerCreate(tree("debian", "directory"), "web", settings(WEB)), /takes longer/);

            assert.equal(fs.existsSync(nspawn("web.nspawn")), true);
        });
    });

    describe("deleting", () => {
        const container = name => {
            layered(name, ["aaa", name]);
            write(nspawn(name + ".nspawn"), "[Exec]\nBoot=yes\n");
            write(dir(`etc/systemd/system/systemd-nspawn@${name}.service.d/50-cockpit.conf`), "[Service]\n");
        };

        test("a container: stopped first, the tree before the settings, and its own layers last", { skip: !flock }, async () => {
            layered("alpine", ["aaa"]);
            container("web");

            await containerDelete(tree("web"));

            assert.deepEqual(trees(), [".oci-sha256:aaa", "alpine.mstack"]);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), false);
            assert.equal(fs.existsSync(dir("etc/systemd/system/systemd-nspawn@web.service.d")), false);
            assert.deepEqual(stub.spawns[0].argv, ["systemctl", "stop", "systemd-nspawn@web.service"]);
            const order = [
                stub.spawns.findIndex(s => s.argv[0] == "machinectl" && s.argv[1] == "show"),
                stub.spawns.findIndex(s => /rm -rf --one-file-system/.test(s.argv[2] ?? "")),
                stub.spawns.findIndex(s => /rm -f .*\.nspawn/.test(s.argv[2] ?? "")),
                stub.spawns.findIndex(s => /oci-sha256/.test(s.argv[2] ?? "")),
            ];
            assert.deepEqual(order, [...order].sort((a, b) => a - b));
            assert.equal(order.includes(-1), false);
        });

        test("the layers of an earlier version stay with it, and go with it", { skip: !flock }, async () => {
            layered("alpine", ["aaa"]);
            container("web");
            container("db");
            fs.mkdirSync(machines(".cockpit-previous"));
            fs.renameSync(machines("db.mstack"), machines(".cockpit-previous/web.mstack"));
            fs.rmSync(nspawn("db.nspawn"));

            await containerRename(tree("web"), "www");
            assert.deepEqual(fs.readdirSync(machines(".cockpit-previous")), ["www.mstack"]);
            fs.mkdirSync(machines(".oci-sha256:unused"));
            container("x");
            await containerDelete(tree("x"));
            assert.deepEqual(trees(), [".cockpit-previous", ".oci-sha256:aaa", ".oci-sha256:db", ".oci-sha256:web", "alpine.mstack", "www.mstack"]);

            await containerForgetPrevious(tree("www"));
            assert.deepEqual(trees(), [".cockpit-previous", ".oci-sha256:aaa", ".oci-sha256:web", "alpine.mstack", "www.mstack"]);
        });

        test("a container goes with its earlier version", { skip: !flock }, async () => {
            container("web");
            fs.mkdirSync(machines(".cockpit-previous/web.mstack/rw"), { recursive: true });
            await containerDelete(tree("web"));
            assert.deepEqual(fs.readdirSync(machines(".cockpit-previous")), []);
        });

        test("a container that runs after all keeps everything", async () => {
            container("web");
            write(dir("running-web"), "");
            mock.timers.enable({ apis: ["setTimeout"] });
            try {
                const deleting = assert.rejects(containerDelete(tree("web")), /web is running/);
                for (let i = 0; i < 200; i++) {
                    await new Promise(resolve => setImmediate(resolve));
                    mock.timers.tick(300);
                }
                await deleting;
            } finally {
                mock.timers.reset();
            }

            assert.equal(fs.existsSync(machines("web.mstack/rw")), true);
            assert.equal(fs.existsSync(nspawn("web.nspawn")), true);
            assert.equal(dbusCalls.length, 0);
        });

        test("an image that machined says is in use is not removed behind its back", async () => {
            fs.mkdirSync(machines("debian"));
            machined = () => { throw dbusError("System.Error.EBUSY", "Device or resource busy") };

            await assert.rejects(imageDelete(tree("debian", "directory")), /busy/);

            assert.equal(fs.existsSync(machines("debian")), true);
        });

        test("an image goes with what its download left, and with the layers that only it used", { skip: !flock }, async () => {
            layered("alpine", ["aaa", "bbb"]);
            layered("arch", ["bbb", "ccc"]);
            write(machines("alpine.nspawn"), "[Exec]\n");
            write(machines("alpine.oci-config"), "{}");
            write(dir("var/lib/cockpit-machined/images/alpine"), "docker.io/library/alpine\nno\n");

            await imageDelete(tree("alpine"));

            assert.deepEqual(trees(), [".oci-sha256:bbb", ".oci-sha256:ccc", "arch.mstack"]);
            assert.deepEqual(fs.readdirSync(dir("var/lib/cockpit-machined/images")), []);
        });

        test("an unused image is only pruned when the host finds no container of it, and its source", { skip: !flock }, async () => {
            layered("alpine", ["aaa"]);
            fs.mkdirSync(machines("plain"));
            write(nspawn("web.nspawn"), "# Written by cockpit-machined\n# cockpit-machined-image=alpine \n[Exec]\nBoot=yes\n");
            write(dir("var/lib/cockpit-machined/images/alpine"), "docker.io/library/alpine\nno\n");

            await assert.rejects(imageDelete(tree("alpine"), true), /alpine is in use, or was not downloaded here/);
            // not downloaded here
            await assert.rejects(imageDelete(tree("plain", "directory"), true), /plain is in use/);
            assert.deepEqual(trees(), [".oci-sha256:aaa", "alpine.mstack", "plain"]);

            write(nspawn("web.nspawn"), "# Written by cockpit-machined\n# cockpit-machined-image=alpine2\n[Exec]\nBoot=yes\n");
            await imageDelete(tree("alpine"), true);
            assert.deepEqual(trees(), ["plain"]);
        });

        test("a tree that only machined can find is not reported as removed when it is not", async () => {
            // "debian" is a link to somewhere else, which the script leaves alone
            fs.mkdirSync(dir("elsewhere"));
            fs.symlinkSync(dir("elsewhere"), machines("debian"));

            await assert.rejects(imageDelete(tree("debian", "directory")), /Permission denied/);

            assert.equal(fs.existsSync(dir("elsewhere")), true);
        });

        test("layers are left alone while a download that was not started here runs", async () => {
            layered("alpine", ["aaa"]);
            fs.mkdirSync(machines(".oci-sha256:fresh"));
            write(dir("foreign-download"), "");

            await imageDelete(tree("alpine"));

            assert.deepEqual(trees(), [".oci-sha256:aaa", ".oci-sha256:fresh"]);
        });

        test("names that are no names of trees are refused", async () => {
            fs.mkdirSync(machines("debian"));
            for (const name of ["../etc", ".hidden", "a/b", ""]) {
                await assert.rejects(imageDelete(tree(name, "directory")), JSON.stringify(name));
            }
            assert.deepEqual(trees(), ["debian"]);
        });
    });

    describe("downloads in the background", () => {
        const downloads = (...parts) => dir("run/cockpit-machined/downloads", ...parts);

        beforeEach(() => {
            // setsid and the scope run what they are given at once; a unit is active while $STUB/active-UNIT is there
            write(dir("bin/setsid"), '#!/bin/sh\n[ "$1" = -f ] && shift\n"$@"\n');
            write(dir("bin/systemd-run"), '#!/bin/sh\necho "systemd-run $*" >> "$STUB/log"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n');
            write(dir("bin/systemctl"), '#!/bin/sh\necho "systemctl $*" >> "$STUB/log"\n' +
                  'if [ "$1" = -q ] && [ "$2" = is-active ]; then [ -e "$STUB/active-$3" ]; exit; fi\n' +
                  'if [ "$1" = stop ]; then rm -f "$STUB/active-$2"; fi\nexit 0\n');
            // writes down how it was called, and whether it held the lock; fails when $STUB/fail is there
            write(dir("bin/systemd-pull"), '#!/bin/sh\necho "$*" > "$STUB/pulled"\n' +
                  'flock -n "$STUB/var/lib/machines/.cockpit-machined.lock" true && echo free >> "$STUB/pulled"\n' +
                  'if [ -e "$STUB/fail" ]; then echo "Pulling"; echo "it failed" >&2; exit 1; fi\necho "Pulling"; echo "Exiting."\n');
            for (const program of ["setsid", "systemd-run", "systemctl", "systemd-pull"])
                fs.chmodSync(dir("bin", program), 0o755);
        });

        const log = () => fs.existsSync(dir("log")) ? fs.readFileSync(dir("log"), "utf8") : "";

        test("a download runs in a scope of its own under the lock, keeps where it came from, and is taken off the list once", { skip: !flock }, async () => {
            await startDownload("docker.io/library/alpine:latest", "alpine", "checksum", false);

            assert.match(log(), /^systemd-run --scope --quiet --collect --unit=cockpit-machined-download-alpine-\d+\.scope -- sh -c /m);
            const pulled = fs.readFileSync(dir("pulled"), "utf8");
            assert.equal(pulled, "--class=machine --keep-download=no --verify=no oci -- docker.io/library/alpine:latest alpine\n");
            assert.equal(fs.readFileSync(dir("var/lib/cockpit-machined/images/alpine"), "utf8"), "docker.io/library/alpine:latest\nchecksum\n");
            assert.equal(fs.statSync(dir("var/lib/cockpit-machined/images/alpine")).mode & 0o777, 0o600);
            assert.equal(fs.statSync(downloads("alpine")).mode & 0o777, 0o700);

            assert.deepEqual(await readDownloads(), [{ name: "alpine", source: "docker.io/library/alpine:latest", state: "done", output: ["Pulling"] }]);
            assert.equal(await forgetDownload("alpine"), true);
            assert.equal(await forgetDownload("alpine"), false);
            assert.deepEqual(await readDownloads(), []);
            assert.deepEqual(fs.readdirSync(downloads()), []);
        });

        test("an archive is verified and comes without the settings of its server", { skip: !flock }, async () => {
            await startDownload("https://example.com/a.tar.xz", "a", "signature", false);
            assert.equal(fs.readFileSync(dir("pulled"), "utf8"),
                         "--class=machine --keep-download=no --settings=no --verify=signature tar -- https://example.com/a.tar.xz#signature a\n");
        });

        test("a name that is being downloaded is not started twice", async () => {
            fs.mkdirSync(downloads("alpine"), { recursive: true });
            await assert.rejects(startDownload("docker.io/library/alpine", "alpine", "no", false), /alpine is already being downloaded/);
            assert.equal(fs.existsSync(dir("pulled")), false);
        });

        test("a failed download says what systemd-pull said last, and keeps no source", { skip: !flock }, async () => {
            write(dir("fail"), "");
            await startDownload("docker.io/library/nope", "nope", "no", false);
            const [download] = await readDownloads();
            assert.equal(download.state, "failed");
            assert.match(downloadFailure(download), /it failed/);
            assert.equal(fs.existsSync(dir("var/lib/cockpit-machined/images/nope")), false);
        });

        test("a forced pull replaces only what is still the image from there, checked under the lock", { skip: !flock }, async () => {
            // still the same: it runs
            write(dir("var/lib/cockpit-machined/images/base"), "https://example.org/base.tar\nsignature\n");
            await startDownload("https://example.org/base.tar", "base", "signature", true);
            assert.match(fs.readFileSync(dir("pulled"), "utf8"), /^--class=machine --keep-download=no --force /);
            assert.equal((await readDownloads())[0].state, "done");
            await forgetDownload("base");
            fs.rmSync(dir("pulled"));

            // another session gave the name to a container meanwhile
            write(nspawn("base.nspawn"), "[Exec]\nBoot=yes\n");
            await startDownload("https://example.org/base.tar", "base", "signature", true);
            const [refused] = await readDownloads();
            assert.equal(refused.state, "refused");
            assert.match(downloadFailure(refused), /base is no longer the image that was downloaded from https:\/\/example.org\/base.tar/);
            assert.equal(fs.existsSync(dir("pulled")), false);
            await forgetDownload("base");
            fs.rmSync(nspawn("base.nspawn"));

            // or it came from somewhere else by now
            write(dir("var/lib/cockpit-machined/images/base"), "https://example.org/other.tar\nno\n");
            await startDownload("https://example.org/base.tar", "base", "signature", true);
            assert.equal((await readDownloads())[0].state, "refused");
            assert.equal(fs.existsSync(dir("pulled")), false);
            assert.equal(fs.readFileSync(dir("var/lib/cockpit-machined/images/base"), "utf8"), "https://example.org/other.tar\nno\n");
        });

        test("a download that runs is cancelled by stopping its scope, and one that is gone without a word is lost", async () => {
            for (const name of ["slow", "gone"]) {
                fs.mkdirSync(downloads(name), { recursive: true });
                write(downloads(name, "source"), `https://example.org/${name}.tar\n`);
                write(downloads(name, "unit"), `unit-${name}\n`);
                write(downloads(name, "log"), "Downloading\r50%\r");
                const started = new Date(Date.now() - 60000);
                fs.utimesSync(downloads(name, "unit"), started, started);
            }
            write(dir("active-unit-slow"), "");
            assert.deepEqual((await readDownloads()).map(d => [d.name, d.state, d.output]), [
                ["gone", "lost", []], ["slow", "running", ["Downloading", "50%"]]
            ].map(([n, st, o]) => [n, st, n == "gone" ? ["Downloading", "50%"] : o]));
            assert.equal(await forgetDownload("slow"), false, "a download that runs is not forgotten");

            await cancelDownload("slow");
            assert.match(log(), /^systemctl stop unit-slow$/m);
            assert.equal(fs.readFileSync(downloads("slow", "status"), "utf8"), "cancelled\n");
            assert.equal((await readDownloads()).find(d => d.name == "slow").state, "cancelled");
            assert.equal(await forgetDownload("slow"), true);
            assert.equal(await forgetDownload("gone"), true);
            assert.deepEqual(fs.readdirSync(downloads()).filter(n => !n.includes(".")), []);
        });

        test("a download that was just started runs before systemd has its scope, and another session does not take it for lost", async () => {
            fs.mkdirSync(downloads("new"), { recursive: true });
            write(downloads("new", "source"), "https://example.org/new.tar\n");
            write(downloads("new", "unit"), "unit-new\n");
            assert.equal((await readDownloads())[0].state, "running");
            assert.equal(await forgetDownload("new"), false);
            assert.equal(fs.existsSync(downloads("new")), true);

            // cancelled meanwhile: it says so before its scope is stopped
            await cancelDownload("new");
            assert.equal(fs.readFileSync(downloads("new", "status"), "utf8"), "cancelled\n");
            assert.equal(await forgetDownload("new"), true);
        });
    });

    describe("the lock", () => {
        test("pruning waits for a download to end", { skip: !flock }, async () => {
            layered("alpine", ["aaa"]);
            fs.mkdirSync(machines(".oci-sha256:fresh"));
            // a download that has a layer on disk and holds the lock
            const lock = machines(".cockpit-machined.lock");
            const download = spawnSync("sh", ["-c", `exec 9>"${lock}"; flock 9; (sleep 1.5; ln -s ../.oci-sha256:fresh "${machines("alpine.mstack")}/layer@1") &`],
                                       { stdio: "ignore" });
            assert.equal(download.status, 0);

            const started = Date.now();
            await imageDelete(tree("gone"));

            assert.ok(Date.now() - started >= 1000, "pruned while the lock was held");
            assert.equal(fs.existsSync(machines(".oci-sha256:fresh")), true);
            assert.equal(fs.existsSync(machines(".oci-sha256:aaa")), true);
        });
    });
});

describe("revalidating a destructive image operation", () => {
    const image = tree("base", "directory");
    const source = "source/base " + b64("https://example.org/base.tar\nsignature\n") + "\nfailed/ \n";

    beforeEach(async () => {
        appState.machines = [image];
        stub.onSpawn(argv => argv[0] == "sh" && argv[2].includes("emit()") ? source : undefined);
        await containerState.refresh();
        assert.equal(containerState.prunable(image), true);
    });

    afterEach(() => {
        appState.machines = [];
        containerState.store = emptyStore();
    });

    test("pruning requires a successful fresh read of the container settings", async t => {
        // While the confirmation is open a new container appears. Reading its settings fails.
        t.mock.method(appState, "refresh", async () => { appState.machines = [image, tree("web", "directory")] });
        stub.onSpawn(() => stub.fail({ problem: "disconnected" }));
        await containerState.refreshAll();
        const now = containerState.images().find(i => i.name == image.name);
        assert.ok(!now || !containerState.prunable(now), "stale source metadata still authorizes deletion");

        // until a read works again, and says that nothing uses it
        stub.onSpawn(argv => argv[0] == "sh" && argv[2].includes("emit()") ? source : undefined);
        await containerState.refreshAll();
        assert.equal(containerState.prunable(image), true);
    });

    test("a container counts as a user of its image even when machined does not list it", async t => {
        t.mock.method(appState, "refresh", async () => {});
        stub.onSpawn(argv => argv[0] == "sh" && argv[2].includes("emit()")
            ? source.replace("failed/", "container/web " + b64("# cockpit-machined-image=base\n[Exec]\nBoot=yes\n") + "\nfailed/")
            : undefined);
        await containerState.refreshAll();
        assert.equal(containerState.prunable(image), false);
    });

    test("an image that is being pulled is not pruned, also when another session pulls it", async t => {
        t.mock.method(appState, "refresh", async () => {});
        const listing = "base running " + b64("https://example.org/base.tar\n") + " " + b64("Pulling\n") + "\n";
        stub.onSpawn(argv => argv[0] == "sh" && argv[2].includes("cd /run/cockpit-machined/downloads") ? listing : undefined);
        await containerState.readDownloads();
        assert.deepEqual(containerState.downloads.map(d => [d.name, d.progress]), [["base", "Pulling"]]);
        assert.equal(containerState.prunable(image), false);
        assert.equal(containerState.pull("https://example.org/base.tar", "base", "signature", true), false);

        stub.onSpawn(argv => argv[0] == "sh" && argv[2].includes("cd /run/cockpit-machined/downloads") ? "" : undefined);
        await containerState.readDownloads();
        assert.equal(containerState.downloads.length, 0);
        assert.equal(containerState.prunable(image), true);
    });

    test("an image that is needed is only downloaded when it is not here", async t => {
        let machines = [image];
        let files = source;
        let listing = "";
        const started = [];
        t.mock.method(appState, "refresh", async () => { appState.machines = machines });
        stub.onSpawn(argv => {
            if (argv[0] != "sh")
                return undefined;
            if (argv[2].includes("emit()"))
                return files;
            if (argv[2].includes("cd /run/cockpit-machined/downloads"))
                return listing;
            if (argv[2].includes("setsid -f systemd-run")) {
                started.push(argv[4]);
                const from = b64(argv[5] + "\n");
                if (argv[5].includes("missing")) {
                    listing = `${argv[4]} 1 ${from} ${b64("no such image\n")}\n`;
                } else {
                    machines = [image, tree(argv[4], "mstack")];
                    files = `source/${argv[4]} ${b64(argv[5] + "\nchecksum\n")}\n` + source;
                }
            }
            return undefined;
        });
        const names = [];
        const fetch = from => containerState.fetch(from, "web", name => names.push(name));

        assert.equal((await fetch("https://example.org/base.tar")).name, "base");
        assert.deepEqual(started, []);
        // neither the name of another image nor that of the container
        assert.equal((await fetch("example.org/other/base:2")).name, "base-2");
        assert.equal((await fetch("example.org/web")).name, "web-2");
        await assert.rejects(fetch("example.org/missing"), /no such image/);
        assert.deepEqual(names, ["base-2", "web-2", "missing"]);
        assert.deepEqual(started, names);
    });

    test("deleting an unused image asks the host first whether anything uses it", async () => {
        stub.onSpawn(argv => argv[0] == "sh" && /cockpit-machined-image=/.test(argv[2]) ? stub.fail({ exit_status: 75 }) : undefined);
        await assert.rejects(imageDelete(image, true), /base is in use, or was not downloaded here/);
        assert.equal(dbusCalls.length, 0);
        assert.equal(stub.spawns.some(s => /rm -rf/.test(s.argv[2] ?? "")), false);
    });
});
