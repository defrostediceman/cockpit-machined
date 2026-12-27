/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// of all that is made in QEMU here
const prefix = "cockpit-backup-"

var (
	frozenNode = regexp.MustCompile(`^` + prefix + `\d+$`)
	copyNode   = regexp.MustCompile(`^` + prefix + `\d+-cow$`)
)

// A disk of a VM, with the number that systemd-vmspawn gives it
type disk struct {
	number int
	path   string
}

func (d disk) device() string {
	return fmt.Sprintf("vmspawn-%d-storage", d.number)
}

func (d disk) node() string {
	return prefix + strconv.Itoa(d.number)
}

type options map[string]any

// The QMP socket of a VM.  QEMU has one client at a time there.
type qmp struct {
	socket  *net.UnixConn
	lines   *bufio.Reader
	timeout time.Duration
	pid     int32
}

func openQMP(name string) (*qmp, error) {
	q := &qmp{timeout: 30 * time.Second}
	if root != "" {
		q.timeout = 2 * time.Second
	}
	err := q.connect(root + "/run/cockpit-vm-" + name + "/qmp")
	if err == nil {
		return q, nil
	}
	q.close()
	switch {
	case isProblem(err), errors.As(err, new(*json.SyntaxError)):
		return nil, err
	case errors.Is(err, fs.ErrNotExist):
		return nil, problem{"RESTART_NEEDED", ""}
	case errors.Is(err, os.ErrDeadlineExceeded), errors.Is(err, syscall.EAGAIN):
		return nil, problem{"BUSY", "another program uses the QMP socket"}
	}
	return nil, problem{"CHANGED", "QEMU has ended"}
}

func (q *qmp) connect(path string) error {
	var err error
	if q.socket, err = net.DialUnix("unix", nil, &net.UnixAddr{Net: "unix", Name: path}); err != nil {
		return err
	}
	q.lines = bufio.NewReader(q.socket)
	raw, err := q.socket.SyscallConn()
	if err != nil {
		return err
	}
	var peer *syscall.Ucred
	var failed error
	err = raw.Control(func(fd uintptr) {
		peer, failed = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	})
	if err := errors.Join(err, failed); err != nil {
		return err
	}
	q.pid = peer.Pid
	if err := q.read(new(struct{})); err != nil {
		return err
	}
	return q.do("qmp_capabilities", nil)
}

func (q *qmp) close() {
	if q.socket != nil {
		q.socket.Close()
	}
}

func (q *qmp) read(answer any) error {
	var end time.Time
	if q.timeout > 0 {
		end = time.Now().Add(q.timeout)
	}
	// not for writing: it can have passed long before the next command
	q.socket.SetReadDeadline(end)
	line, err := q.lines.ReadBytes('\n')
	if err != nil {
		return err
	}
	return json.Unmarshal(line, answer)
}

func (q *qmp) do(command string, arguments options) error {
	return q.ask(command, arguments, nil)
}

func (q *qmp) ask(command string, arguments options, result any) error {
	request, err := json.Marshal(struct {
		Execute   string  `json:"execute"`
		Arguments options `json:"arguments,omitempty"`
	}{command, arguments})
	if err != nil {
		return err
	}
	_, err = q.socket.Write(append(request, '\n'))
	for err == nil {
		// there are events in between
		var answer struct {
			Return json.RawMessage `json:"return"`
			Error  *struct {
				Desc string `json:"desc"`
			} `json:"error"`
		}
		err = q.read(&answer)
		if answer.Error != nil {
			return problem{"QEMU", command + ": " + answer.Error.Desc}
		}
		if answer.Return != nil {
			if result == nil {
				return nil
			}
			return json.Unmarshal(answer.Return, result)
		}
	}
	if errors.Is(err, io.EOF) || errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET) {
		return problem{"CHANGED", "QEMU has ended"}
	}
	return problem{"QEMU", command + ": " + err.Error()}
}

