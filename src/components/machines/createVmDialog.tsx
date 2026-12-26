/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { TextArea } from "@patternfly/react-core/dist/esm/components/TextArea";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { FileAutoComplete } from "cockpit-components-file-autocomplete";
import { useDialogs } from 'dialogs.jsx';
import { superuser } from 'superuser.js';

import type { Machine } from '../../types';
import { appState } from '../../state';
import { errorMessage, machineHref, validCpus, validDisk, validMemory } from '../../helpers';
import {
    type ImageVerification, type VmNetwork,
    canSecureBoot, downloadWarning, hashPassword, listVmBridges, networkdActive, validLoginName, validMachineName, vmAddFirstLogin, vmConfigure,
    vmConfigureAhead, vmCreateDisk, vmDiscard, vmImageInstall,
} from '../../machinedApi/engine';
import { fedoraImageSha256, isFedoraImage } from '../../machinedApi/fedoraimage';
import { IMAGES } from '../../machinedApi/vmstorage';
import { startMachine, vmConfigProblem } from '../machine/machineActions.jsx';
import { FreeSpace, bridgeHelp, bridgeLabel, networkHelp, networkLabels, networkdWarning, secureBootHelp, secureBootLabel } from '../machine/vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

export type CreateMode = "create" | "import";

const Field = ({ id, label, problem, children } : {
    id: string,
    label: string,
    problem?: string | null | undefined,
    children: React.ReactNode,
}) => (
    <FormGroup label={label} fieldId={id}>
        {children}
        {problem && <HelperText><HelperTextItem variant="error">{problem}</HelperTextItem></HelperText>}
    </FormGroup>
);

