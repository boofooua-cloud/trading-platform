package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Web Push: уведомления браузера без Telegram. Сервер шифрует сообщение ключом подписки
// (RFC 8291, aes128gcm) и отправляет его в пуш-службу браузера (Google, Mozilla, Apple, Microsoft),
// подписывая запрос своим ключом VAPID (RFC 8292). Пуш-служба не может прочитать текст.

// PushSub — подписка браузера, как её отдаёт PushSubscription.toJSON().
type PushSub struct {
	Endpoint string `json:"endpoint"`
	P256dh   string `json:"p256dh"`
	Auth     string `json:"auth"`
}

var b64 = base64.RawURLEncoding

// decodeB64 принимает base64url с выравниванием и без.
func decodeB64(s string) ([]byte, error) {
	return b64.DecodeString(strings.TrimRight(s, "="))
}

// pushHosts — адреса пуш-служб браузеров. Отправлять пуши можно только сюда: иначе подпиской
// с произвольным адресом можно было бы заставить сервер обращаться к чему угодно, в том числе
// к сервисам внутри той же машины.
var pushHosts = []string{
	"fcm.googleapis.com",        // Chrome, Opera, Samsung Internet, Brave
	"android.googleapis.com",    // старые подписки Chrome
	"push.services.mozilla.com", // Firefox (updates.push.services.mozilla.com)
	"notify.windows.com",        // Edge (*.notify.windows.com)
	"push.apple.com",            // Safari (web.push.apple.com)
}

func validPushEndpoint(raw string) bool {
	if len(raw) > 1024 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	host := strings.ToLower(u.Hostname())
	for _, h := range pushHosts {
		if host == h || strings.HasSuffix(host, "."+h) {
			return true
		}
	}
	return false
}

func checkPushSub(s PushSub) string {
	if !validPushEndpoint(s.Endpoint) {
		return "bad_endpoint"
	}
	pub, err := decodeB64(s.P256dh)
	if err != nil {
		return "bad_keys"
	}
	if _, err := ecdh.P256().NewPublicKey(pub); err != nil {
		return "bad_keys"
	}
	if auth, err := decodeB64(s.Auth); err != nil || len(auth) != 16 {
		return "bad_keys"
	}
	return ""
}

// ---------- шифрование (RFC 8291) ----------

// encryptPush шифрует сообщение для подписки. asPriv и salt — случайные; в тестах подставляются
// значения из RFC, чтобы сверить результат байт в байт.
func encryptPush(plain []byte, uaPublic, authSecret []byte, asPriv *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	uaPub, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, err
	}
	ecdhSecret, err := asPriv.ECDH(uaPub)
	if err != nil {
		return nil, err
	}
	asPublic := asPriv.PublicKey().Bytes()
	keyInfo := append(append([]byte("WebPush: info\x00"), uaPublic...), asPublic...)
	ikm, err := hkdf.Key(sha256.New, ecdhSecret, authSecret, string(keyInfo), 32)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// одна запись: текст и разделитель последней записи 0x02, без дополнения
	padded := append(append([]byte{}, plain...), 0x02)
	var head bytes.Buffer
	head.Write(salt)
	_ = binary.Write(&head, binary.BigEndian, uint32(4096))
	head.WriteByte(byte(len(asPublic)))
	head.Write(asPublic)
	return gcm.Seal(head.Bytes(), nonce, padded, nil), nil
}

// ---------- VAPID (RFC 8292) ----------

type vapid struct {
	key     *ecdsa.PrivateKey
	pub     []byte // 65 байт, несжатая точка
	subject string
}

