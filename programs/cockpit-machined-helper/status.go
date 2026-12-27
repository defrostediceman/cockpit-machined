/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"cmp"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

var validSnapshot = regexp.MustCompile(`^[0-9a-f]{8,64}$`)

// Without a look at the backups, as a share that does not answer would hold this up
func status(ctx context.Context, _ []string) (any, error) {
	c, isSet, err := readConfig()
	if err != nil {
		return nil, err
	}
	s, err := loadState()
	if err != nil {
		return nil, err
	}
	var progress map[string]any
	if _, err := readJSON(progressFile, &progress); err != nil {
		return nil, err
	}
	if info, err := os.Stat(progressFile); err == nil && progress != nil {
		progress["still"] = int64(time.Since(info.ModTime()).Seconds())
	}
	_, missing := exec.LookPath("restic")
	guests, err := guestTags(c, s)
	if err != nil {
		return nil, err
	}
	answer := map[string]any{"restic": missing == nil, "config": nil, "state": s, "progress": progress, "running": false, "overdue": false, "guests": guests}
	if isSet {
		answer["config"] = c
		if answer["running"], err = isRunning(ctx); err != nil {
			return nil, err
		}
	}
	if isSet && c.Schedule != nil {
		due, err := lastSlot(*c.Schedule, time.Now().Add(-time.Hour))
		if err != nil {
			return nil, err
		}
		answer["overdue"] = s.Slot < due
	}
	return answer, nil
}

type backup struct {
	ID    string `json:"id"`
	Time  string `json:"time"`
	Host  string `json:"host"`
	Guest string `json:"guest"`
	How   string `json:"how"`
	Size  *int64 `json:"size"`
}

func listBackups(ctx context.Context, _ []string) (any, error) {
	c, err := loadConfig()
	if err != nil {
		return nil, err
	}
	var bad []string
	if _, err := readJSON(discardFile, &bad); err != nil {
		return nil, err
	}
	all, err := listSnapshots(ctx, c)
	if err != nil {
		return nil, err
	}
	backups := []backup{}
	for _, snapshot := range all {
		guest := slices.IndexFunc(snapshot.Tags, func(tag string) bool {
			return strings.HasPrefix(tag, "vm-") || strings.HasPrefix(tag, "ct-") || strings.HasPrefix(tag, "podman-")
		})
		if guest < 0 || slices.Contains(bad, snapshot.ID) {
			continue
		}
		how := "off"
		if i := slices.IndexFunc(snapshot.Tags, func(tag string) bool { return tag == "running" || tag == "paused" || tag == "live" }); i >= 0 {
			how = snapshot.Tags[i]
		}
		backups = append(backups, backup{snapshot.ID, snapshot.Time, snapshot.Host, snapshot.Tags[guest], how, snapshot.Summary.Processed})
	}
	return backups, nil
}

func forget(ctx context.Context, ids []string) (any, error) {
	if !slices.ContainsFunc(ids, func(id string) bool { return !validSnapshot.MatchString(id) }) {
		c, err := loadConfig()
		if err != nil {
			return nil, err
		}
		// a command that was cut off leaves its lock
		if _, err := restic(ctx, c, "unlock"); err != nil {
			return nil, err
		}
		_, err = restic(ctx, c, append([]string{"forget"}, ids...)...)
		return nil, err
	}
	return nil, problem{"SETTINGS", ""}
}

// What is known of a backup, with the settings of a VM as text.  All of it comes from outside.
func show(ctx context.Context, args []string) (any, error) {
	vm, container, err := readGuest(ctx, args[0])
	if container != nil {
		return container, err
	}
	return vm, err
}

type restorablePath struct {
	sizedPath
	// the same path, another one beside it, or nothing for a layer or a file with settings that is there
	Target *string `json:"target"`
}

type restorableContainer struct {
	savedContainer
	Paths []restorablePath `json:"paths"`
}

// One of the two
func readGuest(ctx context.Context, id string) (vm *savedVM, container *restorableContainer, err error) {
	if !validSnapshot.MatchString(id) {
		return nil, nil, problem{"SETTINGS", ""}
	}
	c, err := loadConfig()
	if err != nil {
		return nil, nil, err
	}
	text, err := dumpGuest(ctx, c, id)
	if err != nil {
		return nil, nil, err
	}
	var about struct {
		Format int    `json:"format"`
		Kind   string `json:"kind"`
	}
	if err := json.Unmarshal(text, &about); err != nil {
		return nil, nil, err
	}
	if about.Format != 1 {
		return nil, nil, problem{"FORMAT", ""}
	}
	if about.Kind == "container" {
		if err := json.Unmarshal(text, &container); err != nil {
			return nil, nil, err
		}
		return nil, container, container.addTargets(id)
	}
	if err := json.Unmarshal(text, &vm); err != nil {
		return nil, nil, err
	}
	for _, file := range vm.Files {
		directory, name := filepath.Split(file.File)
		if file.File != "image/disk.raw" && (directory != "disks/" || name == "" || name == "." || name == "..") {
			return nil, nil, problem{"FORMAT", ""}
		}
	}
	return vm, nil, nil
}

func dumpGuest(ctx context.Context, c config, id string) ([]byte, error) {
	command, err := resticCommand("dump", id, "/guest.json")
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	if cmd.Env, err = resticEnv(c, data); err != nil {
		return nil, err
	}
	var said strings.Builder
	cmd.Stderr = &said
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	text, err := io.ReadAll(io.LimitReader(stdout, limit+1))
	if len(text) > limit {
		cmd.Process.Kill()
		stdout.Close()
		cmd.Wait()
		return nil, problem{"FORMAT", ""}
	}
	if err := cmd.Wait(); err != nil {
		return nil, resticProblem(cmd.ProcessState.ExitCode(), cmp.Or(said.String(), err.Error()))
	}
	return text, err
}

// Where a restore puts each path: never over anything
func (g *restorableContainer) addTargets(id string) error {
	for i := range g.Paths {
		path := &g.Paths[i]
		path.Target = nil
		place := path.Path
		if !strings.HasPrefix(place, root+"/") || filepath.Clean(place) != place || isShared(place) || isBelow(place, system...) {
			return problem{"FORMAT", ""}
		}
		free, err := isFree(place, path.Kind)
		if err != nil {
			return err
		}
		if free {
			path.Target = &place
		} else if path.Kind == "data" {
			beside := place + ".restored-" + id[:8]
			path.Target = &beside
		}
	}
	return nil
}

// An empty directory is replaced, but not with a file with settings
func isFree(place, kind string) (bool, error) {
	info, err := os.Lstat(place)
	if err != nil {
		return true, nil
	}
	if kind == "settings" || !info.IsDir() {
		return false, nil
	}
	above, err := os.Lstat(filepath.Dir(place))
	if err != nil || deviceOf(above) != deviceOf(info) {
		return false, err
	}
	entries, err := os.ReadDir(place)
	return len(entries) == 0, err
}
