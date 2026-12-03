package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func mustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := decodeB64(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// Контрольный пример из RFC 8291, приложение A.
func TestEncryptRFC8291(t *testing.T) {
	plain := mustB64(t, "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24")
	asPriv, err := ecdh.P256().NewPrivateKey(mustB64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	if got := b64.EncodeToString(asPriv.PublicKey().Bytes()); got != "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8" {
		t.Fatalf("открытый ключ сервера: %s", got)
	}
	uaPub := mustB64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
	auth := mustB64(t, "BTBZMqHH6r4Tts7J_aSIgg")
	salt := mustB64(t, "DGv6ra1nlYgDCS1FRnbzlw")
	body, err := encryptPush(plain, uaPub, auth, asPriv, salt)
	if err != nil {
		t.Fatal(err)
	}
	want := "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
	if got := b64.EncodeToString(body); got != want {
		t.Fatalf("шифр не совпал с RFC 8291:\n%s\n%s", got, want)
	}
}

// decryptPush — расшифровка на стороне браузера (для проверки «туда и обратно»).
func decryptPush(t *testing.T, body []byte, uaPriv *ecdh.PrivateKey, auth []byte) []byte {
	t.Helper()
	salt := body[:16]
	rs := binary.BigEndian.Uint32(body[16:20])
	idlen := int(body[20])
	asPub, err := ecdh.P256().NewPublicKey(body[21 : 21+idlen])
	if err != nil || rs != 4096 {
		t.Fatalf("заголовок: %v %d", err, rs)
	}
	secret, _ := uaPriv.ECDH(asPub)
	info := append(append([]byte("WebPush: info\x00"), uaPriv.PublicKey().Bytes()...), asPub.Bytes()...)
	ikm, _ := hkdf.Key(sha256.New, secret, auth, string(info), 32)
	prk, _ := hkdf.Extract(sha256.New, ikm, salt)
	cek, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	out, err := gcm.Open(nil, nonce, body[21+idlen:], nil)
	if err != nil {
		t.Fatal(err)
	}
	if out[len(out)-1] != 0x02 {
		t.Fatal("нет разделителя последней записи")
	}
	return out[:len(out)-1]
}

func TestPushEndpoints(t *testing.T) {
	ok := []string{
		"https://fcm.googleapis.com/fcm/send/abc:def",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAA",
		"https://wns2-db5p.notify.windows.com/w/?token=x",
		"https://web.push.apple.com/QGuQ",
	}
	bad := []string{
		"http://fcm.googleapis.com/fcm/send/x",
		"https://fcm.googleapis.com.evil.example/x",
		"https://evilfcm.googleapis.com.example/x",
		"https://127.0.0.1/x",
		"https://localhost/x",
		"https://fcm.googleapis.com:8443/x",
		"https://user:pass@fcm.googleapis.com/x",
		"https://evil.example/fcm.googleapis.com",
	}
	for _, u := range ok {
		if !validPushEndpoint(u) {
			t.Errorf("должен проходить: %s", u)
		}
	}
	for _, u := range bad {
		if validPushEndpoint(u) {
			t.Errorf("не должен проходить: %s", u)
		}
	}
	// внутренние адреса закрыты даже для «правильного» имени
	d := safeDialer()
	for _, addr := range []string{"127.0.0.1:443", "10.0.0.5:443", "192.168.1.1:443", "169.254.169.254:80", "[::1]:443", "100.64.1.1:443", "0.0.0.0:443"} {
		if err := d.Control("tcp", addr, nil); err == nil {
			t.Errorf("адрес %s должен быть закрыт", addr)
		}
	}
	if err := d.Control("tcp", "142.250.74.10:443", nil); err != nil {
		t.Errorf("внешний адрес: %v", err)
	}
}

func TestPusherSend(t *testing.T) {
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	auth := []byte("0123456789abcdef")
	sub := PushSub{P256dh: b64.EncodeToString(uaPriv.PublicKey().Bytes()), Auth: b64.EncodeToString(auth)}
	if checkPushSub(PushSub{Endpoint: "https://fcm.googleapis.com/fcm/send/x", P256dh: sub.P256dh, Auth: sub.Auth}) != "" {
		t.Fatal("правильная подписка")
	}
	if checkPushSub(PushSub{Endpoint: "https://fcm.googleapis.com/fcm/send/x", P256dh: "AAAA", Auth: sub.Auth}) != "bad_keys" {
		t.Fatal("плохой ключ")
	}

	v, err := loadVAPID(t.TempDir(), "", "https://app.example")
	if err != nil {
		t.Fatal(err)
	}
	type got struct {
		header http.Header
		body   []byte
	}
	reqs := make(chan got, 4)
	status := 201
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		reqs <- got{r.Header.Clone(), b}
		w.WriteHeader(status)
	}))
	defer srv.Close()
	sub.Endpoint = srv.URL + "/push/abc"

	p := NewPusher(v)
	p.http = srv.Client() // в тесте служба на 127.0.0.1 — без защиты от внутренних адресов
	gone := make(chan string, 1)
	p.gone = func(key, endpoint string) { gone <- key }
	p.send(context.Background(), pushJob{"dev1", sub, []byte(`{"title":"t","body":"привет"}`)})
	r := <-reqs
	if r.header.Get("Content-Encoding") != "aes128gcm" || r.header.Get("TTL") == "" || r.header.Get("Urgency") != "high" {
		t.Fatalf("заголовки: %v", r.header)
	}
	if plain := decryptPush(t, r.body, uaPriv, auth); string(plain) != `{"title":"t","body":"привет"}` {
		t.Fatalf("расшифровка: %q", plain)
	}

	// подпись VAPID проверяется открытым ключом
	authz := r.header.Get("Authorization")
	tok, k, ok := strings.Cut(strings.TrimPrefix(authz, "vapid t="), ", k=")
	if !ok || k != v.PublicKey() {
		t.Fatalf("Authorization: %s", authz)
	}
	parts := strings.Split(tok, ".")
	var claims struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}
	_ = json.Unmarshal(mustB64(t, parts[1]), &claims)
	if claims.Aud != srv.URL || claims.Sub != "https://app.example" || claims.Exp < time.Now().Add(11*time.Hour).Unix() {
		t.Fatalf("claims: %+v", claims)
	}
	sig := mustB64(t, parts[2])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	pub := mustB64(t, k)
	pk := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(pub[1:33]), Y: new(big.Int).SetBytes(pub[33:])}
	if !ecdsa.Verify(pk, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("подпись VAPID не сходится")
	}

	// подписку отозвали — сервер узнаёт об этом
	status = 410
	p.send(context.Background(), pushJob{"dev1", sub, []byte(`{}`)})
	<-reqs
	if key := <-gone; key != "dev1" {
		t.Fatal(key)
	}

	// ключ VAPID постоянный: при перезапуске читается тот же
	dir := t.TempDir()
	a, _ := loadVAPID(dir, "", "s")
	b, _ := loadVAPID(dir, "", "s")
	if a.PublicKey() != b.PublicKey() {
		t.Fatal("ключ VAPID должен сохраняться")
	}
}
