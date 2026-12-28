package main

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const chunk = 1 << 20

var invalid = errors.New("invalid transfer")

// os.Root keeps file transfers under the selected directory even if the
// project contains a symlink. Commands use the native Codex sandbox instead.
func transferName(name string) (string, error) {
	if !filepath.IsLocal(name) || name == "." || strings.ContainsAny(name, "\\:") ||
		filepath.ToSlash(filepath.Clean(name)) != name {
		return "", invalid
	}
	for part := range strings.SplitSeq(strings.ToLower(name), "/") {
		if part == ".git" || part == ".codex" || part == ".agents" {
			return "", invalid
		}
	}
	return filepath.FromSlash(name), nil
}

func readChunk(m message) ([]byte, bool, error) {
	name, err := transferName(m.Path)
	if err != nil || m.Limit < 0 || m.Limit > chunk || m.Offset < 0 {
		return nil, false, invalid
	}
	root, err := os.OpenRoot(m.Folder)
	if err != nil {
		return nil, false, err
	}
	defer root.Close()
	stat, err := root.Stat(name)
	if err != nil || !stat.Mode().IsRegular() {
		return nil, false, invalid
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, false, err
	}
	defer file.Close()
	stat, err = file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() < m.Offset {
		return nil, false, invalid
	}
	size := min(int64(m.Limit), stat.Size()-m.Offset)
	data := make([]byte, size)
	if _, err = file.ReadAt(data, m.Offset); err != nil {
		return nil, false, err
	}
	return data, m.Offset+size == stat.Size(), nil
}

type upload struct {
	root              *os.Root
	file              *os.File
	folder, path, tmp string
	offset            int64
}

func (u *upload) discard() {
	u.file.Close()
	if u.tmp != "" {
		u.root.Remove(u.tmp)
	}
	u.root.Close()
}

func (a *adapter) write(m message) bool {
	name, err := transferName(m.Path)
	if err != nil || m.Session == "" || len(m.Data) > base64.StdEncoding.EncodedLen(chunk) {
		return false
	}
	data, err := base64.StdEncoding.DecodeString(m.Data)
	if err != nil || len(data) > chunk || (!m.End && len(data) != chunk) {
		return false
	}
	u := a.uploads[m.Session]
	if u == nil {
		if len(a.uploads) >= 8 || m.Offset != 0 {
			return false
		}
		root, err := os.OpenRoot(m.Folder)
		if err != nil {
			return false
		}
		dir := filepath.Dir(name)
		if dir != "." && root.MkdirAll(dir, 0700) != nil {
			root.Close()
			return false
		}
		tmp := filepath.Join(dir, ".karilaa-"+m.Session+".part")
		file, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			root.Close()
			return false
		}
		u = &upload{root: root, file: file, folder: m.Folder, path: name, tmp: tmp}
		a.uploads[m.Session] = u
	}
	if u.path != name || u.folder != m.Folder || u.offset != m.Offset {
		a.finish(m.Session)
		return false
	}
	if _, err = u.file.Write(data); err != nil {
		a.finish(m.Session)
		return false
	}
	u.offset += int64(len(data))
	if !m.End {
		return true
	}
	defer a.finish(m.Session)
	if u.file.Close() != nil || u.root.Rename(u.tmp, name) != nil {
		return false
	}
	u.tmp = ""
	return true
}
