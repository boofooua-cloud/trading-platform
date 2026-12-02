package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
)

// Vault — шифрование ключей бирж для сборщика журнала.
//
// Главный ключ (32 байта) задаётся снаружи и в папке данных не лежит: копия папки данных без него
// бесполезна. Ключ биржи хранится только в зашифрованном виде (AES-256-GCM) и расшифровывается в
// памяти на время запроса к бирже. Обратно наружу он не отдаётся ни одним запросом API.
//
// Браузер шифрует ключ ещё у себя — открытым ключом сервера (ECDH P-256 + HKDF + AES-GCM), так что
// прокси или туннель, на котором заканчивается HTTPS, секрета не видит, и в журналы запросов он не попадает.
type Vault struct {
	aead cipher.AEAD
	box  *ecdh.PrivateKey
}

var errVault = errors.New("vault")

func NewVault(masterB64 string) (*Vault, error) {
	master, err := decodeB64(masterB64)
	if err != nil || len(master) != 32 {
		return nil, errors.New("JOURNAL_KEY: нужны 32 байта в base64 (создать: alerts genkey)")
	}
	derive := func(info string) []byte {
		out, err := hkdf.Key(sha256.New, master, nil, info, 32)
		if err != nil {
			panic(err)
		}
		return out
	}
	block, err := aes.NewCipher(derive("tvx-journal/store"))
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// ключ P-256 из главного ключа; значение вне допустимого диапазона практически невозможно — берём следующее
	var box *ecdh.PrivateKey
	for i := 0; box == nil && i < 8; i++ {
		box, _ = ecdh.P256().NewPrivateKey(derive("tvx-journal/box/" + string(rune('0'+i))))
	}
	if box == nil {
		return nil, errVault
	}
	return &Vault{aead: aead, box: box}, nil
}

// GenMasterKey — новый главный ключ для JOURNAL_KEY.
func GenMasterKey() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// Seal шифрует для хранения. aad привязывает запись к владельцу и счёту: подложить её другому нельзя.
func (v *Vault) Seal(plain []byte, aad string) string {
	nonce := make([]byte, v.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		panic(err)
	}
	return b64.EncodeToString(v.aead.Seal(nonce, nonce, plain, []byte(aad)))
}

func (v *Vault) Open(sealed, aad string) ([]byte, error) {
	raw, err := decodeB64(sealed)
	if err != nil || len(raw) < v.aead.NonceSize() {
		return nil, errVault
	}
	n := v.aead.NonceSize()
	out, err := v.aead.Open(nil, raw[:n], raw[n:], []byte(aad))
	if err != nil {
		return nil, errVault
	}
	return out, nil
}

// BoxPublic — открытый ключ, которым браузер шифрует ключ биржи перед отправкой (несжатая точка P-256).
func (v *Vault) BoxPublic() string { return b64.EncodeToString(v.box.PublicKey().Bytes()) }

const boxInfo = "tvx-journal/key/v1"

// Unbox расшифровывает присланное браузером: открытый ключ отправителя (65) ‖ nonce (12) ‖ шифртекст.
// aad — хеш ключа устройства: сообщение, перехваченное у одного устройства, от имени другого не принять.
func (v *Vault) Unbox(msgB64, aad string) ([]byte, error) {
	msg, err := decodeB64(msgB64)
	if err != nil || len(msg) < 65+12+16 || len(msg) > 4096 {
		return nil, errVault
	}
	peer, err := ecdh.P256().NewPublicKey(msg[:65])
	if err != nil {
		return nil, errVault
	}
	shared, err := v.box.ECDH(peer)
	if err != nil {
		return nil, errVault
	}
	salt := append(append([]byte{}, msg[:65]...), v.box.PublicKey().Bytes()...)
	key, err := hkdf.Key(sha256.New, shared, salt, boxInfo, 32)
	if err != nil {
		return nil, errVault
	}
	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCM(block)
	out, err := aead.Open(nil, msg[65:77], msg[77:], []byte(aad))
	if err != nil {
		return nil, errVault
	}
	return out, nil
}

// boxSeal — то же, что делает браузер; нужен тестам.
func boxSeal(serverPub []byte, plain []byte, aad string) (string, error) {
	pub, err := ecdh.P256().NewPublicKey(serverPub)
	if err != nil {
		return "", err
	}
	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	shared, err := eph.ECDH(pub)
	if err != nil {
		return "", err
	}
	salt := append(append([]byte{}, eph.PublicKey().Bytes()...), serverPub...)
	key, err := hkdf.Key(sha256.New, shared, salt, boxInfo, 32)
	if err != nil {
		return "", err
	}
	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCM(block)
	nonce := make([]byte, 12)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := append(append([]byte{}, eph.PublicKey().Bytes()...), nonce...)
	return b64.EncodeToString(aead.Seal(out, nonce, plain, []byte(aad))), nil
}