// The size of each block node
func (q *qmp) nodes() (map[string]int64, error) {
	var nodes []struct {
		Name  string `json:"node-name"`
		Image struct {
			Size int64 `json:"virtual-size"`
		} `json:"image"`
	}
	err := q.ask("query-named-block-nodes", options{"flat": true}, &nodes)
	sizes := map[string]int64{}
	for _, node := range nodes {
		sizes[node.Name] = node.Image.Size
	}
	return sizes, err
}

type job struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Error  string `json:"error"`
}

// The jobs that were made here, or the exports, which only have an ID
func (q *qmp) ours(query string) ([]job, error) {
	var found []job
	err := q.ask(query, nil, &found)
	return slices.DeleteFunc(found, func(j job) bool { return !strings.HasPrefix(j.ID, prefix) }), err
}

func (q *qmp) isRunning() (bool, error) {
	var status struct {
		Running bool `json:"running"`
	}
	err := q.ask("query-status", nil, &status)
	return status.Running, err
}

func (q *qmp) wait(done func() (bool, error)) error {
	for range 300 {
		if ok, err := done(); ok || err != nil {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
	return problem{"QEMU", "QEMU did not finish"}
}

func (q *qmp) allJobs(status string) (bool, error) {
	jobs, err := q.ours("query-jobs")
	if err != nil {
		return false, err
	}
	all := true
	for _, job := range jobs {
		if job.Error != "" {
			return false, problem{"QEMU", job.Error}
		}
		all = all && job.Status == status
	}
	return all, nil
}

// Copies disks without their holes, and then writes what the guest writes to both
func (q *qmp) mirror(ctx context.Context, disks []copiedDisk, watch func() error) error {
	for _, d := range disks {
		// with the owner and the SELinux label
		if err := call(ctx, "cp", "-a", "--attributes-only", "-T", "--", d.path, d.copy); err != nil {
			return err
		}
		info, err := os.Stat(d.path)
		if err != nil {
			return err
		}
		if err := os.Truncate(d.copy, info.Size()); err != nil {
			return err
		}
		if err := q.do("blockdev-add", options{"driver": "file", "filename": d.copy, "node-name": d.node() + "-cow", "discard": "unmap"}); err != nil {
			return err
		}
		if err := q.do("blockdev-mirror", options{
			"job-id": d.node(), "device": d.device(), "target": d.node() + "-cow", "sync": "full",
			"copy-mode": "write-blocking", "on-target-error": "report", "auto-dismiss": false,
		}); err != nil {
			return err
		}
	}
	for {
		if ready, err := q.allJobs("ready"); ready || err != nil {
			return err
		}
		if err := watch(); err != nil {
			return err
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// Ends it with complete copies.  With block-job-complete the VM would go on in them.
func (q *qmp) finishMirror() error {
	jobs, err := q.ours("query-jobs")
	if err != nil {
		return err
	}
	for _, job := range jobs {
		if err := q.do("block-job-cancel", options{"device": job.ID}); err != nil {
			return err
		}
	}
	return q.wait(func() (bool, error) { return q.allJobs("concluded") })
}

// Takes back all of freeze and mirror, also what an earlier run has left
func (q *qmp) thaw() error {
	shown, err := q.ours("query-block-exports")
	if err != nil {
		return err
	}
	for _, export := range shown {
		if err := q.do("block-export-del", options{"id": export.ID, "mode": "hard"}); err != nil {
			return err
		}
	}
	if err := q.wait(func() (bool, error) {
		left, err := q.ours("query-block-exports")
		return len(left) == 0, err
	}); err != nil {
		return err
	}
	if err := q.deleteNodes(frozenNode); err != nil {
		return err
	}
	jobs, err := q.ours("query-jobs")
	if err != nil {
		return err
	}
	for _, job := range jobs {
		if job.Status != "concluded" {
			if err := q.do("block-job-cancel", options{"device": job.ID}); err != nil {
				return err
			}
		}
	}
	if err := q.wait(func() (bool, error) {
		jobs, err = q.ours("query-jobs")
		return !slices.ContainsFunc(jobs, func(j job) bool { return j.Status != "concluded" }), err
	}); err != nil {
		return err
	}
	for _, job := range jobs {
		if err := q.do("job-dismiss", options{"id": job.ID}); err != nil {
			return err
		}
	}
	return q.deleteNodes(copyNode)
}

func (q *qmp) deleteNodes(names *regexp.Regexp) error {
	nodes, err := q.nodes()
	if err != nil {
		return err
	}
	for _, node := range slices.Sorted(maps.Keys(nodes)) {
		if names.MatchString(node) {
			if err := q.do("blockdev-del", options{"node-name": node}); err != nil {
				return err
			}
		}
	}
	return nil
}

// Files with the disks as they are now, all at one moment.  What the guest overwrites from now on is copied away first.
// When there is no space for that the files break, and not the guest.
func (q *qmp) freeze(disks []disk) ([]string, error) {
	if err := os.MkdirAll(exports, 0o700); err != nil {
		return nil, err
	}
	const canWrite = 2
	inside := fmt.Sprintf("/proc/%d/root", q.pid)
	if syscall.Access(inside+copies, canWrite) != nil || !exists(inside+exports) {
		return nil, problem{"SANDBOX", "QEMU cannot use the files of the backup"}
	}
	sizes, err := q.nodes()
	if err != nil {
		return nil, err
	}
	var actions []options
	for _, d := range disks {
		info, err := os.Stat(d.path)
		if err != nil {
			return nil, err
		}
		if size, ok := sizes[d.device()]; !ok || size != info.Size() {
			return nil, problem{"QEMU", fmt.Sprintf("%s has %d bytes, and QEMU has %v", d.path, info.Size(), sizes)}
		}
		saved := fmt.Sprintf("%s/%d", copies, d.number)
		if err := os.WriteFile(saved, nil, 0o600); err != nil {
			return nil, err
		}
		if err := os.Truncate(saved, info.Size()); err != nil {
			return nil, err
		}
		if err := q.do("blockdev-add", options{"driver": "file", "filename": saved, "node-name": d.node() + "-cow"}); err != nil {
			return nil, err
		}
		actions = append(actions, options{"type": "blockdev-backup", "data": options{
			"job-id": d.node(), "device": d.device(), "target": d.node() + "-cow",
			"sync": "none", "filter-node-name": d.node() + "-cbw", "on-cbw-error": "break-snapshot", "auto-dismiss": false,
		}})
	}
	if err := q.do("transaction", options{"actions": actions}); err != nil {
		return nil, err
	}
	var files []string
	for _, d := range disks {
		file := fmt.Sprintf("%s/%d", exports, d.number)
		if err := writeFile(file, "", 0o600); err != nil {
			return nil, err
		}
		if err := q.do("blockdev-add", options{"driver": "snapshot-access", "file": d.node() + "-cbw", "node-name": d.node()}); err != nil {
			return nil, err
		}
		if err := q.do("block-export-add", options{
			"type": "fuse", "id": d.node(), "node-name": d.node(), "mountpoint": file, "writable": false, "allow-other": "off",
		}); err != nil {
			return nil, err
		}
		info, err := os.Stat(file)
		if err == nil && info.Size() != sizes[d.device()] {
			if err = fetchMount(q.pid, file); err == nil {
				info, err = os.Stat(file)
			}
		}
		if err != nil {
			return nil, problem{"SANDBOX", err.Error()}
		}
		// still the empty file, which must never pass for a disk
		if info.Size() != sizes[d.device()] {
			return nil, problem{"SANDBOX", "the disks that QEMU shows cannot be seen"}
		}
		files = append(files, file)
	}
	return files, nil
}
