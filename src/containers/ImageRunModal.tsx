/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The "Create container" dialog of cockpit-podman, for systemd-nspawn */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Form, FormGroup, FormSection } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { NumberInput } from "@patternfly/react-core/dist/esm/components/NumberInput";
import { Popover } from "@patternfly/react-core/dist/esm/components/Popover";
import { Tab, TabTitleText, Tabs } from "@patternfly/react-core/dist/esm/components/Tabs";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Grid } from "@patternfly/react-core/dist/esm/layouts/Grid";
import { OutlinedQuestionCircleIcon, TrashIcon } from '@patternfly/react-icons';

import { DynamicListForm } from 'cockpit-components-dynamic-list.jsx';
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';
import { useOn } from 'hooks';

import type { Machine } from '../types';
import { appState } from '../state';
import { errorMessage } from '../helpers';
import {
    type ContainerNetwork, type ContainerSettings, type RestartPolicy,
    checkPorts, containerCreate, containerStart, defaultSettings, fixedProblem, isUrl, listBridges, networkdActive, quoteWords, splitWords,
    validEnvName, validPath, validPort, validateContainerName,
} from '../machinedApi/containers';
import { useProblemInView } from '../shared/problem';
import { sourceProblem, verificationHint } from './dialogs';
import { FixedAddressFields, NO_ADDRESS } from './FixedAddress';
import { containerState } from './state';

const _ = cockpit.gettext;

const MAX_PORT = 65535;
const UNITS: Record<string, number> = { KB: 1000, MB: 1000 ** 2, GB: 1000 ** 3 };

type Item = { key: number, [field: string]: string | number | null };
type Errors = Record<string, string>;
type RowErrors = (Errors | undefined)[];

interface RowProps {
    id: string;
    idx: number;
    item: Item;
    onChange: (idx: number, field: string, value: string | null) => void;
    removeitem: (idx: number) => void;
    validationFailed?: Errors | undefined;
}

const RemoveButton = ({ id, idx, removeitem }: Pick<RowProps, "id" | "idx" | "removeitem">) => (
    <FormGroup className="pf-m-1-col-on-md remove-button-group">
        <Button variant='plain'
                className="btn-close"
                id={`${id}-btn-close`}
                size="sm"
                aria-label={_("Remove item")}
                icon={<TrashIcon />}
                onClick={() => removeitem(idx)} />
    </FormGroup>
);

const PublishPort = ({ id, item, onChange, idx, removeitem, validationFailed }: RowProps) => (
    <Grid hasGutter id={id}>
        <FormGroup className="pf-m-4-col-on-md"
                   id={`${id}-host-port-group`}
                   label={_("Host port")}
                   fieldId={`${id}-host-port`} isRequired>
            <TextInput id={`${id}-host-port`}
                       type='number' step={1} min={1} max={MAX_PORT}
                       value={item.hostPort || ''}
                       validated={validationFailed?.hostPort ? "error" : "default"}
                       onChange={(_event, value) => onChange(idx, 'hostPort', value)} />
            <FormHelper helperTextInvalid={validationFailed?.hostPort} />
        </FormGroup>
        <FormGroup className="pf-m-4-col-on-md"
                   id={`${id}-container-port-group`}
                   label={_("Container port")}
                   fieldId={`${id}-container-port`} isRequired>
            <TextInput id={`${id}-container-port`}
                       type='number' step={1} min={1} max={MAX_PORT}
                       value={item.containerPort || ''}
                       validated={validationFailed?.containerPort ? "error" : "default"}
                       onChange={(_event, value) => onChange(idx, 'containerPort', value)} />
            <FormHelper helperTextInvalid={validationFailed?.containerPort} />
        </FormGroup>
        <FormGroup className="pf-m-3-col-on-md"
                   label={_("Protocol")}
                   fieldId={`${id}-protocol`}>
            <FormSelect className='pf-v6-c-form-control container-port-protocol'
                        id={`${id}-protocol`}
                        value={item.protocol}
                        onChange={(_event, value) => onChange(idx, 'protocol', value)}>
                <FormSelectOption value='tcp' key='tcp' label={_("TCP")} />
                <FormSelectOption value='udp' key='udp' label={_("UDP")} />
            </FormSelect>
        </FormGroup>
        <RemoveButton id={id} idx={idx} removeitem={removeitem} />
    </Grid>
);