// loadVAPID берёт ключ из VAPID_PRIVATE_KEY(_FILE) или из файла в папке данных; нет — создаёт и сохраняет.
// Ключ должен быть постоянным: при новом ключе все подписки браузеров перестанут работать.
func loadVAPID(dataDir, fromEnv, subject string) (*vapid, error) {
	raw := fromEnv
	path := filepath.Join(dataDir, "vapid.key")
	if raw == "" {
		if b, err := os.ReadFile(path); err == nil {
			raw = strings.TrimSpace(string(b))
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	var priv *ecdh.PrivateKey
	if raw != "" {
		d, err := decodeB64(raw)
		if err != nil {
			return nil, fmt.Errorf("ключ VAPID: %w", err)
		}
		if priv, err = ecdh.P256().NewPrivateKey(d); err != nil {
			return nil, fmt.Errorf("ключ VAPID: %w", err)
		}
	} else {
		var err error
		if priv, err = ecdh.P256().GenerateKey(rand.Reader); err != nil {
			return nil, err
		}
		if err := writeAtomic(path, []byte(b64.EncodeToString(priv.Bytes()))); err != nil {
			return nil, err
		}
	}
	pub := priv.PublicKey().Bytes()
	k := &ecdsa.PrivateKey{D: new(big.Int).SetBytes(priv.Bytes())}
	k.Curve = elliptic.P256()
	k.X = new(big.Int).SetBytes(pub[1:33])
	k.Y = new(big.Int).SetBytes(pub[33:])
	return &vapid{key: k, pub: pub, subject: subject}, nil
}

func (v *vapid) PublicKey() string { return b64.EncodeToString(v.pub) }

// header — значение Authorization для пуш-службы: JWT на 12 часов для её адреса.
func (v *vapid) header(endpoint string, now time.Time) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	head := b64.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`))
	claims, _ := json.Marshal(map[string]any{"aud": u.Scheme + "://" + u.Host, "exp": now.Add(12 * time.Hour).Unix(), "sub": v.subject})
	unsigned := head + "." + b64.EncodeToString(claims)
	digest := sha256.Sum256([]byte(unsigned))
	r, s, err := ecdsa.Sign(rand.Reader, v.key, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return "vapid t=" + unsigned + "." + b64.EncodeToString(sig) + ", k=" + v.PublicKey(), nil
}

// ---------- отправка ----------

// Pusher отправляет пуши в несколько потоков; недействительные подписки сообщает через gone.
type Pusher struct {
	v     *vapid
	http  *http.Client
	queue chan pushJob
	gone  func(key, endpoint string)
}

type pushJob struct {
	key     string
	sub     PushSub
	payload []byte
}

// pushPayload — то, что показывает service worker терминала.
type pushPayload struct {
	Title string `json:"title"`
	Body  string `json:"body"`
	Tag   string `json:"tag,omitempty"`
}

// safeDialer не даёт подключаться к локальным и внутренним адресам — даже если имя пуш-службы
// вдруг указывает туда.
func safeDialer() *net.Dialer {
	return &net.Dialer{
		Timeout: 10 * time.Second,
		Control: func(network, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil {
				return err
			}
			ip := ap.Addr().Unmap()
			if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
				ip.IsMulticast() || ip.IsUnspecified() || ip.IsInterfaceLocalMulticast() || isCGNAT(ip) {
				return fmt.Errorf("адрес %s закрыт для пушей", ip)
			}
			return nil
		},
	}
}

func isCGNAT(ip netip.Addr) bool {
	return netip.MustParsePrefix("100.64.0.0/10").Contains(ip)
}

func NewPusher(v *vapid) *Pusher {
	tr := &http.Transport{
		DialContext:           safeDialer().DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		Proxy:                 nil,
	}
	return &Pusher{
		v: v,
		http: &http.Client{Transport: tr, Timeout: 20 * time.Second,
			// пуш-службы не перенаправляют; перенаправление могло бы увести запрос на чужой адрес
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		queue: make(chan pushJob, 10000),
	}
}

// Push ставит пуш в очередь и сразу возвращается.
func (p *Pusher) Push(key string, sub PushSub, msg pushPayload) {
	if len(msg.Body) > 2000 {
		msg.Body = msg.Body[:2000] + "…"
	}
	b, _ := json.Marshal(msg)
	select {
	case p.queue <- pushJob{key, sub, b}:
	default:
		logf("push: очередь переполнена")
	}
}

func (p *Pusher) Run(ctx context.Context, workers int) {
	for i := 0; i < workers; i++ {
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case j := <-p.queue:
					p.send(ctx, j)
				}
			}
		}()
	}
}

func (p *Pusher) send(ctx context.Context, j pushJob) {
	host := j.sub.Endpoint
	if u, err := url.Parse(host); err == nil {
		host = u.Host // в журнал — только имя службы: адрес подписки сам по себе секрет
	}
	ua, err1 := decodeB64(j.sub.P256dh)
	auth, err2 := decodeB64(j.sub.Auth)
	if err1 != nil || err2 != nil {
		return
	}
	asPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return
	}
	salt := make([]byte, 16)
	_, _ = rand.Read(salt)
	body, err := encryptPush(j.payload, ua, auth, asPriv, salt)
	if err != nil {
		logf("push %s: шифрование: %v", host, err)
		return
	}
	authz, err := p.v.header(j.sub.Endpoint, time.Now())
	if err != nil {
		return
	}
	for try := 0; try < 3; try++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, j.sub.Endpoint, bytes.NewReader(body))
		if err != nil {
			return
		}
		req.Header.Set("Authorization", authz)
		req.Header.Set("Content-Encoding", "aes128gcm")
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set("TTL", "3600") // устройство не в сети дольше часа — оповещение уже устарело
		req.Header.Set("Urgency", "high")
		res, err := p.http.Do(req)
		if err != nil {
			logf("push %s: %v", host, err)
			time.Sleep(time.Duration(try+1) * 2 * time.Second)
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		res.Body.Close()
		switch {
		case res.StatusCode >= 200 && res.StatusCode < 300:
			return
		case res.StatusCode == 404 || res.StatusCode == 410:
			// подписку отозвали (браузер удалил разрешение или сайт)
			if p.gone != nil {
				p.gone(j.key, j.sub.Endpoint)
			}
			return
		case res.StatusCode == 429 || res.StatusCode >= 500:
			logf("push %s: HTTP %d, повтор", host, res.StatusCode)
			time.Sleep(time.Duration(try+1) * 5 * time.Second)
		default:
			logf("push %s: HTTP %d", host, res.StatusCode)
			return
		}
	}
}
