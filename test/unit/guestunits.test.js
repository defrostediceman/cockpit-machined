/* Guests that a unit of somebody else runs: which units those are, where
 * their guests are in the list, and that they are stopped by their unit.
 * The command lines are those that spawnah writes.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import cockpit from 'cockpit';

import { isActive, isVm } from '../../src/helpers.ts';
import { containerForceStop, containerRestart, containerStart, containerStop, hasUnit, isContainer, isImage, unitOf } from '../../src/machinedApi/containers.ts';
import { canReboot, canShutDown, getVmSettings, listMachines, machinePowerOff, machineReboot, machineStart, machineTerminate, unitShutsDown } from '../../src/machinedApi/engine.ts';
import { parseGuestCommand } from '../../src/machinedApi/guestunits.ts';
import { NO_REACTION, STILL_ACTIVE } from '../../src/machinedApi/vmpower.ts';

const stub = globalThis.cockpitStub;

/* D-Bus is not in the stand-in for Cockpit: a test says what the bus answers */
let onBusCall;
cockpit.dbus = (service, options) => ({
    options,
    call: async (objectPath, iface, method, args) => {
        const reply = onBusCall({ objectPath, iface, method, args });
        if (reply === undefined)
            throw new Error(`no answer for ${iface}.${method}`);
        return reply;
    },
    subscribe: () => ({ remove: () => {} }),
});

const VM = ["/usr/bin/spawnah", "internal", "vm-run", "--socket", "/run/spawnah/lab-web/console", "--",
    "/usr/bin/systemd-vmspawn", "--machine=lab-web", "--image=/var/lib/spawnah/lab/vms/web/disk.raw", "--cpus=3", "--ram=2147483648", "--keep-unit"];
const CONTAINER = ["/usr/bin/systemd-nspawn", "--quiet", "--keep-unit", "--machine=lab-db", "--directory=/var/lib/spawnah/images/trees/0123abcd",
    "--", "docker-entrypoint.sh", "--machine=no"];

test("the guest in a command line", () => {
    assert.deepEqual(parseGuestCommand(VM), { class: "vm", name: "lab-web" });
    assert.deepEqual(parseGuestCommand(CONTAINER), { class: "container", name: "lab-db" });
    assert.deepEqual(parseGuestCommand(["systemd-nspawn", "-M", "a", "-D", "/a"]), { class: "container", name: "a" });
    assert.deepEqual(parseGuestCommand(["systemd-nspawn", "-Ma"]), { class: "container", name: "a" });
    assert.deepEqual(parseGuestCommand(["systemd-vmspawn", "--machine", "b"]), { class: "vm", name: "b" });
    // what comes after "--" is for the guest
    assert.deepEqual(parseGuestCommand(["systemd-nspawn", "-D", "/a", "--", "run", "--machine=x"]), { class: "container", name: null });
    assert.equal(parseGuestCommand(["/usr/bin/echo", "systemd-vmspawn.log"]), null);
    assert.equal(parseGuestCommand([]), null);
});