const Volume = ({ id, item, onChange, idx, removeitem, validationFailed }: RowProps) => (
    <Grid hasGutter id={id}>
        <FormGroup className="pf-m-5-col-on-md"
                   id={`${id}-host-path-group`}
                   label={_("Host path")}
                   fieldId={`${id}-host-path`} isRequired>
            <TextInput id={`${id}-host-path`}
                       value={item.hostPath || ''}
                       validated={validationFailed?.hostPath ? "error" : "default"}
                       onChange={(_event, value) => onChange(idx, 'hostPath', value)} />
            <FormHelper helperTextInvalid={validationFailed?.hostPath} />
        </FormGroup>
        <FormGroup className="pf-m-4-col-on-md"
                   id={`${id}-container-path-group`}
                   label={_("Container path")}
                   fieldId={`${id}-container-path`} isRequired>
            <TextInput id={`${id}-container-path`}
                       value={item.containerPath || ''}
                       validated={validationFailed?.containerPath ? "error" : "default"}
                       onChange={(_event, value) => onChange(idx, 'containerPath', value)} />
            <FormHelper helperTextInvalid={validationFailed?.containerPath} />
        </FormGroup>
        <FormGroup className="pf-m-2-col-on-md" label={_("Mode")} fieldId={`${id}-mode`}>
            <Checkbox id={`${id}-mode`}
                      label={_("Writable")}
                      isChecked={item.mode == "rw"}
                      onChange={(_event, value) => onChange(idx, 'mode', value ? "rw" : "ro")} />
        </FormGroup>
        <RemoveButton id={id} idx={idx} removeitem={removeitem} />
    </Grid>
);

const EnvVar = ({ id, item, onChange, idx, removeitem, validationFailed }: RowProps) => (
    <Grid hasGutter id={id}>
        <FormGroup className="pf-m-5-col-on-md"
                   id={`${id}-key-group`}
                   label={_("Key")}
                   fieldId={`${id}-key`} isRequired>
            <TextInput id={`${id}-key`}
                       value={item.envKey || ''}
                       validated={validationFailed?.envKey ? "error" : "default"}
                       onChange={(_event, value) => onChange(idx, 'envKey', value)} />
            <FormHelper helperTextInvalid={validationFailed?.envKey} />
        </FormGroup>
        <FormGroup className="pf-m-6-col-on-md"
                   id={`${id}-value-group`}
                   label={_("Value")}
                   fieldId={`${id}-value`}>
            <TextInput id={`${id}-value`}
                       value={item.envValue || ''}
                       onChange={(_event, value) => onChange(idx, 'envValue', value)} />
        </FormGroup>
        <RemoveButton id={id} idx={idx} removeitem={removeitem} />
    </Grid>
);

const HelpButton = ({ label, children }: { label: string, children: React.ReactNode }) => (
    <Popover aria-label={label} enableFlip bodyContent={children}>
        <Button variant="plain" hasNoPadding aria-label={label} icon={<OutlinedQuestionCircleIcon />} />
    </Popover>
);

/* What an image runs is only known once it is here: an archive holds an
 * operating system to boot, and an image of a registry runs a program.
 */
const networkOf = (source: string): ContainerNetwork => isUrl(source.trim()) ? "veth" : "host";

