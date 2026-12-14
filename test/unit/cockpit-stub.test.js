/* The stand-in for Cockpit that the other tests build on */

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import cockpit from 'cockpit';

const stub = globalThis.cockpitStub;

beforeEach(() => stub.reset());

test("texts come back as they are, with their arguments", () => {
    assert.equal(cockpit.gettext("Zone $0"), "Zone $0");
    assert.equal(cockpit.gettext("context", "Zone $0"), "Zone $0");
    assert.equal(cockpit.format("$0 through $1, $0", "a", "b"), "a through b, a");
    assert.equal(cockpit.format("$0 and $1", ["a", "b"]), "a and b");
    assert.equal(cockpit.format("$name is $what", { name: "eth0", what: "up" }), "eth0 is up");
    assert.equal(cockpit.format("$0 costs $5"), "$0 costs $5");
    assert.equal(cockpit.ngettext("$0 zone", "$0 zones", 2), "$0 zones");
});

test("window is the global object", () => {
    assert.equal(window, globalThis);
    assert.equal(window.debugging, undefined);
});

test("a command prints nothing until a test says otherwise", async () => {
    assert.equal(await cockpit.spawn(["true"]), "");
    assert.deepEqual(stub.spawns, [{ argv: ["true"], options: {} }]);
});

test("the handler that was given last is asked first", async () => {
    stub.onSpawn(argv => argv[0] == "ip" ? "[]" : undefined);
    stub.onSpawn((argv, options) => options.superuser == "require" ? "as root" : undefined);
    stub.onSpawn(argv => argv[0] == "nft" ? Promise.resolve("table") : undefined);

    assert.equal(await cockpit.spawn(["ip", "-j", "addr"], { err: "message" }), "[]");
    assert.equal(await cockpit.spawn(["ip", "-j", "addr"], { superuser: "require" }), "as root");
    assert.equal(await cockpit.spawn(["nft", "list", "ruleset"], { superuser: "require" }), "table");
    assert.equal(await cockpit.spawn(["ss"]), "");
    assert.deepEqual(stub.spawns.map(s => s.argv[0]), ["ip", "ip", "nft", "ss"]);
    assert.deepEqual(stub.spawns[1].options, { superuser: "require" });
});

test("a command that fails rejects as cockpit.spawn does", async () => {
    stub.onSpawn(argv => argv[0] == "nft" ? stub.fail({ exit_status: 1, message: "syntax error" }) : undefined);
    stub.onSpawn(argv => argv[0] == "ss" ? stub.fail({ problem: "not-found" }) : undefined);
    stub.onSpawn(argv => { if (argv[0] == "ip") throw new Error("thrown"); });

    await assert.rejects(cockpit.spawn(["nft", "-c"]), { message: "syntax error", exit_status: 1, problem: null });
    await assert.rejects(cockpit.spawn(["ss"]), { message: "not-found", exit_status: null, problem: "not-found" });
    await assert.rejects(cockpit.spawn(["ip"]), { message: "thrown" });
    assert.equal(stub.spawns.length, 3);
});

test("the promise of a command can be streamed and closed", async () => {
    const proc = cockpit.spawn(["journalctl", "-f"]);
    assert.equal(proc.stream(() => {}), proc);
    assert.equal(proc.input("x"), proc);
    proc.close();
    assert.equal(await proc, "");
});

test("files are missing until a test says otherwise, and remember what is written", async () => {
    const file = cockpit.file("/etc/cmtest", { superuser: "require" });
    assert.equal(await file.read(), null);

    stub.files["/etc/cmtest"] = "old\n";
    assert.equal(await file.read(), "old\n");

    await file.replace("new\n");
    assert.equal(await cockpit.file("/etc/cmtest").read(), "new\n");
    assert.deepEqual(stub.replaced, { "/etc/cmtest": "new\n" });

    assert.equal(await file.modify(old => old + "more\n"), "new\nmore\n");
    assert.equal(stub.files["/etc/cmtest"], "new\nmore\n");

    await file.replace(null);
    assert.equal(await file.read(), null);

    stub.onRead(path => path == "/etc/cmtest" ? "from a function\n" : undefined);
    stub.onRead(path => path == "/etc/shadow" ? stub.fail({ problem: "access-denied" }) : undefined);
    assert.equal(await file.read(), "from a function\n");
    await assert.rejects(cockpit.file("/etc/shadow").read(), { problem: "access-denied" });
});

test("the user is root until a test says otherwise", async () => {
    assert.equal((await cockpit.user()).id, 0);
    stub.user = { ...stub.user, id: 1000, name: "admin", home: "/home/admin" };
    assert.equal((await cockpit.user()).name, "admin");
    stub.reset();
    assert.equal((await cockpit.user()).name, "root");
});

test("what was asked of the host is kept in order", async () => {
    await cockpit.spawn(["mkdir", "-p", "/run/cmtest"]);
    await cockpit.file("/run/cmtest/a").replace("a\n");
    await cockpit.spawn(["nft", "-c", "-f", "/run/cmtest/a"]);
    let watched;
    cockpit.file("/run/cmtest/a").watch(content => { watched = content });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(watched, "a\n");
    assert.deepEqual(stub.calls.map(c => c.argv ? c.argv[0] : `${c.op} ${c.file}`),
                     ["mkdir", "replace /run/cmtest/a", "nft", "watch /run/cmtest/a"]);
    assert.equal(stub.calls[1].content, "a\n");

    stub.reset();
    assert.deepEqual([stub.spawns, stub.calls, stub.files, stub.replaced], [[], [], {}, {}]);
    assert.equal(await cockpit.file("/run/cmtest/a").read(), null);
});
