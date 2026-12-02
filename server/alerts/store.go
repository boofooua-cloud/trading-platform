package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Store — по файлу на подключённое устройство. Пишутся только изменённые, атомарно (через rename).
type Store struct{ dir string }

var keyRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

func NewStore(dir string) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dir, "users"), 0o700); err != nil {
		return nil, err
	}
	return &Store{dir: dir}, nil
}

func (s *Store) userPath(key string) string { return filepath.Join(s.dir, "users", key+".json") }

func (s *Store) LoadAll() (map[string]*User, error) {
	out := map[string]*User{}
	files, err := os.ReadDir(filepath.Join(s.dir, "users"))
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		key := strings.TrimSuffix(f.Name(), ".json")
		if !keyRe.MatchString(key) || !strings.HasSuffix(f.Name(), ".json") {
			continue
		}
		b, err := os.ReadFile(s.userPath(key))
		if err != nil {
			return nil, err
		}
		var u User
		if err := json.Unmarshal(b, &u); err != nil || u.Key != key {
			logf("пропускаю повреждённый файл %s: %v", f.Name(), err)
			continue
		}
		if u.Alerts == nil {
			u.Alerts = map[string]*Alert{}
		}
		if u.Fired == nil {
			u.Fired = map[string]Fired{}
		}
		out[key] = &u
	}
	return out, nil
}

func writeAtomic(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) Save(u *User) error {
	b, err := json.Marshal(u)
	if err != nil {
		return err
	}
	return writeAtomic(s.userPath(u.Key), b)
}

func (s *Store) Delete(key string) error {
	err := os.Remove(s.userPath(key))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// Alive — когда сервер последний раз точно работал. После перезапуска пропущенное время догоняется по свечам.
func (s *Store) Alive() int64 {
	b, err := os.ReadFile(filepath.Join(s.dir, "alive"))
	if err != nil {
		return 0
	}
	v, _ := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	return v
}

func (s *Store) SetAlive(ms int64) error {
	return writeAtomic(filepath.Join(s.dir, "alive"), []byte(strconv.FormatInt(ms, 10)))
}