export const ImageRunModal = ({ image }: { image?: Machine }) => {
    const Dialogs = useDialogs();
    useOn(containerState, "changed");
    const images = containerState.images().filter(i => i.connectionName == "system");
    const defaultsOf = (name: string): ContainerSettings => containerState.store.imageDefaults[name] ?? defaultSettings();

    // empty for one that is downloaded first
    const [imageName, setImageName] = useState(image?.name ?? images[0]?.name ?? "");
    const [source, setSource] = useState("");
    const [sourceError, setSourceError] = useState<string | null>(null);
    // the name of the image that is being downloaded
    const [fetching, setFetching] = useState<string | null>(null);
    const first = defaultsOf(imageName);
    const [containerName, setContainerName] = useState("");
    const [command, setCommand] = useState(quoteWords(first.command));
    const [network, setNetwork] = useState<ContainerNetwork>(first.command.length > 0 || !imageName ? "host" : "veth");
    const [bridge, setBridge] = useState<string | null>(null);
    const [fixed, setFixed] = useState(NO_ADDRESS);
    const [bridges, setBridges] = useState<string[]>([]);
    // null until it is known
    const [networkd, setNetworkd] = useState<boolean | null>(null);
    const [memoryConfigure, setMemoryConfigure] = useState(false);

    useEffect(() => {
        listBridges().then(setBridges, () => null);
        networkdActive().then(setNetworkd, () => null);
    }, []);
    const [memory, setMemory] = useState(512);
    const [memoryUnit, setMemoryUnit] = useState("MB");
    const [cpuConfigure, setCpuConfigure] = useState(false);
    const [cpuWeight, setCpuWeight] = useState(100);
    const [restartPolicy, setRestartPolicy] = useState<RestartPolicy>("no");
    const [publish, setPublish] = useState<(Item | undefined)[]>([]);
    const [volumes, setVolumes] = useState<(Item | undefined)[]>([]);
    const [env, setEnv] = useState<(Item | undefined)[]>([]);
    const [activeTab, setActiveTab] = useState<string | number>(0);
    const [nameError, setNameError] = useState<string | null>(null);
    const [rowErrors, setRowErrors] = useState<{ publish?: RowErrors | undefined, volumes?: RowErrors | undefined, env?: RowErrors | undefined }>({});
    const [inProgress, setInProgress] = useState(false);
    const [dialogError, setDialogError] = useState<{ text: string, detail: string } | null>(null);
    useProblemInView(dialogError, nameError, sourceError, rowErrors.publish, rowErrors.volumes, rowErrors.env);

    const selected = images.find(i => i.name == imageName);
    const ready = imageName ? !!selected : !!source.trim();
    const download = containerState.downloads.find(d => d.name == fetching);
    const hint = isUrl(source.trim()) ? verificationHint(source.trim(), "checksum") : null;
    // one that is still to be downloaded may name a program
    const runsProgram = !!command.trim() || !(imageName || hint);

    function onImageChange(name: string) {
        const defaults = defaultsOf(name);
        setImageName(name);
        // what the image runs by itself, as with Podman
        setCommand(quoteWords(defaults.command));
        chooseNetwork(!name ? networkOf(source) : defaults.command.length > 0 ? "host" : "veth");
    }

    function onSourceChange(value: string) {
        setSource(value);
        setSourceError(null);
        if (networkOf(value) != networkOf(source))
            chooseNetwork(networkOf(value));
    }

    function chooseNetwork(value: ContainerNetwork) {
        setNetwork(value);
        if (value == "host")
            setBridge(null);
    }

    function validate(): boolean {
        const check = (rows: (Item | undefined)[], rules: Record<string, (item: Item) => string | null>): RowErrors | undefined => {
            const errors = rows.map(item => {
                if (!item)
                    return undefined;
                const failed: Errors = {};
                for (const field in rules) {
                    const message = rules[field](item);
                    if (message)
                        failed[field] = message;
                }
                return Object.keys(failed).length > 0 ? failed : undefined;
            });
            return errors.some(Boolean) ? errors : undefined;
        };

        const errors = {
            publish: network == "veth"
                ? check(publish, {
                    hostPort: item => validPort(item.hostPort) ? null : _("Enter a port from 1 to 65535."),
                    containerPort: item => validPort(item.containerPort) ? null : _("Enter a port from 1 to 65535."),
                })
                : undefined,
            volumes: check(volumes, {
                hostPath: item => validPath(item.hostPath) ? null : _("Enter an absolute path without colons, backslashes or spaces."),
                containerPath: item => validPath(item.containerPath) ? null : _("Enter an absolute path without colons, backslashes or spaces."),
            }),
            env: check(env, {
                envKey: item => validEnvName(item.envKey) ? null : _("Use letters, digits and underscores. Do not start with a digit."),
            }),
        };
        const name = validateContainerName(containerName, appState.machines);
        const from = imageName ? null : sourceProblem(source.trim());

        setSourceError(from);
        setRowErrors(errors);
        setNameError(name);
        if (name || from || errors.publish || errors.volumes || errors.env)
            setActiveTab(name || from ? 0 : 1);
        return !name && !from && !errors.publish && !errors.volumes && !errors.env;
    }

    async function onCreate(run: boolean) {
        if (!ready || inProgress || !validate())
            return;

        const typed = env.filter(e => !!e).map(e => `${e.envKey}=${e.envValue ?? ""}`);
        const typedKeys = new Set(typed.map(e => e.split("=")[0]));
        const settings: ContainerSettings = {
            ...defaultSettings(),
            command: splitWords(command),
            network,
            bridge: network == "veth" ? bridge : null,
            fixed: bridge && runsProgram && fixed.address.trim() ? fixed : null,
            volumes: volumes.filter(v => !!v).map(v => ({
                hostPath: String(v.hostPath),
                containerPath: String(v.containerPath),
                readOnly: v.mode != "rw",
            })),
            ports: network == "veth"
                ? publish.filter(p => !!p).map(p => ({
                    protocol: p.protocol == "udp" ? "udp" : "tcp",
                    hostPort: String(p.hostPort),
                    containerPort: String(p.containerPort),
                }))
                : [],
            memoryMax: memoryConfigure ? memory * UNITS[memoryUnit] : null,
            cpuWeight: cpuConfigure ? cpuWeight : null,
            restart: restartPolicy,
        };

        // not only after a long download
        const problem = settings.fixed && fixedProblem(settings.fixed);
        if (problem) {
            setDialogError({ text: _("The container could not be created"), detail: problem });
            return;
        }

        let origin: Machine;
        setInProgress(true);
        setDialogError(null);
        try {
            // a published port takes the place of whatever has it on the host
            const taken = await checkPorts(settings.ports, containerState.store.containers);
            if (taken.some(Boolean)) {
                const rows = publish.map((p, index) => p ? index : -1).filter(index => index >= 0);
                const errors: RowErrors = [];
                taken.forEach((problem, index) => { errors[rows[index]] = problem ? { hostPort: problem } : undefined });
                setRowErrors({ publish: errors });
                setActiveTab(1);
                setInProgress(false);
                return;
            }
            const from = selected ?? await containerState.fetch(source.trim(), containerName, setFetching);
            setFetching(null);
            const defaults = defaultsOf(from.name);
            // the environment of the image, unless a variable is set here
            settings.env = [...defaults.env.filter(e => !typedKeys.has(e.split("=")[0])), ...typed];
            settings.extra = defaults.extra;
            if (!selected && settings.command.length == 0)
                settings.command = defaults.command;
            await containerCreate(from, containerName, settings);
            origin = from;
        } catch (ex) {
            setDialogError({ text: _("The container could not be created"), detail: errorMessage(ex) });
            setFetching(null);
            setInProgress(false);
            return;
        }

        // the dialog stays until here, so this closes no other one
        await containerState.refreshAll();
        Dialogs.close();
        if (run) {
            try {
                await containerStart({ ...origin, name: containerName, id: containerName });
            } catch (ex) {
                appState.addNotification({
                    text: cockpit.format(_("Container $0 was created but could not be started"), containerName),
                    detail: errorMessage(ex),
                });
            }
            await containerState.refreshAll();
        }
    }

    const body = (
        <Form>
            {dialogError && <ModalError dialogError={dialogError.text} dialogErrorDetail={dialogError.detail} />}
            <FormGroup id="image-name-group" fieldId='run-image-dialog-name' label={_("Name")} className="ct-m-horizontal">
                <TextInput id='run-image-dialog-name'
                           className="image-name"
                           validated={nameError ? "error" : "default"}
                           value={containerName}
                           onChange={(_event, value) => { setContainerName(value); setNameError(null) }} />
                <FormHelper helperTextInvalid={nameError} />
            </FormGroup>
            <Tabs activeKey={activeTab} onSelect={(_event, tab) => setActiveTab(tab)}>
                <Tab eventKey={0} title={<TabTitleText>{_("Details")}</TabTitleText>}>
                    <FormSection className="pf-m-horizontal">
                        <FormGroup fieldId="create-image-image-select" label={_("Image")}>
                            <FormSelect id="create-image-image-select"
                                    value={imageName}
                                    isDisabled={!!image}
                                    onChange={(_event, value) => onImageChange(value)}>
                                {images.map(i => <FormSelectOption key={i.name} value={i.name} label={i.name} />)}
                                {!image && <FormSelectOption value="" label={_("Download an image")} />}
                            </FormSelect>
                            {selected?.image?.type == "mstack" &&
                                <FormHelper fieldId="create-image-image-select" variant="warning"
                                            helperText={_("Containers of this image have no user namespace: root in the container is root on the host.")} />}
                        </FormGroup>

                        {!imageName &&
                            <FormGroup fieldId="run-image-dialog-source" label={_("Address")}>
                                <TextInput id="run-image-dialog-source"
                                           value={source}
                                           placeholder="docker.io/library/alpine:latest"
                                           validated={sourceError ? "error" : "default"}
                                           onChange={(_event, value) => onSourceChange(value)} />
                                <FormHelper fieldId="run-image-dialog-source"
                                            helperText={hint?.text ?? _("A registry image as host/name:tag, or the URL of a tar archive with an operating system.")}
                                            helperTextInvalid={sourceError}
                                            variant={sourceError ? "error" : hint?.warning ? "warning" : "default"} />
                            </FormGroup>}

                        <FormGroup fieldId='run-image-dialog-command' label={_("Command")}
                               labelHelp={
                                   <HelpButton label={_("Command help")}>
                                       {imageName || hint
                                           ? _("The program to run. Leave empty to boot the operating system of the image.")
                                           : _("The program to run. Leave empty to use the command of the image, or to boot its operating system if it has none.")}
                                   </HelpButton>
                               }>
                            <TextInput id='run-image-dialog-command'
                                   value={command}
                                   placeholder={imageName || hint ? _("Boot the operating system") : _("Command of the image")}
                                   onChange={(_event, value) => setCommand(value)} />
                        </FormGroup>

                        <FormGroup fieldId='run-image-dialog-network' label={_("Network")}
                               labelHelp={
                                   <HelpButton label={_("Network help")}>
                                       {_("A private network is a virtual link to the host or to one of its bridges. The container gets its address by DHCP.")}
                                   </HelpButton>
                               }>
                            <FormSelect id="run-image-dialog-network"
                                    value={bridge ? "bridge:" + bridge : network}
                                    onChange={(_event, value) => {
                                        setBridge(value.startsWith("bridge:") ? value.slice(7) : null);
                                        setNetwork(value == "host" ? "host" : "veth");
                                    }}>
                                <FormSelectOption value='veth' label={_("Private, with a link to the host")} />
                                {bridges.map(b =>
                                    <FormSelectOption key={b} value={"bridge:" + b}
                                                      label={cockpit.format(_("Private, with a link to bridge $0"), b)} />)}
                                <FormSelectOption value='host' label={_("Share the network of the host")} />
                            </FormSelect>
                            {network == "veth" && networkd === false &&
                                <FormHelper fieldId="run-image-dialog-network" variant="warning"
                                            helperText={bridge
                                                ? _("systemd-networkd is not running on the host. The container only gets an address from another DHCP server on the bridge.")
                                                : _("systemd-networkd is not running on the host. The container gets no address automatically.")} />}
                        </FormGroup>

                        {bridge && runsProgram && <FixedAddressFields id="run-image-dialog" value={fixed} onChange={setFixed} />}

                        <FormGroup fieldId='run-image-dialog-memory' label={_("Memory limit")}>
                            <Flex alignItems={{ default: 'alignItemsCenter' }} className="ct-input-group-spacer-sm modal-run-limiter" id="run-image-dialog-memory-limit">
                                <Checkbox id="run-image-dialog-memory-limit-checkbox"
                                      aria-label={_("Limit the memory")}
                                      isChecked={memoryConfigure}
                                      onChange={(_event, checked) => setMemoryConfigure(checked)} />
                                <NumberInput
                                value={memory}
                                id="run-image-dialog-memory"
                                min={1}
                                isDisabled={!memoryConfigure}
                                onClick={() => !memoryConfigure && setMemoryConfigure(true)}
                                onPlus={() => setMemory(memory + 1)}
                                onMinus={() => setMemory(Math.max(memory - 1, 1))}
                                minusBtnAriaLabel={_("Decrease memory")}
                                plusBtnAriaLabel={_("Increase memory")}
                                onChange={ev => setMemory(parseInt((ev.target as HTMLInputElement).value) || 0)}
                                onBlur={() => setMemory(value => Math.max(value, 1))} />
                                <FormSelect id='memory-unit-select'
                                        aria-label={_("Memory unit")}
                                        value={memoryUnit}
                                        isDisabled={!memoryConfigure}
                                        className="dialog-run-form-select"
                                        onChange={(_event, value) => setMemoryUnit(value)}>
                                    <FormSelectOption value="KB" key="KB" label={_("KB")} />
                                    <FormSelectOption value="MB" key="MB" label={_("MB")} />
                                    <FormSelectOption value="GB" key="GB" label={_("GB")} />
                                </FormSelect>
                            </Flex>
                        </FormGroup>

                        <FormGroup fieldId='run-image-cpu-priority' label={_("CPU weight")}
                               labelHelp={
                                   <HelpButton label={_("CPU weight help")}>
                                       {_("The default is 100. When the host is busy, a container with twice the weight gets twice the CPU time.")}
                                   </HelpButton>
                               }>
                            <Flex alignItems={{ default: 'alignItemsCenter' }} className="ct-input-group-spacer-sm modal-run-limiter" id="run-image-dialog-cpu-priority">
                                <Checkbox id="run-image-dialog-cpu-priority-checkbox"
                                      aria-label={_("Set the CPU weight")}
                                      isChecked={cpuConfigure}
                                      onChange={(_event, checked) => setCpuConfigure(checked)} />
                                <NumberInput
                                id="run-image-cpu-priority"
                                value={cpuWeight}
                                onClick={() => !cpuConfigure && setCpuConfigure(true)}
                                min={1}
                                max={10000}
                                isDisabled={!cpuConfigure}
                                onPlus={() => setCpuWeight(Math.min(cpuWeight + 1, 10000))}
                                onMinus={() => setCpuWeight(Math.max(cpuWeight - 1, 1))}
                                minusBtnAriaLabel={_("Decrease CPU weight")}
                                plusBtnAriaLabel={_("Increase CPU weight")}
                                onChange={ev => setCpuWeight(Math.min(Math.max(parseInt((ev.target as HTMLInputElement).value) || 1, 1), 10000))} />
                            </Flex>
                        </FormGroup>

                        <FormGroup fieldId='run-image-dialog-restart-policy' label={_("Restart policy")}
                               labelHelp={
                                   <HelpButton label={_("Restart policy help")}>
                                       {_("What happens when the container exits. With \"Always\", the container also starts when the host boots.")}
                                   </HelpButton>
                               }>
                            <FormSelect id="run-image-dialog-restart-policy"
                                    aria-label={_("Restart policy")}
                                    value={restartPolicy}
                                    onChange={(_event, value) => setRestartPolicy(value as RestartPolicy)}>
                                <FormSelectOption value='no' key='no' label={_("Never")} />
                                <FormSelectOption value='on-failure' key='on-failure' label={_("On failure")} />
                                <FormSelectOption value='always' key='always' label={_("Always")} />
                            </FormSelect>
                        </FormGroup>
                    </FormSection>
                </Tab>
                <Tab eventKey={1} title={<TabTitleText>{_("Integration")}</TabTitleText>} id="create-image-dialog-tab-integration">
                    <FormSection>
                        {network == "veth"
                            ? <DynamicListForm id='run-image-dialog-publish'
                                           emptyStateString={_("No ports mapped")}
                                           formclass='publish-port-form'
                                           label={_("Port mapping")}
                                           actionLabel={_("Add port mapping")}
                                           {...(rowErrors.publish ? { validationFailed: rowErrors.publish } : {})}
                                           onChange={setPublish}
                                           default={{ hostPort: null, containerPort: null, protocol: 'tcp' }}
                                           itemcomponent={PublishPort} />
                            : <FormGroup label={_("Port mapping")} id="run-image-dialog-publish-host">
                                {_("Not needed: the container shares the network of the host, including its ports.")}
                            </FormGroup>}
                        <DynamicListForm id='run-image-dialog-volume'
                                     emptyStateString={_("No volumes")}
                                     formclass='volume-form'
                                     label={_("Volumes")}
                                     actionLabel={_("Add volume")}
                                     {...(rowErrors.volumes ? { validationFailed: rowErrors.volumes } : {})}
                                     onChange={setVolumes}
                                     default={{ hostPath: null, containerPath: null, mode: 'rw' }}
                                     itemcomponent={Volume} />
                        <DynamicListForm id='run-image-dialog-env'
                                     emptyStateString={_("No environment variables")}
                                     formclass='env-form'
                                     label={_("Environment variables")}
                                     actionLabel={_("Add variable")}
                                     {...(rowErrors.env ? { validationFailed: rowErrors.env } : {})}
                                     onChange={setEnv}
                                     default={{ envKey: null, envValue: null }}
                                     itemcomponent={EnvVar} />
                    </FormSection>
                </Tab>
            </Tabs>
        </Form>
    );

    return (
        <Modal isOpen
               position="top" variant="medium"
               // not while the container is made: what comes of that would have no place to show
               onClose={() => { if (!inProgress) Dialogs.close(); }}
               // TODO: still not ideal on chrome, see https://github.com/patternfly/patternfly-react/issues/7556
               onEscapePress={() => { if (!inProgress) Dialogs.close(); }}>
            <ModalHeader title={_("Create container")} />
            <ModalBody id="run-image-dialog">{body}</ModalBody>
            <ModalFooter>
                {fetching &&
                    <div id="run-image-dialog-progress" className="ct-grey-text">
                        {cockpit.format(_("Downloading $0. Keep this page open: the container is created after the download."), fetching)}
                        <div className="download-progress">{download?.progress}</div>
                    </div>}
                <Button variant='primary' id="create-image-create-run-btn" onClick={() => onCreate(true)}
                        isDisabled={!ready || inProgress} isLoading={inProgress}>
                    {_("Create and start")}
                </Button>
                <Button variant='secondary' id="create-image-create-btn" onClick={() => onCreate(false)}
                        isDisabled={!ready || inProgress}>
                    {_("Create")}
                </Button>
                <Button variant='link' className='btn-cancel'
                        isDisabled={inProgress && (!download || download.cancelled)}
                        onClick={() => download ? containerState.cancel(download) : Dialogs.close()}>
                    {_("Cancel")}
                </Button>
            </ModalFooter>
        </Modal>
    );
};
