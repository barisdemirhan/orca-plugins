# Fluxer için Orca eklentisi

Bu eklenti, Orca içinden bir [Fluxer](https://fluxer.com) botuyla Slack'e benzer biçimde çalışmayı sağlar. Ajanlar Fluxer mesajlarını okuyup yazabilir ve tepki ekleyebilir. Bota bahsedildiğinde bir ajan uyanır ve yanıtını aynı konuya (thread) yazar.

- Resmî Orca ≥ 1.4.299 ile çalışır; özel bir Orca derlemesi gerekmez.
- Genel bir eklentidir: kişiye ya da sunucuya özel sabit içermez. Sunucu adresi ayarlanabilir; varsayılanı resmî Fluxer örneği `https://fluxer.com`'dur.
- Eklenti kimliği `fluxer`, çalışma profili `trusted-worker`'dır.

## Kurulum

Eklenti bir katalogdan ya da klasörden kurulur:

- **Katalogdan:** Ayarlar → Eklentiler → ⋯ → **Katalog kaynakları…** altına kataloğun Git adresini ekleyin, ardından listeden **Fluxer**'ı kurun. Katalog adresi `https://github.com/barisdemirhan/orca-plugins.git`, dal `main`'dir (CLI'dan: `orca plugin catalog add barisdemirhan/orca-plugins`).
- **Klasörden (geliştirme):** `orca plugin dev load <klasör>`
- **Penceresiz bir Orca sunucusunda (`orca serve`):** masaüstü uygulaması uzak sunucudaki eklentinin panelini göstermez. Kurulum [Uzak sunucuda kurulum](#uzak-sunucuda-kurulum) bölümündeki kabuk komutlarıyla yapılır.

Kurulumda Orca şu izinleri ister:

| İzin | Neden |
| --- | --- |
| `secrets:own` | Bot token'ı ve webhook imza sırrı işletim sisteminin anahtar deposunda tutulur. |
| `storage:own` | Ayarlar, takip edilen konular ve MCP oturum bilgileri (token'lar yalnız SHA-256 karması olarak) saklanır. |
| `agent:launch` | `agent.launch` yolunda bir ajan başlatmak için. |
| `agent:read` | Ajan bittiğinde ✅ ya da ⚠️ tepkisi koymak için `agent.status.changed` olayı dinlenir. |
| `workspace:read` | Panelde ajanın başlatılacağı çalışma alanını seçmek için. |
| `notifications:show` | Token geçersiz olduğunda bildirim göstermek için. |

## Fluxer bot token'ı almak

1. Fluxer'da **Kullanıcı ayarları → Uygulamalar (Applications)** bölümünden yeni bir uygulama oluşturun ve bir **bot** ekleyin.
2. Bot token'ını kopyalayın. Token'ı kimseyle paylaşmayın.
3. Botu sunucunuza davet edin. Botun okuyacağı ve yazacağı kanallarda şu izinleri olmalı: mesajları görme, mesaj geçmişini okuma, mesaj gönderme, konularda mesaj gönderme, dosya ekleme ve tepki ekleme.

Kendi Fluxer sunucunuzu kullanıyorsanız bot o sunucuda oluşturulur. Eklenti API ve gateway adreslerini sunucunun `/.well-known/fluxer` adresinden bulur.

## Panel

Panel sağ kenar çubuğunda **Fluxer** adıyla açılır. Durum çubuğundaki **Fluxer** öğesi bağlantı durumunu gösterir.

- **Bağlantı:** sunucu adresi, bot token'ı (Kaydet / Kaldır) ve yeniden bağlan düğmesi. Token, Orca'nın eklenti sırlarına (`secrets.set`) yazılır.
- **Ajanı uyandır:** tetikleme yolu (aşağıda), DM'lere yanıt verme, diğer botları yok sayma, 👀/✅ tepkileri, isteğe bağlı kanal listesi ve isteğe bağlı DM kullanıcı listesi.
- **Ajan erişimi (MCP):** yerel MCP adresi, eşleştirme kodu oluşturma ve tüm istemcilerin oturumunu kapatma.

## Token erişimi ve güvenlik kararı

**Bot token'ı diske düz metin olarak yazılmaz.** Token yalnız Orca'nın eklenti sırlarında, yani işletim sisteminin anahtar deposunda tutulur (macOS Anahtar Zinciri, Windows DPAPI, Linux Secret Service). Orca'da anahtar deposu yoksa (`secrets.protection` = `unavailable`), eklenti token'ı kaydetmeyi reddeder ve panel bunu söyler.

Ajanlar token'ı hiç görmez. Fluxer'a yalnız eklentinin worker'ı bağlanır. Ajanlar eklentinin yerel MCP sunucusunu kullanır:

- Adres `http://127.0.0.1:39271/mcp`. Sunucu yalnız loopback'te dinler. `Host` ya da `Origin` başlığı loopback olmayan istekleri reddeder (DNS rebinding koruması).
- Her `/mcp` çağrısı bir OAuth erişim token'ı ister. Sunucu kendi OAuth akışını yürütür: dinamik istemci kaydı, PKCE (S256) ve paneldeki tek kullanımlık **eşleştirme kodu**. Kod 10 dakika geçerlidir ve 5 hatalı denemede kilitlenir.
- Erişim token'ları 1 saat, yenileme token'ları 30 gün geçerlidir. Diskte yalnız token'ların SHA-256 karmaları (eklenti deposunda) tutulur.

Seçenek olarak düşünülen "token dosyası" yolu reddedildi. O yolda token diske düz metin yazılırdı ve her ajan Fluxer'a tam erişim kazanırdı.

## MCP sunucusunu ajanlara açmak

Manifest, `contributes.mcpServers` içinde `fluxer` adlı sunucuyu bildirir. Orca bu sunucuyu MCP listesine ekler. Varsayılan olarak sunucu bütün çalışma alanlarında açıktır.

1. Panelde bir bot token'ı kaydedin. MCP sunucusu eklenti açılınca başlar, ama araçlar token olmadan "bağlı değil" yanıtı verir.
2. İsterseniz Ayarlar → MCP sunucuları'nda `fluxer` sunucusunu belirli ajanlar ya da çalışma alanları için kapatın.
3. **Orca botları için:** sunucuyu bir botun kullanması için o botun ayarlarında **Bot ayarları → Araçlar → host MCP sunucuları** anahtarını açın. Bu anahtar varsayılan olarak kapalıdır ve yalnız kullanıcı açabilir. Açıldığında hem bot sohbetleri hem de botun otomasyonları `fluxer_*` araçlarını alır. Bot, uyandırılmadan da (kendi sohbetinden ya da bir zamanlanmış otomasyondan) Fluxer'a yazabilir.
4. **İlk bağlantı:** MCP istemcisi ajan değil Orca'dır. Orca sunucunun giriş istediğini görür ve sunucuyu Ayarlar → MCP sunucuları'nda **Oturum aç** ile işaretler. **Oturum aç**'a bastığınızda tarayıcıda eklentinin giriş sayfası açılır. Panelde **Eşleştirme kodu oluştur**'a basın, kodu bu sayfaya girin ve **Allow** deyin. Orca token'ı kendi tutar; ajanlara ve botlara yalnız Orca'nın aktarma adresi gider. Tarayıcısı olmayan bir sunucuda bu adım için [Uzak sunucuda kurulum](#uzak-sunucuda-kurulum) bölümüne bakın.

Araçlar:

| Araç | Ne yapar |
| --- | --- |
| `fluxer_find` | Son uyandırma mesajlarında ya da bir kanalın son 300 mesajında arar. |
| `fluxer_read` | Bir mesajı ya da bir mesaj sayfasını (`before` / `after` / `around`) okur. |
| `fluxer_post` | Kanala, konuya ya da DM'e yazar. `reply_to` ile yanıtlar, `thread_name` ile konu açar. 4000 karakteri aşan metni böler. Dosya ekler (mutlak yol, en çok 10 MB). |
| `fluxer_react` | Tepki ekler ya da kaldırır. |
| `fluxer_edit`, `fluxer_delete` | Yalnız botun kendi mesajlarını düzenler ya da siler. |
| `fluxer_leave_thread` | Bir konudan ayrılır. Bot o konudaki mesajlarla artık uyanmaz. |

39271 numaralı port başka bir uygulama tarafından kullanılıyorsa panel bunu hata olarak gösterir. Manifestteki adres sabit olduğundan port ayarlanamaz.

## Uzak sunucuda kurulum

Orca masaüstü uygulaması, bağlı olduğu uzak bir Orca sunucusundaki (`orca serve`) eklentilerin panelini göstermez. Bu sınır Orca'dadır, ayrıntısı [docs/upstream-issue-draft.md](docs/upstream-issue-draft.md) dosyasında. Bu yüzden eklenti, MCP sunucusuyla aynı loopback adresinde bir **kurulum ucu** sunar: `POST http://127.0.0.1:39271/setup`.

- Uç, panelin yaptığı her işi yapar: `state.get`, `config.save`, `token.set`, `token.clear`, `webhookSecret.set`, `pairing.new`, `mcp.revokeAll`, `connection.restart`, `workspaces.list`. Buna ek olarak `oauth.approve` ile Orca'nın MCP girişini tarayıcı olmadan onaylar.
- Uç yalnız `127.0.0.1` üzerinde, yalnız loopback `Host`/`Origin` başlıklı ve `Content-Type: application/json` olan istekleri kabul eder. Bu yüzden bir web sayfası ona istek gönderemez.
- Her istek bir **kurulum kodu** ister. Kodu `POST /setup/code` üretir. Kod HTTP yanıtında dönmez, yalnız eklentinin günlüğüne yazılır. Günlüğü `orca plugin logs` ile yalnız Orca sunucusunun yöneticisi okur. Kod 10 dakika geçerlidir ve 5 hatalı denemeden sonra geçersiz olur.
- Token ve imza sırrı istek gövdesinde gider, komut satırı argümanında değil. Eklenti bunları yalnız Orca eklenti sırlarına (`secrets.set`, işletim sisteminin anahtar deposu) yazar. Hiçbir yanıtta, hata iletisinde ya da günlükte yer almazlar. Sunucuda anahtar deposu yoksa (`secrets.protection` = `unavailable`) eklenti kaydetmeyi reddeder.

Aşağıdaki adımlar uzak sunucunun kabuğunda çalışır (örneğin `ssh sunucu`). Komutlar bash içindir. Sır değerleri hiçbir komutta yer almaz: gizli `read -s` ile kabuk değişkenine okunur, kabuğun yerleşik `printf` komutuyla JSON'a yazılır ve borudan `curl --data-binary @-` ile gönderilir. Böylece değer ne bir sürecin argümanlarında (`ps`) ne kabuk geçmişinde ne de diskte görünür.

**1. Eklentiyi kurun ya da güncelleyin.** Eklenti anahtarını `orca plugin list` gösterir (katalogdan kurulduysa `barisdemirhan.fluxer`).

```bash
orca plugin update barisdemirhan.fluxer   # ilk kurulum: orca plugin install ... (katalog)
orca plugin list                          # Fluxer: enabled, 0.2.0
```

Güncellemeden sonra kurulum ucu yanıt vermezse eklentiyi kapatıp açın: `orca plugin disable barisdemirhan.fluxer`, ardından `orca plugin enable barisdemirhan.fluxer`.

**2. Yardımcıyı tanımlayın ve kurulum kodunu alın.**

```bash
fluxer_setup() {  # $1: eylem, $2: girdi JSON'u (isteğe bağlı)
  printf '{"code":"%s","action":"%s","input":%s}' "$FLUXER_SETUP_CODE" "$1" "${2:-null}" |
    curl -sS -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:39271/setup
  echo
}
curl -sS -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:39271/setup/code; echo
orca plugin logs barisdemirhan.fluxer | grep 'Setup code' | tail -n 1
read -rp 'Kurulum kodu: ' FLUXER_SETUP_CODE
```

**3. Sunucu adresi.**

```bash
fluxer_setup config.save '{"serverUrl":"https://fluxer.example.com"}'
```

**4. Bot token'ı (gizli giriş).**

```bash
read -rsp 'Bot token: ' FLUXER_T; echo
fluxer_setup token.set "{\"token\":\"$FLUXER_T\"}"; unset FLUXER_T
```

**5. Tetikleme yolu.** İkisinden birini seçin.

- `webhook.call` (Orca bot otomasyonu): adresi ve imza sırrını gizli girin.

  ```bash
  read -rsp 'Otomasyon webhook URL: ' FLUXER_W; echo
  fluxer_setup config.save "{\"trigger\":\"webhook\",\"webhookUrl\":\"$FLUXER_W\"}"; unset FLUXER_W
  read -rsp 'İmza sırrı (whsec_…): ' FLUXER_S; echo
  fluxer_setup webhookSecret.set "{\"secret\":\"$FLUXER_S\"}"; unset FLUXER_S
  ```

  Otomasyon talimatlarına eklenecek metin `fluxer_setup state.get` yanıtındaki `automationPrompt` alanındadır.

- `agent.launch` (bu sunucuda ajan başlat): çalışma alanını listeleyip seçin.

  ```bash
  fluxer_setup workspaces.list
  fluxer_setup config.save '{"trigger":"agent","workspaceId":"<id>","agent":"claude"}'
  ```

**6. Bağlantı durumu.**

```bash
fluxer_setup state.get   # connection.state "ready" ve connection.bot, mcp.listening true olmalı
```

`jq` kuruluysa `fluxer_setup state.get | jq '{connection, hasToken, hasWebhookSecret, mcp}'` daha okunaklıdır. Bağlantıyı yeniden başlatmak için `fluxer_setup connection.restart` komutunu kullanın.

**7. MCP girişi (ilk bağlantı).** MCP istemcisi Orca'dır. Orca girişi bir kez yapar ve token'ı kendi tutar; botlar ve ajanlar yalnız Orca'nın aktarma adresini alır. Uzak sunucuda tarayıcı olmadığı için giriş, masaüstü uygulamasının **yapıştırma** yoluyla tamamlanır:

1. Masaüstünde uzak sunucuya bağlıyken Ayarlar → MCP sunucuları → `fluxer` → **Oturum aç**'a basın. Uzak bir hedefte Orca dönüş adresini yapıştırmanızı ister.
2. Tarayıcıda `http://127.0.0.1:39271/oauth/authorize?...` adresi açılır. Bu adres uzak sunucunun loopback'idir, bu bilgisayardan açılmaz. Sayfa hata verse de **adres çubuğundaki tam adresi kopyalayın.**
3. Sunucu kabuğunda girişi onaylayın:

   ```bash
   read -rp 'Giriş adresi: ' FLUXER_AUTH_URL
   fluxer_setup oauth.approve "{\"authorizationUrl\":\"$FLUXER_AUTH_URL\"}"; unset FLUXER_AUTH_URL
   ```

4. Yanıttaki `redirect` adresini (`http://127.0.0.1:…/callback?code=…&state=…&iss=…`) masaüstündeki giriş penceresine yapıştırın. Kod 2 dakika geçerlidir, tek kullanımlıktır ve Orca'nın PKCE doğrulayıcısı olmadan işe yaramaz.

Alternatif: Mac'te 39271 portu boşsa (bu Mac'te Fluxer eklentisi çalışmıyorsa) `ssh -N -L 39271:127.0.0.1:39271 sunucu` ile bir tünel açın. Tarayıcı bu durumda eklentinin giriş sayfasını gösterir. Eşleştirme kodunu `fluxer_setup pairing.new` yanıtındaki `mcp.pairingCode` alanından alın, **Allow** deyin ve tarayıcının vardığı adresi giriş penceresine yapıştırın.

**8. Bir botun ilk MCP bağlantısı.** Masaüstünde Bot ayarları → Araçlar → **host MCP sunucuları** anahtarını açın. Bu anahtarı yalnız kullanıcı açabilir. Botun bir sonraki sohbeti ya da otomasyonu `fluxer_*` araçlarını Orca'nın aktarma adresi üzerinden alır. Bot ayrıca bir giriş yapmaz. Denemek için bota "fluxer_find ile son uyandırmaları listele" yazın.

Kurulum bitince `unset FLUXER_SETUP_CODE` çalıştırın. Kod 10 dakika sonra zaten geçersiz olur.

## Tetikleme yolları

Bot şu durumlarda uyanır:

- bottan bahsedildiğinde
- botun mesajına yanıt verildiğinde
- botun takip ettiği bir konuya yazıldığında
- (açıksa) DM geldiğinde

Bir dakikada en çok 30 uyandırma yapılır. Aynı mesaj iki kez işlenmez.

### DM'leri belirli kişilere sınırlamak (`dmAllowedUsers`)

DM'ler açıkken herkes botu DM ile uyandırabilir. `dmAllowedUsers` listesi doluysa yalnız listedeki Fluxer kullanıcılarının DM'leri botu uyandırır; diğer DM'ler sessizce yok sayılır. Liste boşsa (varsayılan) herkesin DM'i kabul edilir. Kanallardaki bahsetmeler ve yanıtlar bu listeden etkilenmez.

Liste Fluxer kullanıcı kimliklerinden (yalnız rakam) oluşur. Kimliği Fluxer'da kullanıcının profilinden **Kimliği kopyala** ile alın (geliştirici modu açık olmalı). Panelde **Answer DMs only from these users** alanına virgülle ayırarak yazın, ya da kurulum ucuyla kaydedin:

```bash
fluxer_setup config.save '{"respondToDMs":true,"dmAllowedUsers":["123456789012345678","223456789012345678"]}'
```

Listeyi boşaltmak için `{"dmAllowedUsers":[]}` gönderin.

### Varsayılan: Orca bot otomasyonu (`webhook.call`)

> **Orca Cloud gerekir.** Bu yol Orca Cloud üzerinden çalışır. Orca'da oturum açmış olmanız gerekir ve her isteğin gövdesi (Fluxer mesajı ve yazarı) **bulutta 7 gün tutulur**. Mesajların buluta çıkmasını istemiyorsanız `agent.launch` yolunu seçin.

1. Orca'da bir bot için `webhook.call` tetikli bir otomasyon oluşturun.
2. Otomasyon kartındaki adresi paneldeki **Automation webhook URL** alanına yapıştırın.
3. İsterseniz otomasyonun imza sırrını (`whsec_…`) **Signing secret** alanına girin. Eklenti o zaman istekleri Standard Webhooks biçiminde imzalar.
4. Paneldeki **Instructions for the automation** metnini otomasyonun talimatlarına ekleyin. Metin, ajana webhook gövdesinin Fluxer olayı olduğunu ve yanıtı `fluxer_post` ile aynı konuya yazması gerektiğini söyler.
5. Botta host MCP sunucuları anahtarını açın (yukarıda). Açılmazsa bot `fluxer_post` aracını alamaz ve yanıt veremez.

### Seçenek: bu bilgisayarda ajan başlat (`agent.launch`)

Bulut kullanılmaz. Her mesaj, seçilen çalışma alanında yeni bir ajan başlatır (claude, codex, gemini…). Bu ajan sade bir ajandır; kendi hafızası ve talimatları olan bir Orca botu değildir.

Her iki yolda da ajana giden metin kanal, konu ve mesaj kimliklerini içerir. Ajana, yanıtını `fluxer_post` ile `reply_to` vererek aynı konuya yazması söylenir.

### Tepkiler: 👀 ve ✅

| Yol | 👀 (iletildi) | ✅ (yanıtlandı) | ⚠️ (ajan başarısız) |
| --- | --- | --- | --- |
| `agent.launch` | Tam | Tam: ajan `fluxer_post` ile yanıtladığında ya da ajan `done` durumuna geçtiğinde | Tam: `agent.status.changed` başarısızlık, iptal ya da kesinti bildirdiğinde |
| `webhook.call` | Tam | Kısmi: yalnız otomasyonun ajanı bu eklentinin MCP sunucusundan `fluxer_post` çağırırsa | Yok: eklenti otomasyon çalıştırmasının sonucunu göremez |

## Slack → Fluxer eklentisi karşılığı

| Slack özelliği | Durum | Not |
| --- | --- | --- |
| Kanal mesajlarını okuma | Çalışıyor | `fluxer_read`, `fluxer_find` |
| Mesaj yazma, yanıtlama | Çalışıyor | `fluxer_post`; uzun metin 4000 karakterde bölünür |
| Konu açma ve konuda yanıtlama | Çalışıyor | `thread_name` + `reply_to`; bot yazdığı konuyu takip eder |
| Tepki ekleme/kaldırma | Çalışıyor | `fluxer_react` |
| Kendi mesajını düzenleme/silme | Çalışıyor | `fluxer_edit`, `fluxer_delete` |
| Dosya gönderme | Çalışıyor | Mutlak yol, en çok 10 MB |
| Dosya indirme | Kısmi | Ek adresleri mesajla döner; eklenti dosyayı indirmez |
| Bahsedilince uyanma, aynı konuda yanıt | Çalışıyor | İki tetikleme yolu var, yukarıda anlatılıyor |
| DM | Çalışıyor | Panelden kapatılabilir |
| Botun uyandırılmadan kanala yazması | Kısmi | Bot ayarlarında host MCP sunucuları anahtarı açılınca çalışır; anahtar varsayılan olarak kapalıdır |
| Bir Orca botunun bulut olmadan yerinde uyanması | Kısmi | Bot yalnız `webhook.call` ile, yani Orca Cloud üzerinden uyanır; `agent.launch` sade bir ajan başlatır |
| Botun yanıtının otomatik geri gönderilmesi | Kısmi | Orca botun yanıtını eklentiye iletmez; ajan `fluxer_post` çağırmalı |
| Yazıyor… göstergesi | Eksik | Orca'dan konuşma durumu gelmiyor |
| Sunucu genelinde arama | Eksik | Fluxer'ın arama API'si kullanılmıyor; `fluxer_find` son mesajlarda arar |
| Slash komutları, etkileşimli düğmeler | Eksik | Kapsam dışı |
| Birden fazla bot/hesap | Eksik | Eklenti tek bot token'ı tutar |

**Bot ajanları ve MCP (Orca 1.4.299 kaynağından):**

- Orca, `contributes.mcpServers` sunucularını kullanıcının MCP listesine ekler. Listedeki sunucu, aksi seçilmedikçe bütün çalışma alanlarında açıktır.
- Bot sohbetleri ve bot otomasyonları sunucuları aynı yoldan alır (`sessionMcpLaunchTools`). Bir bot listedeki sunucuları ancak `bot.hostMcpServers` açıkken alır (`src/main/mcp-servers/session-mcp-launch.ts`).
- Bu anahtarı yalnız kullanıcı Bot ayarları → Araçlar'dan açabilir. Ajanların ve CLI'ın çağrısı reddedilir.
- Ayarlar → MCP sunucuları'nda "bot" diye bir hedef yoktur; botun ana klasörü sıradan bir klasör çalışma alanı olarak listelenir.
- Bot otomasyonlarının da aynı yoldan geçtiği kaynaktan çıkarıldı; `webhook.call` kodu ayrıca izlenmedi.
- Eklentinin anahtarı kendisi açması mümkün değil; bu bilinçli bir güvenlik sınırıdır.

## Neden kendi Fluxer istemcimiz

[`@fluxerjs/core`](https://www.npmjs.com/package/@fluxerjs/core) incelendi ama kullanılmadı. 3.4.0 sürümü incelendi; 3.5.0, yerel npm ayarındaki yayın bekleme süresi yüzünden indirilemedi. Gerekçeler:

- Lisansı Apache-2.0, paketi 2,6 MB ve `ws` ile `undici` bağımlılıklarını getiriyor. Eklenti tek dosya olarak paketlenmek zorunda kalırdı.
- Eklentinin ihtiyacı küçük. Gateway için HELLO, IDENTIFY, RESUME, heartbeat ve yeniden bağlanma, bunun dışında birkaç REST çağrısı yetiyor. Node 22'nin yerleşik `WebSocket` ve `fetch` API'leri bunları karşılıyor.
- Kendi istemcimiz hız sınırlarını (rota başına ve genel 429, `retry_after`) ve yeniden denemeyi (yalnız idempotent istekler) eklentinin kurallarına göre uyguluyor. Testlerde sahte gateway ve sahte REST kolayca takılabiliyor.

Başka bir projeden kod kopyalanmadı. Olay biçimleri (`{op, d, s, t}`, `MESSAGE_CREATE`, `READY` …) `@fluxerjs/core` ile aynıdır. Fluxcord (MIT, © 2026 Jb Carreon) ve Fluxer bot şablonu (MIT, © 2026 fiend) yalnız okundu.

## Geliştirme

```sh
npm install
npx tsc -p .          # typecheck
npx oxlint src        # lint
orca plugin test .    # testler: sahte gateway ve sahte REST, ağa çıkmaz
orca plugin check .   # manifest denetimi ve panel senaryoları
```

Testler gerçek bir Fluxer sunucusuna bağlanmaz ve gerçek token kullanmaz.

## Bilinen sınırlar

- MCP portu 39271 sabittir; çakışırsa sunucu başlamaz.
- MCP sunucusunun OAuth akışı (eşleştirme kodlu giriş ve `oauth.approve`) canlı bir Orca'da denenmedi; yalnız testlerde gerçek HTTP üzerinden doğrulandı.
- Uzak bir Orca sunucusunda panel görünmez; kurulum `/setup` ucuyla yapılır. Kurulum kodu eklenti günlüğüne yazılır, bu yüzden Orca sunucusunun günlüklerini okuyabilen herkes 10 dakika içinde onu kullanabilir.
- `webhook.call` yolunda mesaj gövdeleri 7 gün Orca Cloud'da kalır.
- Botların eklenti araçlarını alması için her botta host MCP sunucuları anahtarı elle açılmalı.
- Bir Orca botuna bulut olmadan mesaj iletmek için Orca'da yeni bir API gerekir: [docs/upstream-issue-draft.md](docs/upstream-issue-draft.md).

## Lisans

MIT
