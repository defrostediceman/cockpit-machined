/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// the longest pause of a container
var longestPause = func() time.Duration {
	if root != "" {
		return 5 * time.Second
	}
	return time.Minute
}()

var (
	imageSetting = regexp.MustCompile(`(?m)^# cockpit-machined-image=([A-Za-z0-9_.-]+)$`)
	fileSetting  = regexp.MustCompile(`(?m)^[ \t]*(?:Yaml|ConfigMap|EnvironmentFile)[ \t]*=(.*)`)
	// several in a line, also in quotes
	fileName = regexp.MustCompile(`(?:"[^"]*"|'[^']*'|\S)+`)
	// of a process: what it writes through memory to files that others see as well
	sharedMemory = regexp.MustCompile(`(?m)^([0-9a-f]+)-([0-9a-f]+) .w.s`)
)

// What a backup says of its container, in guest.json
type savedContainer struct {
	Format  int         `json:"format"`
	Kind    string      `json:"kind"`
	Tag     string      `json:"tag"`
	Name    string      `json:"name"`
	User    string      `json:"user"`
	UID     int         `json:"uid"`
	Unit    string      `json:"unit"`
	Images  []image     `json:"images"`
	Paths   []sizedPath `json:"paths"`
	LeftOut []string    `json:"leftOut"`
}

// The files with its settings, and what of them cannot be saved, but for those below "paths".  A user can name anything here, also a device or a pipe.
func (c container) settings(ctx context.Context, tag string, paths []savedPath) (settings []savedPath, noFiles []string, err error) {
	// nothing when it is not there.  When that cannot be told, the backup fails.
	lstat := func(path string) (fs.FileInfo, error) {
		info, err := os.Lstat(path)
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
			return nil, nil
		}
		return info, err
	}
	text := ""
	if c.Source != "" {
		source := realPath(c.Source)
		info, err := lstat(source)
		if err != nil {
			return nil, nil, err
		}
		// one below /usr is read, but not saved
		if info != nil && info.Mode().IsRegular() && !isBelow(source, system[1:]...) {
			file, err := openFile(source, syscall.O_RDONLY|syscall.O_NONBLOCK)
			if err != nil {
				return nil, nil, err
			}
			defer file.Close()
			// another one can be there by now
			if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
				return nil, nil, cmp.Or(err, error(problem{"CHANGED", source}))
			}
			read, err := io.ReadAll(io.LimitReader(file, limit))
			if err != nil {
				return nil, nil, err
			}
			text = strings.ReplaceAll(string(read), "\\\n", " ")
		}
	}

	files := []string{c.Source}
	if strings.HasPrefix(tag, "ct-") {
		dropins, err := listPaths(units + "/" + c.Unit + ".d")
		if err != nil {
			return nil, nil, err
		}
		files = append(files, dropins...)
		for _, match := range imageSetting.FindAllStringSubmatch(text, -1) {
			files = append(files, notes+"/"+match[1])
		}
	} else {
		owner, err := findUser(ctx, c.User)
		if err != nil {
			return nil, nil, err
		}
		for _, match := range fileSetting.FindAllStringSubmatch(text, -1) {
			for _, name := range fileName.FindAllString(match[1], -1) {
				name = strings.TrimPrefix(strings.NewReplacer(`"`, "", `'`, "").Replace(name), "-")
				name = strings.ReplaceAll(name, "%h", owner.home)
				if name != "" && !filepath.IsAbs(name) {
					name = filepath.Dir(c.Source) + "/" + name
				}
				files = append(files, name)
			}
		}
	}
	var skip []string
	for _, path := range paths {
		skip = append(skip, path.Path)
	}
	seen := map[string]bool{}
	for _, file := range files {
		if file == "" {
			continue
		}
		// a link itself is not saved, only what it points to
		directory, name := filepath.Split(file)
		for _, path := range []string{filepath.Join(realPath(directory), name), realPath(file)} {
			if seen[path] || isBelow(path, system...) || isBelow(path, skip...) {
				continue
			}
			seen[path] = true
			info, err := lstat(path)
			if err != nil {
				return nil, nil, err
			}
			if info != nil && info.Mode().IsRegular() {
				settings = append(settings, savedPath{path, nil, "settings"})
			} else if info != nil || strings.Contains(path, "%") {
				noFiles = append(noFiles, path)
			}
		}
	}
	return settings, noFiles, nil
}