describe("in the list of machines", () => {
    let units;
    let machines;
    let images;

    beforeEach(() => {
        stub.reset();
        units = {
            "spawnah-lab-vm-web.service": { argv: VM, ActiveState: "inactive", UnitFileState: "enabled", Description: "spawnah vm lab/web" },
            "spawnah-lab-ct-db.service": { argv: CONTAINER, ActiveState: "inactive", UnitFileState: "disabled" },
        };
        machines = {};
        images = [];
        stub.onSpawn(argv => argv[0] == "sh" && argv[2].includes("spawn'") ? Object.keys(units).join("\n") + "\n" : undefined);
        const variants = values => Object.fromEntries(Object.entries(values).map(([key, v]) => [key, { v }]));
        onBusCall = ({ method, objectPath, args }) => {
            switch (method) {
            case "ListMachines": return [Object.entries(machines).map(([name, m]) => [name, m.Class, m.Service, "/machine/" + name])];
            case "ListImages": return [images.map(name => [name, "raw", false, 1, 1, 1, "/image/" + name])];
            case "ListUnitsByPatterns": return [[]];
            case "LoadUnit": return ["/unit/" + args[0]];
            case "GetAll": {
                if (objectPath.startsWith("/machine/"))
                    return [variants(machines[objectPath.slice(9)])];
                if (objectPath.startsWith("/image/"))
                    return [variants({ Path: "/var/lib/machines/x.raw", Limit: 1 })];
                const { argv, ExecStop = [], ...unit } = units[objectPath.slice(6)];
                return [variants(args[0].endsWith(".Service")
                    ? { ExecStart: [[argv[0], argv, false]], ExecStop }
                    : { Id: objectPath.slice(6), LoadState: "loaded", FragmentPath: "/etc/systemd/system/" + objectPath.slice(6), Documentation: [], ...unit })];
            }
            case "GetMachineAddresses": return [[]];
            case "GetMachineOSRelease": return [{}];
            case "GetUnit": return ["/unit/" + args[0]];
            case "Get": return [{ v: 0 }];
            default: return undefined;
            }
        };
    });

    const find = async name => (await listMachines("system")).find(m => m.name == name);
    const store = { readable: true, containers: {} };
    const runs = (unit, cls = "vm") => ({ State: "running", Unit: unit, Leader: 9, UID: 0, Timestamp: 5, Class: cls, Service: "systemd-" + (cls == "vm" ? "vmspawn" : "nspawn"), RootDirectory: "" });

    test("those that do not run are there", async () => {
        const web = await find("lab-web");
        assert.equal(web.state, "shut off");
        assert.equal(web.guest.unit, "spawnah-lab-vm-web.service");
        assert.equal(web.guest.enabled, true);
        assert.equal(isVm(web), true);
        assert.equal(isActive(web), false);
        const settings = await getVmSettings(web);
        assert.deepEqual([settings.vcpus, settings.memoryTotal], [3, 2 * 1024 ** 3]);

        const db = await find("lab-db");
        // nothing of it is changed, and there is no image to delete
        assert.equal(db.image, null);
        assert.deepEqual([isVm(db), isContainer(db, store), isImage(db, store), hasUnit(db), unitOf(db)],
                         [false, true, false, false, "spawnah-lab-ct-db.service"]);
    });

    test("those that run, fail, or are on their way", async () => {
        machines["lab-web"] = runs("spawnah-lab-vm-web.service");
        const web = await find("lab-web");
        assert.equal(web.state, "running");
        assert.equal(web.guest.unit, "spawnah-lab-vm-web.service");
        assert.equal(canShutDown(web), true);

        units["spawnah-lab-ct-db.service"].ActiveState = "failed";
        const failed = await find("lab-db");
        assert.deepEqual([failed.state, failed.failed, isActive(failed)], ["shut off", true, false]);
        // waiting for the next try of "Restart="
        units["spawnah-lab-ct-db.service"].ActiveState = "activating";
        const trying = await find("lab-db");
        assert.deepEqual([trying.state, trying.failed, isActive(trying)], ["opening", false, true]);
        // one that machined does not know, such as with --register=no
        units["spawnah-lab-ct-db.service"].ActiveState = "active";
        const unknown = await find("lab-db");
        assert.deepEqual([unknown.state, unknown.running, isActive(unknown)], ["running", null, true]);
    });

    test("without --keep-unit, root's machine has a scope of its own", async () => {
        units["spawnah-lab-ct-db.service"].ActiveState = "active";
        machines["lab-db"] = runs("machine-lab\\x2ddb.scope", "container");
        assert.equal((await find("lab-db")).guest.unit, "spawnah-lab-ct-db.service");

        machines["lab-db"].UID = 1000;
        assert.equal((await find("lab-db")).guest, undefined);
        machines["lab-db"].UID = 0;
        units["spawnah-lab-ct-db.service"].ActiveState = "inactive";
        assert.equal((await find("lab-db")).guest, undefined);
    });

    test("an instance of the template of somebody else is found while it runs", async () => {
        units["vm@lab-web.service"] = { ...units["spawnah-lab-vm-web.service"], ActiveState: "active" };
        delete units["spawnah-lab-vm-web.service"];
        machines["lab-web"] = runs("vm@lab-web.service");
        assert.equal((await find("lab-web")).guest.unit, "vm@lab-web.service");
        // and a unit that just happens to register a machine is none
        units["vm@lab-web.service"].argv = ["/usr/bin/other"];
        assert.equal((await find("lab-web")).guest, undefined);
    });

    test("the control socket of a VM in such a unit is used, for root's only", async () => {
        machines["lab-web"] = runs("spawnah-lab-vm-web.service");
        stub.onSpawn(argv => argv[0] == "varlinkctl"
            ? argv[4].endsWith(".List")
                ? JSON.stringify({ name: "lab-web", unit: "spawnah-lab-vm-web.service", UID: 0, controlAddress: "/run/systemd/vmspawn/lab-web/control" })
                : '{"status":"paused"}'
            : undefined);
        const web = await find("lab-web");
        assert.deepEqual([web.state, web.running.control], ["paused", true]);

        machines["lab-web"].UID = 1000;
        assert.equal((await find("lab-web")).running.control, false);
    });

    test("a machine of the same name in another unit is not that guest", async () => {
        machines["lab-web"] = runs("user@1000.service");
        const web = await find("lab-web");
        assert.equal(web.guest, undefined);
        assert.equal(web.running.unit, "user@1000.service");
    });

    test("an image of that name belongs to a unit that is in use", async () => {
        images = ["lab-web", "lab-db"];
        const web = await find("lab-web");
        assert.equal(web.guest.unit, "spawnah-lab-vm-web.service");
        assert.equal(web.image, null);
        const db = await find("lab-db");
        assert.equal(db.guest, undefined);
        assert.equal(db.image.type, "raw");
    });

    test("a unit that is not in use keeps the image that it runs", async () => {
        images = ["lab-db"];
        const db = units["spawnah-lab-ct-db.service"];
        for (const [args, mine] of [
            [["--image=/var/lib/machines/x.raw"], true], [["-i", "/var/lib/machines/x.raw"], true], [["-D/var/lib/machines/x.raw"], true],
            [[], true], [["--image=/srv/x.raw"], false], [["--", "--image=/srv/x.raw"], true],
        ]) {
            db.argv = ["systemd-nspawn", "-M", "lab-db", ...args];
            const found = await find("lab-db");
            assert.deepEqual([!!found.guest, !!found.image], [mine, !mine], args.join(" "));
        }
    });

    test("of two units for one name, the one that runs or starts with the host is shown", async () => {
        const web = units["spawnah-lab-vm-web.service"];
        units = { "a-old.service": { ...web, UnitFileState: "disabled" }, "web.service": { ...web, ActiveState: "failed" } };
        const enabled = await find("lab-web");
        assert.deepEqual([enabled.guest.unit, enabled.failed], ["web.service", true]);
        units["a-old.service"].ActiveState = "active";
        assert.equal((await find("lab-web")).guest.unit, "a-old.service");
    });

    test("only a unit that stops its guest itself is trusted to shut a VM down", async () => {
        assert.equal((await find("lab-web")).guest.abrupt, true);
        units["spawnah-lab-vm-web.service"].ExecStop = [["/usr/bin/spawnah", ["spawnah", "internal", "vm-poweroff"], false]];
        assert.equal((await find("lab-web")).guest.abrupt, false);
    });

    test("units that are masked, or name no machine, are left out", async () => {
        units["spawnah-lab-vm-web.service"].LoadState = "masked";
        units["spawnah-lab-ct-db.service"].argv = ["systemd-nspawn", "-D", "/a"];
        assert.deepEqual(await listMachines("system"), []);
    });

    test("nobody looks for units of the system in the list of the user", async () => {
        assert.deepEqual(await listMachines("session"), []);
    });
});

