/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2016 Red Hat, Inc.
 */

import cockpit from 'cockpit';
import { EventEmitter } from 'cockpit/event';

import type { ConnectionInfo, ConnectionName, Machine } from './types';
import { initConnection, listMachines, watch } from './machinedApi/engine';
import { errorMessage } from './helpers';
import type { Notification } from './app';

const _ = cockpit.gettext;

/* How often to look for new images and usage numbers, in ms.  Machines
 * coming and going are noticed right away through signals.
 */
const REFRESH_INTERVAL = 5000;

async function getConnectionNames(): Promise<ConnectionName[]> {
    const loggedUser = await cockpit.user();
    // root has no user session of its own
    if (loggedUser.name == "root")
        return ["system"];
    else
        return ["system", "session"];
}

interface AppStateEvents {
    changed: () => void,
}

export class AppState extends EventEmitter<AppStateEvents> {
    loadingResources: boolean = true;

    loggedUser: cockpit.UserInfo | null = null;

    // Connections

    connections: Partial<Record<ConnectionName, ConnectionInfo>> = {};

    availableConnections(): ConnectionName[] {
        return (Object.keys(this.connections) as ConnectionName[]).filter(name => this.connections[name]?.available);
    }

    // Notifications

    notifications: Notification[] = [];

    addNotification(notification: Notification) {
        this.notifications = this.notifications.concat(notification);
        this.#update();
    }

    dismissNotification(index: number) {
        this.notifications = [...this.notifications.slice(0, index), ...this.notifications.slice(index + 1)];
        this.#update();
    }

    // Machines

    machines: Machine[] = [];

    #setMachines(connectionName: ConnectionName, machines: Machine[]) {
        this.machines = [...this.machines.filter(m => m.connectionName != connectionName), ...machines];
        this.#update();
    }

    /* The machines worth listing.  systemd-nspawn and systemd-vmspawn
     * register a machine of an unprivileged user with that user's instance
     * and, when they are allowed to, with the system instance as well.  One
     * row is enough for those; keep the one of the user's own instance.
     */
    listedMachines(): Machine[] {
        const own = new Set(this.machines
                .filter(m => m.connectionName == "session" && m.running)
                .map(m => m.name));

        return this.machines.filter(m => !(
            m.connectionName == "system" && m.running && !m.image &&
            m.running.uid !== null && m.running.uid === this.loggedUser?.id &&
            own.has(m.name)));
    }

    // Operations in progress, so that buttons can show a spinner

    /* The machine as it is now, as a dialog keeps the one that it was opened with */
    current(machine: Machine): Machine | undefined {
        return this.machines.find(m => m.connectionName == machine.connectionName && m.name == machine.name);
    }

    #operations = new Set<string>();

    isOperationInProgress(machine: Machine): boolean {
        return this.#operations.has(machine.connectionName + ":" + machine.id);
    }

    setOperationInProgress(machine: Machine, inProgress: boolean) {
        const key = machine.connectionName + ":" + machine.id;
        if (inProgress)
            this.#operations.add(key);
        else
            this.#operations.delete(key);
        this.#update();
    }

    // Refreshing

    #refreshing: Partial<Record<ConnectionName, Promise<void>>> = {};
    #refreshAgain: Partial<Record<ConnectionName, boolean>> = {};
    #refreshFailed: Partial<Record<ConnectionName, boolean>> = {};

    /* Load the machines of a connection again.  Requests that come in
     * while a refresh is running are folded into one more run after it.
     */
    refresh(connectionName: ConnectionName): Promise<void> {
        const running = this.#refreshing[connectionName];
        if (running) {
            this.#refreshAgain[connectionName] = true;
            return running;
        }

        const doit = async () => {
            do {
                this.#refreshAgain[connectionName] = false;
                try {
                    this.#setMachines(connectionName, await listMachines(connectionName));
                    this.#refreshFailed[connectionName] = false;
                } catch (ex) {
                    // complain once, not every few seconds
                    if (!this.#refreshFailed[connectionName]) {
                        this.addNotification({
                            text: _("The VMs and containers could not be listed"),
                            detail: errorMessage(ex),
                        });
                    }
                    this.#refreshFailed[connectionName] = true;
                }
            } while (this.#refreshAgain[connectionName]);
            delete this.#refreshing[connectionName];
        };

        const promise = doit();
        this.#refreshing[connectionName] = promise;
        return promise;
    }

    // Initialization

    #update() {
        this.emit("changed");
    }

    #initPromise: Promise<void> | null = null;

    init(): Promise<void> {
        if (this.#initPromise)
            return this.#initPromise;

        const init_connection = async (connectionName: ConnectionName) => {
            const info = await initConnection(connectionName);
            this.connections = { ...this.connections, [connectionName]: info };
            if (info.available) {
                watch(connectionName, () => this.refresh(connectionName));
                await this.refresh(connectionName);
            }
        };

        const doit = async () => {
            this.loggedUser = await cockpit.user();
            await Promise.all((await getConnectionNames()).map(init_connection));
            this.loadingResources = false;
            this.#update();

            window.setInterval(() => {
                if (!cockpit.hidden)
                    this.availableConnections().forEach(name => this.refresh(name));
            }, REFRESH_INTERVAL);
        };

        this.#initPromise = doit();
        return this.#initPromise;
    }
}

export const appState = new AppState();