// An empty file or directory for each path, which stays open
func (c container) stage(ctx context.Context, tag string, paths []savedPath, leftOut []string) (binds []bind, files []*os.File, err error) {
	if err := os.RemoveAll(stage); err != nil {
		return nil, nil, err
	}
	saved := savedContainer{Format: 1, Kind: "container", Tag: tag, Name: c.Name, User: c.User, UID: c.UID, Unit: c.Unit, Images: c.Images,
		Paths: []sizedPath{}, LeftOut: leftOut}
	for i, path := range paths {
		file, err := openFile(path.Path, oPath)
		if err != nil {
			return binds, files, err
		}
		files = append(files, file)
		info, err := file.Stat()
		if err != nil {
			return binds, files, err
		}
		place := stage + "/data" + path.Path
		if info.IsDir() {
			err = os.MkdirAll(place, 0o700)
		} else if err = os.MkdirAll(filepath.Dir(place), 0o700); err == nil {
			err = os.WriteFile(place, nil, 0o600)
		}
		if err != nil {
			return binds, files, err
		}
		binds = append(binds, bind{path.Path, place, inherited(i)})
		saved.Paths = append(saved.Paths, sizedPath{path, diskUsage(ctx, path.Path)})
	}
	return binds, files, writeJSON(stage+"/guest.json", saved)
}

