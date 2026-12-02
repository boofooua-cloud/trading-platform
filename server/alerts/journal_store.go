package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Хранилище сборщика журнала: по файлу на владельца (подписка, счета, ход загрузки) и по два файла
// на счёт — исполнения и фандинг, по записи JSON в строке. Файлы истории только дописываются.
//
// Сколько байт истории «принято», записано в файле владельца вместе с местом остановки загрузки:
// они сохраняются одной записью. Если сервер упал между дозаписью истории и этой записью, лишний
// хвост при запуске отрезается — и загрузка повторяет порцию без повторов и оборванных строк.
type JStore struct{ dir string }

var acctIDRe = regexp.MustCompile(`^[0-9a-f]{16}$`)

func NewJStore(dataDir string) (*JStore, error) {
	dir := filepath.Join(dataDir, "journal")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &JStore{dir: dir}, nil
}

func (s *JStore) ownerPath(chat int64) string {
	return filepath.Join(s.dir, strconv.FormatInt(chat, 10)+".json")
}
func (s *JStore) rowsDir(chat int64) string { return filepath.Join(s.dir, strconv.FormatInt(chat, 10)) }
func (s *JStore) rowsPath(chat int64, acct, kind string) string {
	return filepath.Join(s.rowsDir(chat), acct+"."+kind)
}

func (s *JStore) LoadAll() (map[int64]*Owner, error) {
	out := map[int64]*Owner{}
	files, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		name, ok := strings.CutSuffix(f.Name(), ".json")
		chat, err := strconv.ParseInt(name, 10, 64)
		if !ok || err != nil || f.IsDir() {
			continue
		}
		b, err := os.ReadFile(s.ownerPath(chat))
		if err != nil {
			return nil, err
		}
		var o Owner
		if err := json.Unmarshal(b, &o); err != nil || o.Chat != chat {
			logf("журнал: пропускаю повреждённый файл %s: %v", f.Name(), err)
			continue
		}
		for _, a := range o.Accounts {
			// хвост, дописанный после последнего сохранения, отрезаем
			s.truncate(chat, a.ID, "fills", a.St.FillsPos)
			s.truncate(chat, a.ID, "funding", a.St.FundingPos)
		}
		out[chat] = &o
	}
	return out, nil
}

func (s *JStore) truncate(chat int64, acct, kind string, size int64) {
	path := s.rowsPath(chat, acct, kind)
	if st, err := os.Stat(path); err == nil && st.Size() > size {
		if err := os.Truncate(path, size); err != nil {
			logf("журнал: не удалось отрезать хвост %s: %v", filepath.Base(path), err)
		}
	}
}

func (s *JStore) Save(o *Owner) error {
	b, err := json.Marshal(o)
	if err != nil {
		return err
	}
	return writeAtomic(s.ownerPath(o.Chat), b)
}

func (s *JStore) DeleteOwner(chat int64) {
	_ = os.RemoveAll(s.rowsDir(chat))
	if err := os.Remove(s.ownerPath(chat)); err != nil && !errors.Is(err, os.ErrNotExist) {
		logf("журнал: удаление владельца: %v", err)
	}
}

func (s *JStore) DeleteRows(chat int64, acct string) {
	_ = os.Remove(s.rowsPath(chat, acct, "fills"))
	_ = os.Remove(s.rowsPath(chat, acct, "funding"))
}

// Append дописывает строки в файл истории начиная с позиции at (принятый размер) и возвращает новый размер.
func (s *JStore) Append(chat int64, acct, kind string, at int64, lines []byte) (int64, error) {
	if len(lines) == 0 {
		return at, nil
	}
	if err := os.MkdirAll(s.rowsDir(chat), 0o700); err != nil {
		return at, err
	}
	f, err := os.OpenFile(s.rowsPath(chat, acct, kind), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return at, err
	}
	defer f.Close()
	// пишем ровно с принятой позиции: непринятый хвост прошлой попытки затирается
	if err := f.Truncate(at); err != nil {
		return at, err
	}
	if _, err := f.WriteAt(lines, at); err != nil {
		return at, err
	}
	if err := f.Sync(); err != nil {
		return at, err
	}
	return at + int64(len(lines)), nil
}

// rowsChunk — не больше стольких байт истории за один ответ журналу
const rowsChunk = 2 << 20

// Read возвращает принятые строки с позиции from (до limit) в виде массива JSON и позицию после них.
func (s *JStore) Read(chat int64, acct, kind string, from, limit int64) (arr []byte, next int64, err error) {
	if from < 0 || from > limit {
		from = 0
	}
	if from == limit {
		return []byte("[]"), from, nil
	}
	f, err := os.Open(s.rowsPath(chat, acct, kind))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []byte("[]"), 0, nil
		}
		return nil, 0, err
	}
	defer f.Close()
	n := min(limit-from, rowsChunk)
	buf := make([]byte, n)
	if _, err := io.ReadFull(io.NewSectionReader(f, from, n), buf); err != nil {
		return nil, 0, err
	}
	// только целые строки; позиция не на границе строки (чужая или устаревшая) — отдаём с начала следующей
	end := bytes.LastIndexByte(buf, '\n')
	if end < 0 {
		return []byte("[]"), from, nil
	}
	buf = buf[:end]
	next = from + int64(end) + 1
	if !json.Valid(append(append([]byte{'['}, bytes.ReplaceAll(buf, []byte{'\n'}, []byte{','})...), ']')) {
		if i := bytes.IndexByte(buf, '\n'); i >= 0 {
			buf = buf[i+1:]
		} else {
			buf = nil
		}
	}
	out := make([]byte, 0, len(buf)+2)
	out = append(out, '[')
	out = append(out, bytes.ReplaceAll(buf, []byte{'\n'}, []byte{','})...)
	out = append(out, ']')
	if !json.Valid(out) {
		return nil, 0, errors.New("rows")
	}
	return out, next, nil
}

// encodeRows — записи по одной в строке.
func encodeRows[T any](rows []T) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for i := range rows {
		_ = enc.Encode(&rows[i])
	}
	return buf.Bytes()
}