describe("what is done with them", () => {
    const UNIT = "spawnah-lab-vm-web.service";
    const guest = { connectionName: "system", id: "lab-web", name: "lab-web", state: "running", running: { class: "vm", unit: UNIT, leader: 9 }, image: null, guest: { unit: UNIT, class: "vm", abrupt: false } };
    const did = () => stub.spawns.map(s => s.argv[0] == "systemctl"
        ? s.argv.slice(1).filter(a => a != "--")
                .join(" ")
        : "kill " + s.argv.at(-1));

    beforeEach(() => {
        stub.reset();
        onBusCall = ({ method }) => { throw new Error("machined was asked: " + method) };
    });

    test("their unit starts, stops and restarts them", async () => {
        await machineStart(guest, "vmspawn");
        await machinePowerOff(guest);
        await machineReboot(guest);
        assert.deepEqual(did(), ["reset-failed " + UNIT, "start --job-mode=fail " + UNIT, "stop " + UNIT, "reset-failed " + UNIT, "restart " + UNIT]);
    });

    test("by force, with the stop job first so that systemd does not start them again", async () => {
        await machineTerminate(guest);
        assert.deepEqual(did(), ["--system stop cockpit-machined-power-lab-web.service", "stop --no-block " + UNIT, "kill lab-web", "stop " + UNIT, "reset-failed " + UNIT]);
    });

    test("QEMU is not killed when systemd-vmspawn can end the VM itself", async () => {
        const listed = JSON.stringify({ name: "lab-web", unit: UNIT, UID: 0, controlAddress: "/run/systemd/vmspawn/lab-web/control" });
        stub.onSpawn(argv => argv[0] == "varlinkctl" ? (argv[4].endsWith(".List") ? listed : "{}") : undefined);
        const controlled = { ...guest, running: { ...guest.running, control: true } };
        await machineTerminate(controlled);
        assert.deepEqual(stub.spawns.slice(1).map(s => s.argv[0] == "varlinkctl" ? s.argv[4] : s.argv.slice(1, 3).join(" ")), [
            "stop --no-block", "io.systemd.Machine.List", "io.systemd.MachineInstance.Terminate", "stop " + UNIT, "reset-failed " + UNIT]);

        // it is killed when that does not work
        stub.spawns = [];
        stub.onSpawn(argv => argv[0] == "varlinkctl" ? stub.fail({ exit_status: 1, message: "NotConnected" }) : undefined);
        await machineTerminate(controlled);
        assert.ok(stub.spawns.some(s => s.argv[0] == "sh" && s.argv[2].includes("kill -KILL")));
        assert.equal(stub.spawns.at(-2).argv.join(" "), "systemctl stop " + UNIT);
    });

    test("a reboot is never a reset, which the guest would lose data by", async () => {
        const own = (connectionName, unit) => ({ connectionName, name: "web", image: null, running: { class: "vm", unit, leader: 9, control: true } });
        await machineReboot({ ...guest, running: { ...guest.running, control: true } });
        assert.deepEqual(stub.spawns.map(s => s.argv.join(" ")), ["systemctl restart " + UNIT]);

        // without a unit that shuts it down, a VM gets the power button, and is started once it is off
        const abrupt = { ...guest, guest: { ...guest.guest, abrupt: true }, running: { ...guest.running, control: true } };
        for (const [vm, unit, expected] of [
            [own("system", "systemd-vmspawn@web.service"), "systemd-vmspawn@web.service"],
            [abrupt, UNIT],
            // without --keep-unit
            [{ ...abrupt, running: { ...abrupt.running, unit: "machine-lab\\x2dweb.scope" } }, "machine-lab\\x2dweb.scope", UNIT],
        ]) {
            stub.spawns = [];
            stub.onSpawn(argv => argv[0] == "varlinkctl"
                ? JSON.stringify({ name: vm.name, unit, UID: 0, leader: { pid: 9 }, controlAddress: "/run/x/control" })
                : undefined);
            await machineReboot(vm);
            const { argv } = stub.spawns.at(-1);
            assert.equal(argv[0], "systemd-run");
            assert.deepEqual(argv.slice(argv.indexOf("sh") + 1, argv.indexOf("sh") + 5), ["reboot", "9", "unix:/run/x/control", expected ?? unit]);
        }

        // another run of it, and what can go wrong on the host
        const listed = pid => JSON.stringify({ name: abrupt.name, unit: UNIT, UID: 0, leader: pid, controlAddress: "/run/x/control" });
        stub.onSpawn(argv => argv[0] == "varlinkctl" ? listed(10) : undefined);
        stub.spawns = [];
        await assert.rejects(machineReboot(abrupt), /in the meantime/);
        await machinePowerOff(abrupt);
        assert.ok(stub.spawns.every(s => s.argv[0] == "varlinkctl"));
        stub.onSpawn(argv => argv[0] == "varlinkctl" ? listed(9) : argv[0] == "systemd-run" ? stub.fail({ exit_status: NO_REACTION }) : undefined);
        await assert.rejects(machinePowerOff(abrupt), /did not respond/);
        stub.onSpawn(argv => argv[0] == "systemd-run" ? stub.fail({ exit_status: STILL_ACTIVE }) : undefined);
        await assert.rejects(machineReboot(abrupt), new RegExp(UNIT + " is still active"));

        // systemctl has exit codes of its own
        stub.onSpawn(argv => argv[0] == "systemd-run" ? stub.fail({ exit_status: 5, message: "Unit not found" }) : undefined);
        await assert.rejects(machineReboot(abrupt), /Unit not found/);

        // nothing would start this one again
        assert.equal(canReboot(own("session", "app-web.scope")), false);
        assert.equal(canReboot(own("system", "systemd-vmspawn@web.service")), true);
        assert.equal(canReboot(guest), true);
    });

    test("a VM is asked first when stopping its unit would pull the plug", async () => {
        const listed = JSON.stringify({ name: "lab-web", unit: UNIT, UID: 0, leader: 9, controlAddress: "/run/systemd/vmspawn/lab-web/control" });
        stub.onSpawn(argv => argv[0] == "varlinkctl" ? listed : undefined);
        const abrupt = { ...guest, guest: { ...guest.guest, abrupt: true }, running: { ...guest.running, control: true } };
        assert.equal(unitShutsDown(abrupt), false);
        await machinePowerOff(abrupt);
        assert.deepEqual(stub.spawns.map(s => s.argv[0]), ["varlinkctl", "systemctl", "systemd-run"]);
        assert.ok(stub.spawns[2].argv.includes("off"));

        // systemd-vmspawn does it with the unit of a tool such as spawnah
        assert.equal(unitShutsDown({ ...abrupt, guest: { ...guest.guest, abrupt: false } }), true);
        // nobody to ask
        assert.equal(unitShutsDown({ ...abrupt, running: { ...guest.running, control: false } }), true);
    });

    test("containers as well", async () => {
        await containerStop(guest);
        await containerForceStop(guest);
        await containerRestart(guest, false);
        await containerStart(guest);
        assert.ok(did().every(call => call.endsWith(UNIT) || call == "kill lab-web"));
        assert.equal(did()[2], "stop --no-block " + UNIT);
    });
});