// A write through a shared memory map can leave all times of a file as they are.  Restic would miss it, but for a new change time.
func (c container) touchMapped() error {
	for _, cgroup := range c.cgroups {
		if err := filepath.WalkDir(cgroups+cgroup, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.Name() != "cgroup.procs" {
				return ignoreMissing(err)
			}
			pids, err := textOf(path)
			if err != nil {
				return err
			}
			for _, pid := range strings.Fields(pids) {
				if err := touchMappedBy(root + "/proc/" + pid); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}

func ignoreMissing(err error) error {
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func touchMappedBy(process string) error {
	mapped, err := textOf(process + "/maps")
	if err != nil {
		return err
	}
	for _, match := range sharedMemory.FindAllStringSubmatch(mapped, -1) {
		start, _ := strconv.ParseUint(match[1], 16, 64)
		end, _ := strconv.ParseUint(match[2], 16, 64)
		if err := ignoreMissing(touch(fmt.Sprintf("%s/map_files/%x-%x", process, start, end))); err != nil {
			return err
		}
	}
	return nil
}

func touch(path string) error {
	// opened once, as the process can put another file there, which must not get the mode of this one
	file, err := os.OpenFile(path, oPath, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return err
	}
	return os.Chmod(fmt.Sprintf("/proc/self/fd/%d", file.Fd()), info.Mode())
}

// What is paused, in a file until it no longer is
type held struct {
	Tag        string   `json:"tag"`
	User       string   `json:"user"`
	UID        int      `json:"uid"`
	Containers []string `json:"containers"`
	// of systemd-nspawn.  Nothing for podman.
	Cgroup *string `json:"cgroup"`
}

func (c container) pause(ctx context.Context, tag, file string) error {
	var other held
	if found, err := readJSON(file, &other); err != nil {
		return err
	} else if found {
		return problem{"PAUSED", other.Tag}
	}
	h := held{Tag: tag, User: c.User, UID: c.UID, Containers: c.running}
	if strings.HasPrefix(tag, "ct-") {
		cgroup := cgroups + c.cgroups[0]
		h.Cgroup = &cgroup
	}
	if err := writeJSON(file, h); err != nil {
		return err
	}
	if h.Cgroup == nil {
		_, err := podman(ctx, c.User, append([]string{"pause"}, c.running...)...)
		return err
	}
	if err := os.WriteFile(*h.Cgroup+"/cgroup.freeze", []byte("1"), 0o600); err != nil {
		return err
	}
	for range 100 {
		events, err := os.ReadFile(*h.Cgroup + "/cgroup.events")
		if err != nil || strings.Contains(string(events), "frozen 1") {
			return err
		}
		sleep(ctx, 100*time.Millisecond)
	}
	return errors.New("it does not freeze")
}

func resume(ctx context.Context, file string) error {
	var h held
	found, err := readJSON(file, &h)
	if err != nil {
		return err
	}
	if found && h.Cgroup != nil {
		if err := ignoreMissing(os.WriteFile(*h.Cgroup+"/cgroup.freeze", []byte("0"), 0o600)); err != nil {
			return err
		}
	} else if found && hasManager(h.User, h.UID) {
		if !h.unpause(ctx) {
			return problem{"PAUSED", h.Tag}
		}
	}
	return os.RemoveAll(file)
}

func (h held) unpause(ctx context.Context) bool {
	for range 3 {
		podman(ctx, h.User, append([]string{"unpause"}, h.Containers...)...)
		// when this program was stopped, podman can still be about to pause them
		sleep(ctx, time.Second)
		paused, err := podman(ctx, h.User, "ps", "-q", "--no-trunc", "--filter", "status=paused")
		if err == nil && !slices.ContainsFunc(strings.Fields(paused), func(id string) bool { return slices.Contains(h.Containers, id) }) {
			return true
		}
	}
	return false
}

func backUpContainer(ctx context.Context, c config, tag string, seen container, progress func(float64) error) (saved Saved, err error) {
	guest, err := findAgain(ctx, tag, seen)
	if err != nil {
		return saved, err
	}
	var paths []savedPath
	var excluded []string
	leftOut := append([]string{}, guest.LeftOut...)
	for _, path := range guest.Paths {
		if slices.Contains(c.Exclude, tag+":"+path.Path) {
			excluded = append(excluded, path.Path)
		} else if path.Volume != nil && !exists(path.Path) {
			// podman deletes some volumes when it stops, as those of emptyDir
			leftOut = append(leftOut, path.Path)
		} else {
			paths = append(paths, path)
		}
	}
	if len(paths) == 0 && len(guest.Paths) > len(excluded) {
		return saved, problem{"INCOMPLETE", "no volume is there"}
	}
	settings, noFiles, err := guest.settings(ctx, tag, paths)
	if err != nil {
		return saved, err
	}
	leftOut = append(leftOut, noFiles...)
	paths = append(paths, settings...)

	how := "off"
	if guest.running != nil {
		how = "running"
	}
	// layers never change
	live := how == "running" && slices.ContainsFunc(paths, func(path savedPath) bool { return path.Kind == "data" })
	if live {
		how = "live"
	}
	last, err := listSnapshots(ctx, c, "--host", c.Host, "--tag", tag, "--latest", "1")
	if err != nil {
		return saved, err
	}
	b := stageBackup{tag: tag, how: how}
	b.progress = progress
	b.watch = func() error {
		// the systemd of a user is only asked at the end, as each question opens a session
		same := !slices.ContainsFunc(guest.cgroups, func(cgroup string) bool { return !isDir(cgroups + cgroup) })
		if same && guest.User == "" {
			known, err := showUnits(ctx, "", guest.Unit)
			if err != nil {
				return err
			}
			same = known[guest.Unit].state() == guest.state
		}
		if !same {
			return problem{"CHANGED", "started or stopped"}
		}
		return nil
	}
	if len(last) > 0 {
		b.parent = last[0].ID
	}

	var first, second summary
	defer func() {
		for _, file := range b.files {
			file.Close()
		}
		// the first pass is of no more use after the second
		bad := []string{first.Snapshot, second.Snapshot}
		if err == nil {
			bad = slices.DeleteFunc(bad, func(id string) bool { return id == saved.Snapshot })
		}
		if failed := discardLater(bad...); failed != nil {
			err = failed
		}
	}()
	if b.binds, b.files, err = guest.stage(ctx, tag, paths, append(slices.Clone(leftOut), excluded...)); err != nil {
		return saved, err
	}
	first, err = b.run(ctx, c)
	if err != nil {
		// a file that is deleted meanwhile does no harm
		if p := problemOf(err); !live || p.Code != "INCOMPLETE" || !strings.HasSuffix(p.Detail, gone) || first.Snapshot == "" {
			return saved, err
		}
	}
	again, err := findAgain(ctx, tag, guest)
	if err != nil {
		return saved, err
	}
	if again.state != guest.state || !slices.Equal(again.running, guest.running) {
		return saved, problem{"CHANGED", "started or stopped"}
	}
	saved = Saved{Snapshot: first.Snapshot, How: how, Added: first.Added, LeftOut: leftOut}
	if live {
		b.parent = first.Snapshot
		var paused bool
		if second, paused, err = b.runPaused(ctx, c, guest); err != nil {
			return saved, err
		}
		if paused {
			saved.Snapshot, saved.How = second.Snapshot, "paused"
		}
		saved.Added += second.Added
	}
	return saved, nil
}

// What has changed since the first pass.  Not when that takes too long, or the container cannot be paused.
func (b stageBackup) runPaused(ctx context.Context, c config, guest container) (last summary, done bool, err error) {
	file := fmt.Sprintf("%s/held-%d.json", running, guest.UID)
	defer func() {
		// also when this program is stopped
		if failed := resume(context.WithoutCancel(ctx), file); failed != nil {
			err = failed
		}
	}()
	err = guest.touchMapped()
	end := time.Now().Add(longestPause)
	if err == nil {
		err = guest.pause(ctx, b.tag, file)
	}
	if ctx.Err() != nil {
		return last, false, ctx.Err()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s was not paused: %v\n", b.tag, err)
		return last, false, nil
	}

	tooLong := errors.New("the pause takes too long")
	watch := b.watch
	b.how = "paused"
	b.watch = func() error {
		if err := watch(); err != nil {
			return err
		}
		if time.Now().After(end) {
			return tooLong
		}
		return nil
	}
	b.release = func() error { return resume(context.WithoutCancel(ctx), file) }
	last, err = b.run(ctx, c)
	if err == nil {
		err = b.watch()
	}
	if err == tooLong {
		return last, false, nil
	}
	return last, err == nil, err
}
