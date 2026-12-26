/* What the engines use of Cockpit's "cockpit" module, for the unit tests.
 *
 * test/unit/run puts this in the place of "cockpit" in every bundle, so each
 * test file has a stub of its own.  A test reaches it as globalThis.cockpitStub
 * to say what the host answers, and to see what was asked of it:
 *
 *   cockpitStub.reset()                 forget the answers and the records below
 *   cockpitStub.onSpawn((argv, options) => reply)
 *       reply is what the command prints, or cockpitStub.fail({ exit_status, message, problem, output })
 *       for a command that fails, or a promise of either.  undefined leaves it to
 *       the handler that was given before; with none left the command prints nothing.
 *   cockpitStub.files[path] = "content" what cockpit.file(path).read() gives; null when it is not set
 *   cockpitStub.onRead((path, options) => content)   the same as a function, asked first
 *   cockpitStub.onCall((path, interface, method, args) => reply)
 *       what a D-Bus call gives, as the list of its values, or a failure as above
 *   cockpitStub.user = { id, name, ... }             who cockpit.user() gives; root after a reset
 *
 *   cockpitStub.spawns     [{ argv, options, input }] in the order of the calls
 *   cockpitStub.calls      the same, { method, args } of D-Bus calls, and { file, op: "read" | "replace" | "modify" | "watch" | "close", content }
 *   cockpitStub.replaced   { path: content } of what was written with replace()
 */

function reset() {
    stub.spawns = [];
    stub.calls = [];
    stub.files = {};
    stub.replaced = {};
    stub.user = { ...ROOT };
    spawnHandlers = [];
    readHandlers = [];
    callHandlers = [];
}

const ROOT = { id: 0, gid: 0, name: "root", full_name: "root", groups: ["root"], home: "/root", shell: "/bin/bash" };

let spawnHandlers = [];
let readHandlers = [];
let callHandlers = [];

/* An error as cockpit.spawn() and cockpit.file() give them */
function fail({ exit_status = null, message, problem = null, exit_signal = null, output = "" } = {}) {
    const error = new Error(message ?? (problem ?? `exited with code ${exit_status}`));
    Object.assign(error, { problem, exit_status, exit_signal, output });
    return error;
}

function answer(handlers, ...args) {
    for (const handler of [...handlers].reverse()) {
        const reply = handler(...args);
        if (reply !== undefined)
            return reply;
    }
    return undefined;
}

/* cockpit.spawn() gives a promise that also has stream(), input() and close() */
function spawn(argv, options = {}) {
    const call = { argv, options };
    stub.spawns.push(call);
    stub.calls.push(call);
    const promise = Promise.resolve()
            .then(() => answer(spawnHandlers, argv, options))
            .then(reply => {
                if (reply instanceof Error)
                    throw reply;
                return reply ?? "";
            });
    promise.stream = () => promise;
    promise.input = data => { call.input = data; return promise };
    promise.done = callback => { promise.then(callback, () => null); return promise };
    promise.fail = callback => { promise.catch(ex => callback(ex, ex.output)); return promise };
    promise.close = () => {};
    return promise;
}

function file(path, options = {}) {
    const record = (op, content) => stub.calls.push({ file: path, op, options, ...(content !== undefined ? { content } : {}) });
    const current = async () => {
        const reply = await answer(readHandlers, path, options);
        if (reply instanceof Error)
            throw reply;
        return reply !== undefined ? reply : stub.files[path] ?? null;
    };
    return {
        path,
        read: () => { record("read"); return current() },
        replace: async content => {
            record("replace", content);
            stub.replaced[path] = content;
            if (content === null)
                delete stub.files[path];
            else
                stub.files[path] = content;
        },
        modify: async callback => {
            const content = callback(await current());
            record("modify", content);
            stub.replaced[path] = content;
            stub.files[path] = content;
            return content;
        },
        watch: callback => {
            record("watch");
            current().then(content => callback(content, null), () => callback(null, null));
            return { remove: () => {} };
        },
        close: () => { record("close") },
    };
}

async function dbusCall(path, iface, method, args) {
    stub.calls.push({ method, args });
    const reply = answer(callHandlers, path, iface, method, args);
    if (reply instanceof Error)
        throw reply;
    return reply ?? [];
}

/* "$0 and $1" with the arguments, or with an array or an object of them */
function format(text, ...args) {
    const values = args.length == 1 && typeof args[0] == "object" && args[0] !== null ? args[0] : args;
    return text.replace(/\$(\w+)/g, (match, key) => values[key] !== undefined ? String(values[key]) : match);
}

const stub = {
    reset,
    fail,
    onSpawn: handler => { spawnHandlers.push(handler) },
    onRead: handler => { readHandlers.push(handler) },
    onCall: handler => { callHandlers.push(handler) },
    spawns: [],
    calls: [],
    files: {},
    replaced: {},
    user: { ...ROOT },
};

const cockpit = {
    gettext: (context, text) => text ?? context,
    ngettext: (singular, plural, n) => n == 1 ? singular : plural,
    noop: () => {},
    format,
    spawn,
    script: (script, args = [], options = {}) => spawn(["/bin/sh", "-c", script, "--", ...args], options),
    file,
    channel: () => ({ addEventListener: () => {}, removeEventListener: () => {}, send: () => {}, close: () => {}, control: () => {} }),
    dbus: () => ({ options: {}, call: dbusCall }),
    user: async () => stub.user,
    hidden: false,
    language: "en",
    transport: { host: "localhost", csrf_token: "", origin: "http://localhost", uri: path => "http://localhost/cockpit/" + path },
    info: {},
    event_target: target => target,
    format_bytes: n => String(n),
    assert: (condition, message) => { if (!condition) throw new Error(message ?? "assertion failed"); },
};

// the sources use window for timers and for the switch of their debug messages
globalThis.window ??= globalThis;
globalThis.cockpitStub = stub;

export default cockpit;