export const CreateVmDialog = ({ mode } : { mode: CreateMode }) => {
    const Dialogs = useDialogs();
    const create = mode == "create";
    const [name, setName] = useState("");
    const [type, setType] = useState<"url" | "iso">("url");
    const iso = create && type == "iso";
    const [source, setSource] = useState("");
    const [verify, setVerify] = useState<ImageVerification>("checksum");
    const [cpus, setCpus] = useState("2");
    const [memory, setMemory] = useState("2");
    const [disk, setDisk] = useState("");
    const [network, setNetwork] = useState<VmNetwork>("tap");
    const [bridge, setBridge] = useState<string | null>(null);
    const [bridges, setBridges] = useState<string[]>([]);
    const [networkd, setNetworkd] = useState(true);
    const [secureBoot, setSecureBoot] = useState(false);
    const [hasSecureBoot, setHasSecureBoot] = useState(false);
    const [sshKeys, setSshKeys] = useState("");
    const [user, setUser] = useState("");
    const [password, setPassword] = useState("");
    const [validate, setValidate] = useState(false);
    const [progress, setProgress] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const cancel = useRef<(() => void) | null>(null);
    // at once, not on the next render: a click on Cancel must not close the
    // dialog while a VM is being made
    const busy = useRef(false);
    // a Cancel before there is anything to cancel
    const cancelAsked = useRef(false);
    // only a download or a copy can be stopped
    const [canCancel, setCanCancel] = useState(false);
    const inProgress = progress !== null;
    const warning = downloadWarning(source, verify);

    useEffect(() => {
        networkdActive().then(setNetworkd);
        listVmBridges().then(setBridges, () => null);
        canSecureBoot().then(setHasSecureBoot);
    }, []);

    const problems: Record<string, string | null> = {
        name: !name
            ? _("Name must not be empty")
            : !validMachineName(name) || name.startsWith("-")
                ? _("Use letters, digits, dashes, underscores and single dots, up to 64 characters")
                : appState.machines.some(m => m.connectionName == "system" && m.name == name)
                    ? cockpit.format(_("VM $0 already exists"), name)
                    : null,
        source: create && !iso
            ? /^https?:\/\/[^\s/]+\/\S+$/.test(source) ? null : _("Enter the http or https address of a disk image")
            : source.startsWith("/") && !source.endsWith("/") ? null : iso ? _("Installation source must not be empty") : _("Choose a disk image"),
        cpus: validCpus(cpus) ? null : _("Enter a whole number"),
        memory: validMemory(memory) ? null : _("Enter at least 0.25 GiB"),
        disk: iso
            ? (validDisk(disk) ? null : _("Enter at least 1 GiB"))
            : !disk || validDisk(disk) ? null : _("Enter at least 1 GiB, or nothing to keep the size of the image"),
        user: iso || !user || validLoginName(user)
            ? (!iso && !user && password ? _("Enter the user that gets this password") : null)
            : _("Use lowercase letters, digits, dashes and underscores, starting with a letter"),
        password: !iso && user && !password
            ? _("Enter a password")
            : !iso && /[\r\n]/.test(password) ? _("The password must not have a line break") : null,
    };
    const problem = (field: string) => validate ? problems[field] : null;
    const validated = (field: string) => problem(field) ? "error" as const : "default" as const;

    async function onCreate(run: boolean) {
        setValidate(true);
        if (Object.values(problems).some(p => p))
            return;

        if (busy.current)
            return;
        busy.current = true;
        cancelAsked.current = false;
        try {
            await makeVm(run);
        } finally {
            busy.current = false;
        }
    }

    async function makeVm(run: boolean) {
        setError(null);
        setProgress("");
        let cancelled = false;
        let installed = false;
        let takeBack: ((cancelled: boolean) => Promise<void>) | null = null;
        const config = {
            cpus: +cpus,
            memory: Math.round(+memory * 1024),
            ...(disk && !iso ? { diskSize: Math.round(+disk * 1024) } : {}),
            ...(iso ? { cdrom: source } : {}),
            ...(sshKeys.trim() && !iso ? { sshKeys: sshKeys.trim() } : {}),
            network,
            bridge: network == "tap" ? bridge : null,
            secureBoot,
        };
        try {
            if (iso) {
                await vmCreateDisk(name, Math.round(+disk * 1024), source);
                installed = true;
                // Not on top of what an earlier VM of this name has left behind
                await vmConfigure(name, config, true);
            } else {
                // before anything is made, as it can be refused
                const hash = user ? await hashPassword(password) : null;
                let from: Parameters<typeof vmImageInstall>[1] = create ? { url: source, verify } : { path: source };
                if (create && verify == "signature" && isFedoraImage(source)) {
                    setProgress(_("Verifying the signature of the checksums"));
                    from = { url: source, sha256: await fedoraImageSha256(source) };
                }
                // The settings first: a download goes on when this page is closed
                takeBack = await vmConfigureAhead(name, config);
                const install = vmImageInstall(name, from, setProgress);
                let stopped: Promise<void> = Promise.resolve();
                cancel.current = () => {
                    cancelled = true;
                    stopped = install.cancel();
                };
                setCanCancel(true);
                if (cancelAsked.current)
                    cancel.current();
                // a cancel that comes too late does not stop the image
                await install.done.catch(async ex => { await stopped.catch(() => null); throw ex });
                if (cancelled) {
                    await stopped.catch(() => null);
                    throw new Error(_("Cancelled"));
                }
                installed = true;
                cancel.current = null;
                setCanCancel(false);
                if (hash) {
                    setProgress(_("Setting up the first user"));
                    const keys = sshKeys.split("\n").map(k => k.trim())
                            .filter(k => k);
                    await vmAddFirstLogin(name, user, hash, keys);
                }
            }
        } catch (ex) {
            cancel.current = null;
            setCanCancel(false);
            let message = errorMessage(ex);
            if (takeBack && !installed) {
                try {
                    await takeBack(cancelled);
                } catch (ex2) {
                    message += "\n" + cockpit.format(_("The settings of $0 could not be removed again: $1"), name, errorMessage(ex2));
                }
            }
            // An image without its configuration would be a VM with other
            // settings than the ones asked for, and would be in the way of
            // trying again
            if (installed) {
                try {
                    await vmDiscard(name);
                } catch (ex2) {
                    message += "\n" + cockpit.format(_("The image of $0 could not be removed again: $1"), name, errorMessage(ex2));
                }
            }
            appState.refresh("system");
            if (cancelled) {
                Dialogs.close();
            } else {
                setError(message);
                setProgress(null);
            }
            return;
        }

        const machine: Machine = {
            connectionName: "system", id: name, name, state: "shut off", running: null, image: null
        };
        await appState.refresh("system");
        Dialogs.close();
        if (run)
            startMachine(machine, "vmspawn");
        else
            cockpit.location.go(machineHref(machine).slice(1));
    }

    const onClose = () => {
        if (!busy.current && !inProgress)
            Dialogs.close();
        else if (cancel.current)
            cancel.current();
        else
            cancelAsked.current = true;
    };

    return (
        <Modal id="create-vm-dialog" position="top" variant="medium" isOpen onClose={onClose}>
            <ModalHeader title={create ? _("Create new virtual machine") : _("Import a virtual machine")} />
            <ModalBody>
                {error &&
                    <Alert variant="danger" isInline title={cockpit.format(_("Creation of VM $0 failed"), name)}>{error}</Alert>}
                <Form isHorizontal onSubmit={event => event.preventDefault()}>
                    <Field id="vm-name" label={_("Name")} problem={problem("name")}>
                        <TextInput id="vm-name" value={name} placeholder={_("Unique name")} isDisabled={inProgress}
                                   validated={validated("name")} onChange={(_ev, value) => setName(value)} />
                    </Field>
                    {create &&
                        <Field id="vm-type" label={_("Installation type")}>
                            <FormSelect id="vm-type" value={type} isDisabled={inProgress}
                                        onChange={(_ev, value) => {
                                            setType(value as "url" | "iso");
                                            setSource("");
                                            setDisk(value == "iso" ? "20" : "");
                                        }}>
                                <FormSelectOption value="url" label={_("Cloud base image")} />
                                <FormSelectOption value="iso" label={_("Local install media (ISO image)")} />
                            </FormSelect>
                        </Field>}
                    {create && !iso
                        ? <>
                            <Field id="vm-source" label={_("Image URL")} problem={problem("source")}>
                                <TextInput id="vm-source" type="url" value={source} isDisabled={inProgress}
                                           placeholder={_("Cloud image, raw or qcow2")}
                                           validated={validated("source")} onChange={(_ev, value) => setSource(value.trim())} />
                            </Field>
                            <Field id="vm-verify" label={_("Verification")}>
                                <FormSelect id="vm-verify" value={verify} isDisabled={inProgress}
                                            onChange={(_ev, value) => setVerify(value as ImageVerification)}>
                                    <FormSelectOption value="signature" label={_("Signature")} />
                                    <FormSelectOption value="checksum" label={_("Checksum")} />
                                    <FormSelectOption value="no" label={_("None")} />
                                </FormSelect>
                                <HelperText>
                                    <HelperTextItem id="vm-verify-help" variant={warning ? "warning" : "default"}>
                                        {warning ?? (verify == "signature"
                                            ? isFedoraImage(source)
                                                ? _("Checked with the key of this Fedora release on the host. Keep this page open during the download.")
                                                : _("Needs a SHA256SUMS file next to the image, signed with a key that systemd trusts")
                                            : _("Needs a SHA256SUMS file next to the image. It shows that the download is complete, not who made the image."))}
                                    </HelperTextItem>
                                </HelperText>
                            </Field>
                        </>
                        : <Field id="vm-source" label={iso ? _("Installation source") : _("Disk image")} problem={problem("source")}>
                            <FileAutoComplete id="vm-source" superuser="try" onlyDirectories={false}
                                              placeholder={iso
                                                  ? _("Path to ISO file on host's file system")
                                                  : _("Existing disk image on host's file system")}
                                              onChange={value => setSource(value ?? "")} />
                        </Field>}
                    <Field id="vm-disk" label={_("Disk size (GiB)")} problem={problem("disk")}>
                        <TextInput id="vm-disk" type="number" value={disk} isDisabled={inProgress}
                                   placeholder={_("Size of the image")}
                                   validated={validated("disk")} onChange={(_ev, value) => setDisk(value)} />
                        <FreeSpace path={IMAGES} growth={+disk * 1024 ** 3} />
                    </Field>
                    <Field id="vm-cpus" label={_("vCPUs")} problem={problem("cpus")}>
                        <TextInput id="vm-cpus" type="number" value={cpus} isDisabled={inProgress}
                                   validated={validated("cpus")} onChange={(_ev, value) => setCpus(value)} />
                    </Field>
                    <Field id="vm-memory" label={_("Memory (GiB)")} problem={problem("memory")}>
                        <TextInput id="vm-memory" type="number" value={memory} isDisabled={inProgress}
                                   validated={validated("memory")} onChange={(_ev, value) => setMemory(value)} />
                    </Field>
                    {hasSecureBoot &&
                        <FormGroup label={_("Secure Boot")} fieldId="vm-secure-boot" hasNoPaddingTop>
                            <Checkbox id="vm-secure-boot" label={secureBootLabel()} description={secureBootHelp()}
                                      isChecked={secureBoot} isDisabled={inProgress}
                                      onChange={(_ev, checked) => setSecureBoot(checked)} />
                        </FormGroup>}
                    <Field id="vm-network" label={_("Network")}>
                        <FormSelect id="vm-network" value={bridge ? "bridge:" + bridge : network} isDisabled={inProgress}
                                    onChange={(_ev, value) => {
                                        setBridge(value.startsWith("bridge:") ? value.slice(7) : null);
                                        setNetwork(value.startsWith("bridge:") ? "tap" : value as VmNetwork);
                                    }}>
                            <FormSelectOption value="tap" label={networkLabels().tap} />
                            {bridges.map(b => <FormSelectOption key={b} value={"bridge:" + b} label={bridgeLabel(b)} />)}
                            {(["user", "none"] as const).map(type =>
                                <FormSelectOption key={type} value={type} label={networkLabels()[type]} />)}
                        </FormSelect>
                        <HelperText>
                            {network == "tap" && !networkd
                                ? <HelperTextItem id="vm-network-warning" variant="warning">{networkdWarning()}</HelperTextItem>
                                : <HelperTextItem>{bridge ? bridgeHelp() : networkHelp()[network]}</HelperTextItem>}
                        </HelperText>
                    </Field>
                    {!iso &&
                        <Field id="vm-ssh-keys" label={_("SSH keys")}>
                            <TextArea id="vm-ssh-keys" value={sshKeys} isDisabled={inProgress} rows={3}
                                      placeholder={_("Public keys that can log in as root")}
                                      onChange={(_ev, value) => setSshKeys(value)} />
                        </Field>}
                    {!iso &&
                        <Field id="vm-user" label={_("First user")} problem={problem("user")}>
                            <TextInput id="vm-user" value={user} isDisabled={inProgress} validated={validated("user")}
                                       placeholder={_("Optional")} onChange={(_ev, value) => setUser(value)} />
                            <HelperText>
                                <HelperTextItem>
                                    {_("For images with cloud-init, such as the cloud images of Fedora. The user may become root with the password; \"root\" sets the password of root. The SSH keys can log in as this user as well.")}
                                </HelperTextItem>
                            </HelperText>
                        </Field>}
                    {!iso && (user || password) &&
                        <Field id="vm-password" label={_("Password")} problem={problem("password")}>
                            <TextInput id="vm-password" type="password" value={password} isDisabled={inProgress}
                                       validated={validated("password")} onChange={(_ev, value) => setPassword(value)} />
                        </Field>}
                </Form>
                {inProgress &&
                    <Alert variant="info" isInline isLiveRegion
                           title={iso ? _("Creating VM") : create ? _("Downloading image") : _("Copying image")}>
                        {progress}
                    </Alert>}
            </ModalBody>
            <ModalFooter>
                <Button id="create-vm-run" variant="primary" isLoading={inProgress} isDisabled={inProgress}
                        onClick={() => onCreate(true)}>
                    {create ? _("Create and run") : _("Import and run")}
                </Button>
                <Button id="create-vm-edit" variant="secondary" isDisabled={inProgress} onClick={() => onCreate(false)}>
                    {create ? _("Create and edit") : _("Import and edit")}
                </Button>
                <Button variant="link" isDisabled={inProgress && !canCancel} onClick={onClose}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const CreateVmButtons = () => {
    const Dialogs = useDialogs();
    // images and unit configuration of the system need administrative access,
    // and a systemd that has what this page writes
    const disabled = !appState.connections.system?.runners.vmspawn || !superuser.allowed || vmConfigProblem() !== null;
    return (
        <>
            <Button id="create-new-vm" variant="secondary" isDisabled={disabled}
                    onClick={() => Dialogs.show(<CreateVmDialog mode="create" />)}>{_("Create VM")}</Button>
            {" "}
            <Button id="import-existing-vm" variant="secondary" isDisabled={disabled}
                    onClick={() => Dialogs.show(<CreateVmDialog mode="import" />)}>{_("Import VM")}</Button>
        </>
    );
};
