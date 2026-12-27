/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Containers are a service, and the directories that it writes to

// Not all that podman knows, as that has the environment, with its passwords
const inspect = `{"id":{{json .ID}},"unit":{{json (index .Config.Labels "PODMAN_SYSTEMD_UNIT")}},"status":{{json .State.Status}},` +
	`"cgroup":{{json .State.CgroupPath}},"mounts":{{json .Mounts}},"image":{{json .ImageName}},"digest":{{json .ImageDigest}}}`

var (
	validUnit     = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9:_.\\@-]*\.service$`)
	unnamedVolume = regexp.MustCompile(`^[0-9a-f]{64}$`)
	bindSetting   = regexp.MustCompile(`(?m)^\s*Bind(ReadOnly)?\s*=\s*(/[^:\n]*)`)
)

type savedPath struct {
	Path string `json:"path"`
	// the name of the volume of podman that it is
	Volume *string `json:"volume"`
	// "data", "layer" of an image, or "settings"
	Kind string `json:"kind"`
}

type sizedPath struct {
	savedPath
	Size *int64 `json:"size"`
}

type image struct {
	Name   string `json:"name"`
	Digest string `json:"digest"`
}

type container struct {
	Name string `json:"name"`
	// who runs it with podman, or nothing for root
	User string `json:"user"`
	UID  int    `json:"uid"`
	Unit string `json:"unit"`
	// of its containers
	Images []image `json:"images"`
	// the file with its settings
	Source  string      `json:"source"`
	Paths   []savedPath `json:"paths"`
	LeftOut []string    `json:"leftOut"`

	// another one after each start
	state string
	// what runs: IDs for podman, and cgroups
	running, cgroups []string
}

// Asking a user who is not logged in would start all services of that user
func hasManager(user string, uid int) bool {
	return user == "" || isDir(fmt.Sprintf("%s/run/user/%d", root, uid))
}

// In a unit of its own, so that it is not cut off half-way when this program is stopped
func podman(ctx context.Context, user string, args ...string) (string, error) {
	// what it says goes to files in /run, as SELinux does not let a service hand pipes to the system bus, nor files in /var/tmp to systemd
	if err := os.MkdirAll(running, 0o700); err != nil {
		return "", err
	}
	out, err := tempFile(running)
	if err != nil {
		return "", err
	}
	defer out.Close()
	said, err := tempFile(running)
	if err != nil {
		return "", err
	}
	defer said.Close()

	path, _ := exec.LookPath("podman")
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	args = append(append(managerOf(user), "--pipe", "--wait", "--collect", "--quiet", cmp.Or(path, "podman")), args...)
	cmd := exec.CommandContext(ctx, "systemd-run", args...)
	cmd.Stdout, cmd.Stderr = out, said
	err = cmd.Run()
	if ctx.Err() != nil {
		return "", problem{"PODMAN", "podman does not answer"}
	}
	if err != nil {
		said.Seek(0, io.SeekStart)
		text, _ := io.ReadAll(io.LimitReader(said, limit))
		lines := strings.Split(strings.TrimSpace(string(text)), "\n")
		return "", problem{"PODMAN", cmp.Or(lines[len(lines)-1], fmt.Sprintf("podman: %d", cmd.ProcessState.ExitCode()))}
	}
	out.Seek(0, io.SeekStart)
	text, err := io.ReadAll(io.LimitReader(out, limit+1))
	if len(text) > limit {
		return "", problem{"PODMAN", "podman says too much"}
	}
	return string(text), err
}

// What systemd knows of a unit
type properties map[string]string

func (p properties) state() string {
	return p["ActiveState"] + p["InvocationID"]
}

func showUnits(ctx context.Context, user string, names ...string) (map[string]properties, error) {
	if len(names) == 0 {
		return nil, nil
	}
	text, err := output(ctx, "systemctl", append(append(managerOf(user), "show", "-p", "LoadState,ActiveState,InvocationID,ControlGroup,SourcePath"), names...)...)
	if err != nil {
		return nil, err
	}
	blocks := strings.Split(text, "\n\n")
	if len(blocks) < len(names) {
		return nil, fmt.Errorf("systemctl does not know all of %s", strings.Join(names, " "))
	}
	known := map[string]properties{}
	for i, name := range names {
		known[name] = properties{}
		for line := range strings.Lines(blocks[i]) {
			key, value, _ := strings.Cut(strings.TrimSuffix(line, "\n"), "=")
			known[name][key] = value
		}
	}
	return known, nil
}

type mount struct {
	savedPath
	writable bool
}

// What of these to save, and what of the rest could be missed
func (c *container) sortMounts(ctx context.Context, mounts []mount) error {
	conf, _, err := readConfig()
	if err != nil {
		return err
	}
	own := []string{realPath(data)}
	if strings.HasPrefix(conf.Repository, "/") {
		own = append(own, realPath(conf.Repository))
	}
	var mounted []string
	var writable []savedPath
	c.Paths, c.LeftOut = []savedPath{}, []string{}
	for _, m := range mounts {
		path := realPath(m.Path)
		info, err := os.Stat(path)
		isThere := err == nil
		if isBelow(path, system...) || isThere && !info.IsDir() && !info.Mode().IsRegular() {
			continue
		}
		hasOwn := slices.ContainsFunc(own, func(other string) bool { return isBelow(other, path) })
		// the name of a volume without a name is a number, and podman deletes it with its container
		unnamed := m.Volume != nil && unnamedVolume.MatchString(*m.Volume)
		if isShared(path) || hasOwn || unnamed || isThere && !isLocal(ctx, path) {
			c.LeftOut = append(c.LeftOut, path)
			continue
		}
		mounted = append(mounted, path)
		if m.writable && !slices.ContainsFunc(writable, func(other savedPath) bool { return path == other.Path }) {
			writable = append(writable, savedPath{path, m.Volume, m.Kind})
		}
	}
	for _, path := range writable {
		if !slices.ContainsFunc(writable, func(other savedPath) bool { return path.Path != other.Path && isBelow(path.Path, other.Path) }) {
			c.Paths = append(c.Paths, path)
		}
	}
	// what is below one of these is saved with it, but not when it is a mount of its own
	for _, path := range mounted {
		if !slices.ContainsFunc(c.Paths, func(top savedPath) bool {
			return isBelow(path, top.Path) && (path == top.Path || findMount(ctx, "TARGET", path) == findMount(ctx, "TARGET", top.Path))
		}) {
			c.LeftOut = append(c.LeftOut, path)
		}
	}
	slices.Sort(c.LeftOut)
	c.LeftOut = slices.Compact(c.LeftOut)
	return nil
}

// Nothing when it is gone
func textOf(path string) (string, error) {
	text, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
		return "", nil
	}
	return string(text), err
}

// Those of the "Containers" page
func nspawnContainers(ctx context.Context) (map[string]container, error) {
	files, err := list(nspawn)
	if err != nil {
		return nil, err
	}
	found := map[string]container{}
	for _, file := range files {
		name, isSettings := strings.CutSuffix(file, ".nspawn")
		if !isSettings || !validName.MatchString(name) {
			continue
		}
		c := container{Name: name, Unit: "systemd-nspawn@" + name + ".service", Images: []image{}, Source: nspawn + "/" + file}
		tree := images + "/" + name + ".mstack"
		if !isDir(tree) || isLink(tree) {
			tree = images + "/" + name
		}
		if !isDir(tree) || isLink(tree) {
			continue
		}
		text, err := textOf(c.Source)
		if err != nil {
			return nil, err
		}
		if !strings.HasPrefix(text, "# Written by cockpit-machined\n") {
			continue
		}
		mounts := []mount{{savedPath{tree, nil, "data"}, true}}
		if strings.HasSuffix(tree, ".mstack") {
			// one of an OCI image has links to the layers that it needs
			entries, err := os.ReadDir(tree)
			if err != nil {
				return nil, err
			}
			for _, entry := range entries {
				if entry.Type()&fs.ModeSymlink != 0 {
					mounts = append(mounts, mount{savedPath{tree + "/" + entry.Name(), nil, "layer"}, true})
				}
			}
		}
		for _, match := range bindSetting.FindAllStringSubmatch(text, -1) {
			mounts = append(mounts, mount{savedPath{strings.TrimSpace(match[2]), nil, "data"}, match[1] == ""})
		}
		if err := c.sortMounts(ctx, mounts); err != nil {
			return nil, err
		}
		known, err := showUnits(ctx, "", c.Unit)
		if err != nil {
			return nil, err
		}
		unit := known[c.Unit]
		c.state = unit.state()
		if active := unit["ActiveState"]; active != "inactive" && active != "failed" {
			c.running, c.cgroups = []string{name}, []string{unit["ControlGroup"] + "/payload"}
		}
		found["ct-"+name] = c
	}
	return found, nil
}

type inspected struct {
	ID     string `json:"id"`
	Unit   string `json:"unit"`
	Status string `json:"status"`
	Cgroup string `json:"cgroup"`
	Image  string `json:"image"`
	Digest string `json:"digest"`
	Mounts []struct {
		Type     string  `json:"Type"`
		Name     *string `json:"Name"`
		Source   string  `json:"Source"`
		Writable bool    `json:"RW"`
	} `json:"mounts"`
}

// The services of a user that have containers now, and those of "seen" that are stopped, as then there is nothing to look at
func podmanContainers(ctx context.Context, user string, uid int, seen map[string]container) (map[string]container, error) {
	text, err := podman(ctx, user, "ps", "-aq", "--no-trunc", "--filter", "label=PODMAN_SYSTEMD_UNIT")
	if err != nil {
		return nil, err
	}
	services := map[string][]inspected{}
	if ids := strings.Fields(text); len(ids) > 0 {
		if text, err = podman(ctx, user, append([]string{"inspect", "--format", inspect}, ids...)...); err != nil {
			return nil, err
		}
		for line := range strings.Lines(text) {
			var one inspected
			if err := json.Unmarshal([]byte(line), &one); err != nil {
				return nil, err
			}
			if validUnit.MatchString(one.Unit) {
				services[one.Unit] = append(services[one.Unit], one)
			}
		}
	}
	names := slices.Sorted(maps.Keys(services))
	for _, c := range seen {
		if c.User == user && services[c.Unit] == nil {
			names = append(names, c.Unit)
		}
	}
	known, err := showUnits(ctx, user, names...)
	if err != nil {
		return nil, err
	}
	found := map[string]container{}
	for unit, about := range known {
		name := strings.TrimSuffix(unit, ".service")
		// app@alice.service of root is not app.service of alice
		tag := "podman-" + name
		if user != "" || strings.Contains(name, "@") {
			tag += "@" + user
		}
		c, wasSeen := seen[tag]
		if containers := services[unit]; containers != nil {
			c = container{Name: name, User: user, UID: uid, Unit: unit}
			if err := c.inspect(ctx, containers); err != nil {
				return nil, err
			}
		} else if about["LoadState"] == "not-found" || !wasSeen {
			continue
		} else {
			c.running, c.cgroups = nil, nil
		}
		c.Source, c.state = about["SourcePath"], about.state()
		found[tag] = c
	}
	return found, nil
}

func (c *container) inspect(ctx context.Context, containers []inspected) error {
	var mounts []mount
	c.Images = []image{}
	for _, one := range containers {
		// one that is stopping still writes
		if one.Status == "running" || one.Status == "stopping" {
			c.running = append(c.running, one.ID)
			if one.Cgroup != "" {
				// it comes from the user, and root opens files below it
				if !strings.HasPrefix(one.Cgroup, "/") || filepath.Clean(one.Cgroup) != one.Cgroup {
					return problem{"PODMAN", "podman: a cgroup is not valid"}
				}
				c.cgroups = append(c.cgroups, one.Cgroup)
			}
		}
		if its := (image{one.Image, one.Digest}); one.Image != "" && !slices.Contains(c.Images, its) {
			c.Images = append(c.Images, its)
		}
		for _, m := range one.Mounts {
			if m.Type == "bind" || m.Type == "volume" {
				mounts = append(mounts, mount{savedPath{m.Source, m.Name, "data"}, m.Writable})
			}
		}
	}
	slices.Sort(c.running)
	slices.SortFunc(c.Images, func(a, b image) int { return cmp.Or(cmp.Compare(a.Name, b.Name), cmp.Compare(a.Digest, b.Digest)) })
	return c.sortMounts(ctx, mounts)
}

// All containers, with those of podman that are stopped as they were "seen" the last time.  And a problem when podman does not answer.
func findContainers(ctx context.Context, seen map[string]container) (map[string]container, *problem, error) {
	found := map[string]container{}
	for tag, c := range seen {
		if strings.HasPrefix(tag, "podman-") {
			owner, err := findUser(ctx, c.User)
			if err != nil {
				return nil, nil, err
			}
			if owner.name != "" && owner.uid == c.UID {
				found[tag] = c
			}
		}
	}
	users := []account{{}}
	// only of those who have used podman since they logged in
	homes, _ := filepath.Glob(root + "/run/user/*/libpod")
	for _, home := range homes {
		uid := filepath.Base(filepath.Dir(home))
		user, err := findAccount(ctx, uid)
		if err != nil {
			return nil, nil, err
		}
		if strconv.Itoa(user.uid) == uid && user.name != "" {
			users = append(users, user)
		}
	}
	if _, err := exec.LookPath("podman"); err != nil {
		users = nil
	}
	var last *problem
	for _, user := range users {
		now, err := podmanContainers(ctx, user.name, user.uid, found)
		if err != nil { // a user can put anything in the place of podman
			last = &problem{"PODMAN", "podman of " + cmp.Or(user.name, "root") + ": " + problemOf(err).Detail}
			fmt.Fprintln(os.Stderr, last.Detail)
			continue
		}
		maps.DeleteFunc(found, func(_ string, c container) bool { return c.User == user.name })
		maps.Copy(found, now)
	}
	ours, err := nspawnContainers(ctx)
	if err == nil {
		// what was cut off has not found all
		err = ctx.Err()
	}
	maps.Copy(found, ours)
	return found, last, err
}

func findAgain(ctx context.Context, tag string, seen container) (container, error) {
	var found map[string]container
	var err error
	if strings.HasPrefix(tag, "ct-") {
		found, err = nspawnContainers(ctx)
	} else if hasManager(seen.User, seen.UID) {
		found, err = podmanContainers(ctx, seen.User, seen.UID, map[string]container{tag: seen})
	} else {
		seen.state, seen.running, seen.cgroups = "", nil, nil
		found = map[string]container{tag: seen}
	}
	if err != nil {
		return seen, err
	}
	c, ok := found[tag]
	if !ok {
		return seen, problem{"CHANGED", "deleted"}
	}
	if strings.HasPrefix(tag, "ct-") && c.running == nil && exists(machines+"/"+c.Name) {
		return seen, problem{"OTHER_UNIT", ""}
	}
	return c, nil
}

// All containers, with the size of each path.  "status" has what this has found.
func look(ctx context.Context, _ []string) (any, error) {
	s, err := loadState()
	if err != nil {
		return nil, err
	}
	found, failed, err := findContainers(ctx, s.Seen)
	if err != nil {
		return nil, err
	}
	// a run finds them itself, and writes this file
	if runs, err := isRunning(ctx); err != nil {
		return nil, err
	} else if !runs {
		if s, err = loadState(); err != nil {
			return nil, err
		}
		s.Seen = found
		if err := writeJSON(stateFile, s); err != nil {
			return nil, err
		}
	}
	type sized struct {
		container
		Paths []sizedPath `json:"paths"`
	}
	containers := map[string]sized{}
	for tag, c := range found {
		paths := []sizedPath{}
		for _, path := range c.Paths {
			short, cancel := context.WithTimeout(ctx, 20*time.Second)
			paths = append(paths, sizedPath{path, diskUsage(short, path.Path)})
			cancel()
		}
		containers[tag] = sized{c, paths}
	}
	return map[string]any{"problem": failed, "containers": containers}, nil
}
